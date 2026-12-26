import type { Collection } from "ente-media/collection";
import type { EnteFile } from "ente-media/file";
import type { PhashEntry } from "@/lib/crop-match";
import { getSessionCacheKey } from "@/lib/cache-key";
import type {
    ViewSession,
    ViewSessionTombstone,
} from "@/lib/view-sessions";
import { unwrapBytes, wrapBytes } from "./blob-store";
import { decryptCachePayload, encryptCachePayload } from "./crypto";
import {
    applyEmbeddingChunk,
    encodeEmbeddingChunk,
} from "./embedding-chunk-codec";
import { getOrganizerDB, type KvKey } from "./index";

export interface PersistedTagIndex {
    tags: string[];
    fileIdsByTag: Record<string, number[]>;
}

/** Meta for chunked phash storage (v4); entries live in the `phashChunks` store. */
interface PersistedPhashMeta {
    version: 4;
    nextChunkId: number;
}

/** fileId → entry, or null for a file removed since earlier chunks. */
interface PhashChunkPayload {
    entries: Record<number, PhashEntry | null>;
}

/** fileId → combined quality score in [0, 1] (higher = better). */
interface PersistedQualityIndex {
    version: 3;
    entries: Record<number, number>;
}

interface PersistedTagOutboxEntry {
    fileId: number;
    intendedTags: string[];
    enqueuedAt: number;
}

interface PersistedFavoriteOutboxEntry {
    fileId: number;
    isFavorite: boolean;
    fileHashAndTypeKey?: string;
    enqueuedAt: number;
}

interface PersistedVisibilityOutboxEntry {
    fileId: number;
    visibility: number;
    enqueuedAt: number;
}

export interface PersistedDerivedReplaceOutboxEntry {
    fileId: number;
    width: number;
    height: number;
    kind: "crop" | "rotate" | "auto-crop" | "video-edit" | "compress";
    enqueuedAt: number;
    /** @deprecated Legacy field; ignored on hydrate. */
    bytesBase64?: string;
}

/** Decrypted trash item persisted for offline / Manage → Trash. */
export interface PersistedTrashItem {
    file: EnteFile;
    updatedAt: number;
    deleteBy: number;
}

export interface PersistedTrashCollectionKey {
    id: number;
    key: string;
}

/**
 * Meta for chunked embedding storage (v2). Vectors live in the
 * {@code embeddingChunks} object store — each flush encrypts only the dirty
 * batch, not the whole library. Chunk rows are discovered via getAllKeys (no
 * growing chunkIds list to re-encrypt every flush).
 */
export interface PersistedEmbeddingMeta {
    version: 2;
    modelId: string;
    dims: number;
    nextChunkId: number;
}

/** JSON chunk written by older versions; `null` removes a file. */
interface JsonEmbeddingChunkPayload {
    entries: Record<number, number[] | null>;
}

interface PersistedViewSessions {
    sessions: ViewSession[];
    /** Deleted session ids retained for cloud LWW merge. */
    tombstones?: ViewSessionTombstone[];
}

/** One learned tag detector as stored; see `tag-detector-job.ts`. */
export interface PersistedTagDetector {
    weights: number[];
    offset: number;
    prevalence: number;
    /** Learning photos there were in the library. */
    libraryCount: number;
    /** `packFileIds` of the photos that had the tag. */
    taggedIds: string;
    /** Whether the CLIP vector of the tag's name was known to it. */
    hadNameVector: boolean;
}

/** Detectors by tag name; another `modelId` or `recipe` makes them stale. */
export interface PersistedTagDetectors {
    modelId: string;
    recipe: number;
    byTag: Record<string, PersistedTagDetector>;
}

/** CLIP text vectors by tag name. */
interface PersistedTagNameVectors {
    modelId: string;
    byTag: Record<string, number[]>;
}

/** Which photos the people named in Ente are on; see `core/api/people.ts`. */
export interface PersistedPeople {
    /** Server time up to which changes were pulled. */
    updatedAt: number;
    fileIdsByPerson: Record<string, number[]>;
}

