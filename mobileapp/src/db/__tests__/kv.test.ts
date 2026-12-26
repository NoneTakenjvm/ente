import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const stores = new Map<string, Map<unknown, Row>>();
const keyField: Record<string, string> = {
    kv: "key",
    phashChunks: "chunkId",
    embeddingChunks: "chunkId",
};

const storeFor = (name: string): Map<unknown, Row> => {
    let store = stores.get(name);
    if (!store) {
        store = new Map();
        stores.set(name, store);
    }
    return store;
};

/** Make every put inside a transaction fail, as on a full disk. */
let failTransactionPuts = false;

/** Settles when the newest transaction is over; like IndexedDB, one at a time. */
let lastTransaction: Promise<void> = Promise.resolve();

const sortedEntries = (name: string): [unknown, Row][] =>
    [...storeFor(name).entries()].sort(([a], [b]) => Number(a) - Number(b));

vi.mock("@/db/index", () => ({
    getOrganizerDB: async () => ({
        get: async (name: string, key: unknown) => storeFor(name).get(key),
        put: async (name: string, row: Row) => {
            storeFor(name).set(row[keyField[name]!], row);
        },
        getAll: async (name: string) =>
            sortedEntries(name).map(([, row]) => row),
        getAllKeys: async (name: string) =>
            sortedEntries(name).map(([key]) => key),
        clear: async (name: string) => {
            storeFor(name).clear();
        },
        // Writes apply together on `done`, or not at all.
        transaction: (name: string) => {
            const writes: Array<() => void> = [];
            let failure: Error | undefined;
            const earlier = lastTransaction;
            let finish: () => void = () => undefined;
            lastTransaction = new Promise((resolve) => {
                finish = resolve;
            });
            return {
                store: {
                    getAllKeys: async () => {
                        await earlier;
                        return sortedEntries(name).map(([key]) => key);
                    },
                    put: async (row: Row) => {
                        if (failTransactionPuts) {
                            failure = new Error("quota");
                            throw failure;
                        }
                        writes.push(() =>
                            storeFor(name).set(row[keyField[name]!], row));
                    },
                    delete: async (key: unknown) => {
                        writes.push(() => storeFor(name).delete(key));
                    },
                },
                get done() {
                    return Promise.resolve().then(() => {
                        finish();
                        if (failure) {
                            throw failure;
                        }
                        writes.forEach((write) => write());
                    });
                },
            };
        },
    }),
}));

vi.mock("@/lib/cache-key", () => ({
    getSessionCacheKey: () => "session-key",
}));

// Stand-in cipher: the stored string records which key encrypted it.
vi.mock("@/db/crypto", () => ({
    encryptCachePayload: async (data: unknown, cacheKey: string) => ({
        encryptedData: `${cacheKey}|${JSON.stringify(data)}`,
        decryptionHeader: "header",
    }),
    decryptCachePayload: async (
        payload: { encryptedData: string },
        cacheKey: string,
    ) => {
        const separator = payload.encryptedData.indexOf("|");
        if (payload.encryptedData.slice(0, separator) !== cacheKey) {
            throw new Error("wrong key");
        }
        return JSON.parse(payload.encryptedData.slice(separator + 1));
    },
}));

const kv = await import("@/db/kv");

beforeEach(() => {
    stores.clear();
    failTransactionPuts = false;
    lastTransaction = Promise.resolve();
});

describe("loadKv / saveKv", () => {
    it("round-trips through encrypted storage with the session key", async () => {
        expect(await kv.loadKv("tagOutbox")).toBeUndefined();
        const entries = [{ fileId: 1, intendedTags: ["a"], enqueuedAt: 5 }];
        await kv.saveKv("tagOutbox", entries);
        expect(await kv.loadKv("tagOutbox")).toEqual(entries);
        const stored = stores.get("kv")?.get("tagOutbox");
        expect(String(stored?.encryptedData).startsWith("session-key|")).toBe(
            true,
        );
    });

    it("uses an explicit cache key when given", async () => {
        await kv.saveKv("favoriteMembership", [1, 2], "other-key");
        await expect(kv.loadKv("favoriteMembership")).rejects.toThrow(
            "wrong key",
        );
        expect(await kv.loadKv("favoriteMembership", "other-key")).toEqual([
            1, 2,
        ]);
    });
});