/** Decrypted value type of every `kv` record, by key. */
interface KvValues {
    collections: Collection[];
    tagIndex: PersistedTagIndex;
    /** Older versions are still present on disk; callers check `version`. */
    phashIndex: { version?: number; nextChunkId?: number };
    qualityIndex: PersistedQualityIndex;
    /** Pair keys from `exemptPairKey` that Similar never flags. */
    similarExemptions: string[];
    tagDetectors: PersistedTagDetectors;
    tagNameVectors: PersistedTagNameVectors;
    /** `tagCheckKey`s: tags the user said a photo does not need. */
    missingTagDismissals: string[];
    /** `tagCheckKey`s: tags the user said are right. */
    incorrectTagDismissals: string[];
    people: PersistedPeople;
    embeddingIndex: PersistedEmbeddingMeta;
    tagOutbox: PersistedTagOutboxEntry[];
    favoriteOutbox: PersistedFavoriteOutboxEntry[];
    /**
     * File IDs present in the user's Favourites collection on remote
     * (membership oracle — independent of deduped library `collectionID`).
     */
    favoriteMembership: number[];
    visibilityOutbox: PersistedVisibilityOutboxEntry[];
    derivedReplaceOutbox: PersistedDerivedReplaceOutboxEntry[];
    trashItems: PersistedTrashItem[];
    trashCollectionKeys: PersistedTrashCollectionKey[];
    viewSessions: PersistedViewSessions;
}

/** Embedding rows read and decrypted together, to bound memory use. */
const EMBEDDING_LOAD_BATCH_SIZE = 8;

/** Vectors per chunk when the embedding index is rewritten. */
const EMBEDDING_REWRITE_CHUNK_SIZE = 1024;

/**
 * Ids left free before the rewritten chunks. A tab that still runs the old
 * version may be about to write to the next one, and would drop a chunk there.
 */
const EMBEDDING_REWRITE_ID_GAP = 1000;

/**
 * Load and decrypt a `kv` record; `undefined` when nothing is stored.
 *
 * @param cacheKey defaults to the session cache key.
 */
export const loadKv = async <K extends keyof KvValues & KvKey>(
    key: K,
    cacheKey: string = getSessionCacheKey(),
): Promise<KvValues[K] | undefined> => {
    const db = await getOrganizerDB();
    const record = await db.get("kv", key);
    if (!record) {
        return undefined;
    }
    return decryptCachePayload<KvValues[K]>(
        {
            encryptedData: record.encryptedData,
            decryptionHeader: record.decryptionHeader,
        },
        cacheKey,
    );
};

/** Encrypt and store a `kv` record. */
export const saveKv = async <K extends keyof KvValues & KvKey>(
    key: K,
    value: KvValues[K],
    cacheKey: string = getSessionCacheKey(),
): Promise<void> => {
    const payload = await encryptCachePayload(value, cacheKey);
    const db = await getOrganizerDB();
    await db.put("kv", { key, ...payload });
};

/**
 * Load the phash chunk meta. Older monolithic indexes (v3 and below) hold
 * point-sampled hashes that no longer compare against current ones, so they
 * read as absent and the caller rescans.
 */
export const loadPhashMeta = async (
    cacheKey: string,
): Promise<PersistedPhashMeta | undefined> => {
    const meta = await loadKv("phashIndex", cacheKey);
    return meta?.version === 4 ? (meta as PersistedPhashMeta) : undefined;
};

/**
 * Append one encrypted chunk of phash entries; a `null` entry removes that
 * file. Callers must serialize appends so chunk ids never collide.
 *
 * [Note: Chunked phash persistence]
 *
 * Hashing a library writes many small chunks instead of re-encrypting the
 * whole index each time, and deletions are tombstones rather than rewrites.
 * Chunk ids only grow and IndexedDB returns rows in key order, so on load a
 * later chunk overrides an earlier one. {@link clearPhashChunks} compacts.
 */
export const appendPhashChunk = async (
    entries: ReadonlyMap<number, PhashEntry | null>,
    cacheKey: string,
): Promise<void> => {
    const meta = (await loadPhashMeta(cacheKey)) ?? {
        version: 4,
        nextChunkId: 0,
    };
    const payload: PhashChunkPayload = {
        entries: Object.fromEntries(entries),
    };
    const encrypted = await encryptCachePayload(payload, cacheKey);
    const db = await getOrganizerDB();
    await db.put("phashChunks", { chunkId: meta.nextChunkId, ...encrypted });
    const nextMeta: PersistedPhashMeta = {
        version: 4,
        nextChunkId: meta.nextChunkId + 1,
    };
    await saveKv("phashIndex", nextMeta, cacheKey);
};

/** Read every phash chunk, applying later chunks (and removals) over earlier ones. */
export const loadAllPhashChunks = async (
    cacheKey: string,
): Promise<Map<number, PhashEntry>> => {
    const db = await getOrganizerDB();
    // IndexedDB returns rows in chunk id order.
    const records = await db.getAll("phashChunks");
    const payloads = await Promise.all(
        records.map((record) =>
            decryptCachePayload<PhashChunkPayload>(
                {
                    encryptedData: record.encryptedData,
                    decryptionHeader: record.decryptionHeader,
                },
                cacheKey,
            )),
    );
    const entries = new Map<number, PhashEntry>();
    for (const payload of payloads) {
        for (const [id, entry] of Object.entries(payload.entries)) {
            if (entry) {
                entries.set(Number(id), entry);
            } else {
                entries.delete(Number(id));
            }
        }
    }
    return entries;
};

/** Drop all phash chunks and reset the meta (before a compacting rewrite). */
export const clearPhashChunks = async (cacheKey: string): Promise<void> => {
    const db = await getOrganizerDB();
    await db.clear("phashChunks");
    const meta: PersistedPhashMeta = { version: 4, nextChunkId: 0 };
    await saveKv("phashIndex", meta, cacheKey);
};

export const loadEmbeddingMeta = async (
    cacheKey: string,
): Promise<PersistedEmbeddingMeta | undefined> => {
    const parsed = await loadKv("embeddingIndex", cacheKey);
    return parsed?.version === 2 ? parsed : undefined;
};

export const saveEmbeddingMeta = (
    meta: PersistedEmbeddingMeta,
    cacheKey: string,
): Promise<void> => saveKv("embeddingIndex", meta, cacheKey);

export const clearEmbeddingChunks = async (): Promise<void> => {
    const db = await getOrganizerDB();
    await db.clear("embeddingChunks");
};

let embeddingAppends: Promise<void> = Promise.resolve();

/**
 * Encrypt and append one embedding chunk; a `null` entry removes that file.
 * Accepts packed or plain vectors — disk payload is always raw floats.
 *
 * [Note: Serialized embedding chunk appends]
 *
 * CLIP scans, the mldata pull and edits all append chunks, maybe from several
 * tabs. `put` on a reused id silently replaces (drops) the earlier chunk, so
 * {@link writeEmbeddingRows} picks the ids inside its transaction. Appends also
 * run one at a time, so that a later one always wins.
 *
 * @throws when no embedding meta is stored (see `ensureEmbeddingMeta`).
 */
export const appendEmbeddingChunk = (
    entries: ReadonlyMap<number, ArrayLike<number> | null>,
    cacheKey: string,
): Promise<void> => {
    if (entries.size === 0) {
        return Promise.resolve();
    }
    return runAfterEmbeddingAppends(async () => {
        const meta = await loadEmbeddingMeta(cacheKey);
        if (!meta) {
            throw new Error("Embedding index meta missing");
        }
        const row = await encryptEmbeddingRow(meta, entries, cacheKey);
        await writeEmbeddingRows([row], [], meta, cacheKey);
    });
};

/**
 * Decrypt all chunks for the given model and merge into a packed map,
 * applying later chunks (and removals) over earlier ones. Converts JSON chunks
 * left by older versions.
 */
export const loadAllEmbeddingChunks = (
    meta: PersistedEmbeddingMeta,
    cacheKey: string,
): Promise<Map<number, Float32Array>> =>
    runAfterEmbeddingAppends(async () => {
        const { vectors, chunkIds, hasJsonRows } = await readEmbeddingRows(
            meta,
            cacheKey,
        );
        if (hasJsonRows) {
            try {
                await convertJsonEmbeddingChunks(
                    meta,
                    vectors,
                    chunkIds,
                    cacheKey,
                );
            } catch {
                console.warn("[kv] embedding index conversion failed");
            }
        }
        return vectors;
    });

/** Run `task` in the serial chain of embedding index writes. */
const runAfterEmbeddingAppends = <T>(task: () => Promise<T>): Promise<T> => {
    const result = embeddingAppends.then(task);
    embeddingAppends = result.then(
        () => undefined,
        () => undefined,
    );
    return result;
};

/** A row of the `embeddingChunks` store that has no id yet. */
type EmbeddingRow = Awaited<ReturnType<typeof encryptEmbeddingRow>>;

const encryptEmbeddingRow = async (
    { modelId, dims }: PersistedEmbeddingMeta,
    entries: ReadonlyMap<number, ArrayLike<number> | null>,
    cacheKey: string,
) => ({
    modelId,
    dims,
    ...(await wrapBytes(encodeEmbeddingChunk(entries, dims), cacheKey)),
});

/**
 * Store `rows` after all others and delete the rows `replacedIds`, or do
 * neither when another tab replaced these already.
 */
const writeEmbeddingRows = async (
    rows: readonly EmbeddingRow[],
    replacedIds: readonly number[],
    meta: PersistedEmbeddingMeta,
    cacheKey: string,
): Promise<void> => {
    const db = await getOrganizerDB();
    const transaction = db.transaction("embeddingChunks", "readwrite");
    const { store } = transaction;
    const storedIds = (await store.getAllKeys()) as number[];
    if (!replacedIds.every((chunkId) => storedIds.includes(chunkId))) {
        return;
    }
    const firstId = Math.max((storedIds.at(-1) ?? -1) + 1, meta.nextChunkId);
    await Promise.all([
        ...rows.map((row, index) =>
            store.put({ chunkId: firstId + index, ...row })),
        ...replacedIds.map((chunkId) => store.delete(chunkId)),
        transaction.done,
    ]);
    await saveEmbeddingMeta(
        { ...meta, nextChunkId: firstId + rows.length },
        cacheKey,
    );
};