describe("phash chunks", () => {
    const entry = (hash: string) => ({ hash }) as never;

    it("applies later chunks and removals over earlier ones", async () => {
        await kv.appendPhashChunk(
            new Map([
                [1, entry("a")],
                [2, entry("b")],
            ]),
            "k",
        );
        await kv.appendPhashChunk(
            new Map([
                [1, entry("a2")],
                [2, null],
            ]),
            "k",
        );
        expect((await kv.loadPhashMeta("k"))?.nextChunkId).toBe(2);
        expect(await kv.loadAllPhashChunks("k")).toEqual(
            new Map([[1, entry("a2")]]),
        );
        await kv.clearPhashChunks("k");
        expect((await kv.loadAllPhashChunks("k")).size).toBe(0);
        expect((await kv.loadPhashMeta("k"))?.nextChunkId).toBe(0);
    });
});

describe("embedding chunks", () => {
    const meta = { version: 2 as const, modelId: "m", dims: 2, nextChunkId: 0 };
    // Embedding chunks use the real cipher, so these are real 32-byte keys.
    const cacheKey = Buffer.alloc(32, 1).toString("base64");
    const otherKey = Buffer.alloc(32, 2).toString("base64");

    type JsonEntries = Record<number, number[] | null>;

    const bits = (vectors: ReadonlyMap<number, Float32Array>) =>
        [...vectors]
            .sort(([a], [b]) => a - b)
            .map(([id, vector]) => [id, [...new Uint32Array(vector.buffer)]]);

    /** Seed an old-format index and return what it should load as. */
    const seedJsonIndex = async (): Promise<Map<number, Float32Array>> => {
        const vector = (seed: number): number[] => [
            Math.fround(Math.sin(seed)),
            Math.fround(Math.cos(seed)),
        ];
        const first: JsonEntries = {};
        for (let id = 1; id <= 900; id++) {
            first[id] = vector(id);
        }
        const second: JsonEntries = { 1: vector(5000), 2: null };
        for (let id = 901; id <= 1300; id++) {
            second[id] = vector(id);
        }
        const chunks = [first, second, { 3: null, 4: vector(6000) }];
        const reference = new Map<number, Float32Array>();
        chunks.forEach((entries, chunkId) => {
            storeFor("embeddingChunks").set(chunkId, {
                chunkId,
                modelId: "m",
                dims: 2,
                encryptedData: `${cacheKey}|${JSON.stringify({ entries })}`,
                decryptionHeader: "header",
            });
            for (const [id, values] of Object.entries(entries)) {
                if (values) {
                    reference.set(Number(id), Float32Array.from(values));
                } else {
                    reference.delete(Number(id));
                }
            }
        });
        storeFor("embeddingChunks").set(3, {
            chunkId: 3,
            modelId: "other",
            dims: 2,
            encryptedData: "untouched",
            decryptionHeader: "header",
        });
        await kv.saveEmbeddingMeta({ ...meta, nextChunkId: 4 }, cacheKey);
        return reference;
    };

    it("round-trips floats bit for bit, with large file ids", async () => {
        await kv.saveEmbeddingMeta(meta, cacheKey);
        const entries = new Map([
            [2 ** 32 + 1, new Float32Array([1 / 3, -0])],
            [2 ** 50, new Float32Array([1e-45, 3.4e38])],
        ]);
        await kv.appendEmbeddingChunk(entries, cacheKey);
        const loaded = await kv.loadAllEmbeddingChunks(meta, cacheKey);
        expect(bits(loaded)).toEqual(bits(entries));
    });

    it("stores only ciphertext, bound to the cache key", async () => {
        await kv.saveEmbeddingMeta(meta, cacheKey);
        const vector = new Float32Array([0.25, 0.75]);
        await kv.appendEmbeddingChunk(new Map([[7, vector]]), cacheKey);
        const stored = stores.get("embeddingChunks")?.get(0)?.encryptedData;
        expect(stored).toBeInstanceOf(ArrayBuffer);
        expect(
            Buffer.from(stored as ArrayBuffer).includes(
                Buffer.from(vector.buffer),
            ),
        ).toBe(false);
        await expect(
            kv.loadAllEmbeddingChunks(meta, otherKey),
        ).rejects.toThrow();
    });

    it("converts a JSON index to binary rows without losing vectors", async () => {
        const reference = await seedJsonIndex();
        const loaded = await kv.loadAllEmbeddingChunks(meta, cacheKey);
        expect(bits(loaded)).toEqual(bits(reference));
        const rows = stores.get("embeddingChunks")!;
        expect([...rows.keys()]).toEqual([3, 1004, 1005]);
        expect(rows.get(3)?.encryptedData).toBe("untouched");
        expect(rows.get(1004)?.encryptedData).toBeInstanceOf(ArrayBuffer);
        expect(rows.get(1005)?.encryptedData).toBeInstanceOf(ArrayBuffer);
        expect((await kv.loadEmbeddingMeta(cacheKey))?.nextChunkId).toBe(1006);
        const again = await kv.loadAllEmbeddingChunks(meta, cacheKey);
        expect(bits(again)).toEqual(bits(reference));
    });

    it("keeps an append queued behind a converting load", async () => {
        await seedJsonIndex();
        const load = kv.loadAllEmbeddingChunks(meta, cacheKey);
        const append = kv.appendEmbeddingChunk(
            new Map([[1, [0.5, 0.5]]]),
            cacheKey,
        );
        await Promise.all([load, append]);
        const loaded = await kv.loadAllEmbeddingChunks(meta, cacheKey);
        expect(loaded.get(1)).toEqual(new Float32Array([0.5, 0.5]));
    });

    it("converts once when two tabs load a JSON index", async () => {
        const reference = await seedJsonIndex();
        vi.resetModules();
        const otherTab = await import("@/db/kv");
        const loads = await Promise.all([
            kv.loadAllEmbeddingChunks(meta, cacheKey),
            otherTab.loadAllEmbeddingChunks(meta, cacheKey),
        ]);
        for (const loaded of loads) {
            expect(bits(loaded)).toEqual(bits(reference));
        }
        const rows = stores.get("embeddingChunks")!;
        expect([...rows.keys()]).toEqual([3, 1004, 1005]);
        const again = await kv.loadAllEmbeddingChunks(meta, cacheKey);
        expect(bits(again)).toEqual(bits(reference));
    });

    it("never overwrites a chunk when the saved next id is behind", async () => {
        await kv.saveEmbeddingMeta(meta, cacheKey);
        await kv.appendEmbeddingChunk(new Map([[1, [1, 2]]]), cacheKey);
        await kv.appendEmbeddingChunk(new Map([[2, [3, 4]]]), cacheKey);
        // As left by another tab whose append began before these two.
        await kv.saveEmbeddingMeta({ ...meta, nextChunkId: 1 }, cacheKey);
        await kv.appendEmbeddingChunk(new Map([[3, [5, 6]]]), cacheKey);
        const loaded = await kv.loadAllEmbeddingChunks(meta, cacheKey);
        expect([...loaded.keys()]).toEqual([1, 2, 3]);
        expect((await kv.loadEmbeddingMeta(cacheKey))?.nextChunkId).toBe(3);
    });

    it("keeps every old row when the rewrite fails", async () => {
        const reference = await seedJsonIndex();
        const before = new Map(stores.get("embeddingChunks"));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        failTransactionPuts = true;
        const loaded = await kv.loadAllEmbeddingChunks(meta, cacheKey);
        expect(bits(loaded)).toEqual(bits(reference));
        expect(stores.get("embeddingChunks")).toEqual(before);
        expect(warn).toHaveBeenCalledOnce();
        warn.mockRestore();
    });

    it("appends in order, applies removals, and filters by model", async () => {
        await kv.saveEmbeddingMeta(meta, cacheKey);
        await kv.appendEmbeddingChunk(
            new Map([
                [1, [1, 2]],
                [3, [7, 8]],
            ]),
            cacheKey,
        );
        await kv.appendEmbeddingChunk(
            new Map<number, ArrayLike<number> | null>([
                [1, new Float32Array([3, 4])],
                [2, [5, 6]],
                [3, null],
            ]),
            cacheKey,
        );
        await kv.appendEmbeddingChunk(new Map(), cacheKey);
        const current = (await kv.loadEmbeddingMeta(cacheKey))!;
        expect(current.nextChunkId).toBe(2);
        const loaded = await kv.loadAllEmbeddingChunks(current, cacheKey);
        expect([...loaded.entries()].map(([id, v]) => [id, [...v]])).toEqual([
            [1, [3, 4]],
            [2, [5, 6]],
        ]);
        const otherModel = { ...current, modelId: "other" };
        expect((await kv.loadAllEmbeddingChunks(otherModel, cacheKey)).size).toBe(0);
        expect(stores.get("embeddingChunks")?.get(0)).toMatchObject({
            chunkId: 0,
            modelId: "m",
            dims: 2,
        });
    });

    it("gives concurrent appends distinct chunk ids", async () => {
        await kv.saveEmbeddingMeta(meta, cacheKey);
        await Promise.all([
            kv.appendEmbeddingChunk(new Map([[1, [1, 2]]]), cacheKey),
            kv.appendEmbeddingChunk(new Map([[2, [3, 4]]]), cacheKey),
        ]);
        const current = (await kv.loadEmbeddingMeta(cacheKey))!;
        expect(current.nextChunkId).toBe(2);
        expect((await kv.loadAllEmbeddingChunks(current, cacheKey)).size).toBe(2);
    });
});