/**
 * Merge the rows of `meta`'s model, a few at a time. Also returns their ids and
 * whether any of them is still JSON.
 */
const readEmbeddingRows = async (
    meta: PersistedEmbeddingMeta,
    cacheKey: string,
): Promise<{
    vectors: Map<number, Float32Array>;
    chunkIds: number[];
    hasJsonRows: boolean;
}> => {
    const db = await getOrganizerDB();
    const keys = await db.getAllKeys("embeddingChunks");
    const vectors = new Map<number, Float32Array>();
    const chunkIds: number[] = [];
    let hasJsonRows = false;
    for (let start = 0; start < keys.length; start += EMBEDDING_LOAD_BATCH_SIZE) {
        const rows = await Promise.all(
            keys
                .slice(start, start + EMBEDDING_LOAD_BATCH_SIZE)
                .map((key) => db.get("embeddingChunks", key)),
        );
        // Another tab rewrote the index since the keys were read: start over.
        if (!rows.every((row) => row !== undefined)) {
            return readEmbeddingRows(meta, cacheKey);
        }
        const accepted = rows.filter(
            (row) => row.modelId === meta.modelId && row.dims === meta.dims,
        );
        const appliers = await Promise.all(
            accepted.map((row) => decryptEmbeddingRow(row, cacheKey)),
        );
        for (const apply of appliers) {
            apply(vectors);
        }
        for (const row of accepted) {
            chunkIds.push(row.chunkId);
            hasJsonRows ||= typeof row.encryptedData === "string";
        }
    }
    return { vectors, chunkIds, hasJsonRows };
};

/** Decrypt a row into a function that applies it over earlier chunks. */
const decryptEmbeddingRow = async (
    {
        encryptedData,
        decryptionHeader,
        dims,
    }: {
        encryptedData: ArrayBuffer | string;
        decryptionHeader: string;
        dims: number;
    },
    cacheKey: string,
): Promise<(vectors: Map<number, Float32Array>) => void> => {
    if (typeof encryptedData !== "string") {
        const bytes = await unwrapBytes(
            { encryptedData, decryptionHeader },
            cacheKey,
        );
        return (vectors) => applyEmbeddingChunk(bytes, dims, vectors);
    }
    const { entries } =
        await decryptCachePayload<JsonEmbeddingChunkPayload>(
            { encryptedData, decryptionHeader },
            cacheKey,
        );
    return (vectors) => {
        for (const [id, vector] of Object.entries(entries)) {
            if (vector === null) {
                vectors.delete(Number(id));
            } else if (Array.isArray(vector) && vector.length === dims) {
                vectors.set(Number(id), Float32Array.from(vector));
            }
        }
    };
};

/**
 * Replace the rows `oldChunkIds` with binary chunks holding `vectors`.
 *
 * [Note: One-time JSON embedding chunk conversion]
 *
 * Older versions stored chunks as encrypted JSON, which is too slow and too
 * memory hungry to load on a phone. The first load rewrites them as raw floats,
 * so no photo has to be scanned again. The puts and deletes share one
 * transaction: on failure every old row stays and the next load retries.
 *
 * This function, and the JSON branch of the loader, can be deleted once every
 * device has opened the new version.
 */
const convertJsonEmbeddingChunks = async (
    model: PersistedEmbeddingMeta,
    vectors: ReadonlyMap<number, Float32Array>,
    oldChunkIds: readonly number[],
    cacheKey: string,
): Promise<void> => {
    const meta = await loadEmbeddingMeta(cacheKey);
    if (meta?.modelId !== model.modelId || meta.dims !== model.dims) {
        return;
    }
    const entries = [...vectors];
    const rows: EmbeddingRow[] = [];
    for (
        let start = 0;
        start < entries.length;
        start += EMBEDDING_REWRITE_CHUNK_SIZE
    ) {
        const chunk = entries.slice(start, start + EMBEDDING_REWRITE_CHUNK_SIZE);
        rows.push(await encryptEmbeddingRow(meta, new Map(chunk), cacheKey));
    }
    await writeEmbeddingRows(
        rows,
        oldChunkIds,
        { ...meta, nextChunkId: meta.nextChunkId + EMBEDDING_REWRITE_ID_GAP },
        cacheKey,
    );
};
