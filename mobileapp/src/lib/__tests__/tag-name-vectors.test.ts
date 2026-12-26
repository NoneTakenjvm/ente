import { beforeEach, describe, expect, it, vi } from "vitest";
import { runSessionResets } from "@/lib/session-lifecycle";
import { loadTagNameVectors } from "@/lib/tag-name-vectors";

const mocks = vi.hoisted(() => ({
    kv: {} as Record<string, unknown>,
    load: vi.fn<(key: string) => Promise<unknown>>(),
    embed: vi.fn<(text: string) => Promise<Float32Array>>(),
    mayLoad: vi.fn<() => boolean>(),
    release: vi.fn(),
    save: vi.fn<(key: string, value: unknown) => Promise<void>>(),
}));

vi.mock("sonner", () => ({ toast: { loading: vi.fn(), dismiss: vi.fn() } }));
vi.mock("@/db/kv", () => ({
    loadKv: mocks.load,
    saveKv: mocks.save,
}));
vi.mock("@/lib/kit-embedding", () => ({
    KIT_EMBEDDING_MODEL_ID: "test-model",
    embedTextInWorker: mocks.embed,
    releaseTextModel: mocks.release,
}));
vi.mock("@/lib/text-model-guard", () => ({
    mayLoadTextModelUnasked: mocks.mayLoad,
}));

/** One distinct vector per name, told apart by its length of prompt. */
const vectorFor = (name: string): Float32Array =>
    Float32Array.from([`a photo of ${name}`.length, 1]);

beforeEach(() => {
    runSessionResets();
    mocks.kv = {};
    mocks.load.mockImplementation(async (key) => mocks.kv[key]);
    mocks.embed.mockReset();
    mocks.embed.mockImplementation(async (text) =>
        Float32Array.from([text.length, 1]));
    mocks.mayLoad.mockReset();
    mocks.mayLoad.mockReturnValue(true);
    mocks.release.mockReset();
    mocks.save.mockReset();
    mocks.save.mockImplementation(async (key, value) => {
        mocks.kv[key] = structuredClone(value);
    });
});

describe("loadTagNameVectors", () => {
    it("reads each name once, saves it and frees the model", async () => {
        await loadTagNameVectors(["dog"]);
        const vectors = await loadTagNameVectors(["dog", "horse"]);

        expect(mocks.embed.mock.calls).toEqual([
            ["a photo of dog"],
            ["a photo of horse"],
        ]);
        expect(vectors.get("horse")).toEqual(vectorFor("horse"));
        expect(mocks.release).toHaveBeenCalledTimes(2);
        expect(mocks.kv.tagNameVectors).toEqual({
            modelId: "test-model",
            byTag: { dog: [14, 1], horse: [16, 1] },
        });
    });

    it("uses saved vectors in a later session without the model", async () => {
        await loadTagNameVectors(["dog"]);
        runSessionResets();
        mocks.embed.mockClear();
        mocks.release.mockClear();

        const vectors = await loadTagNameVectors(["dog"]);
        expect(vectors.get("dog")).toEqual(vectorFor("dog"));
        expect(mocks.embed).not.toHaveBeenCalled();
        expect(mocks.release).not.toHaveBeenCalled();
    });

    it("reads a name once when two callers ask for it together", async () => {
        const [first, second] = await Promise.all([
            loadTagNameVectors(["dog", "cat"]),
            loadTagNameVectors(["cat", "dog"]),
        ]);
        expect([...first.keys()].sort()).toEqual(["cat", "dog"]);
        expect([...second.keys()].sort()).toEqual(["cat", "dog"]);
        expect(mocks.embed).toHaveBeenCalledTimes(2);
    });

    it("returns the names even if they cannot be saved", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.save.mockRejectedValue(new Error("no space"));
        const vectors = await loadTagNameVectors(["dog"]);
        expect(vectors.get("dog")).toEqual(vectorFor("dog"));
        vi.restoreAllMocks();
    });

    it("reads the names when the saved ones cannot be loaded", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.load.mockRejectedValueOnce(new Error("unreadable"));
        const vectors = await loadTagNameVectors(["dog"]);
        expect(vectors.get("dog")).toEqual(vectorFor("dog"));
        vi.restoreAllMocks();
    });

    it("reads names after a logout cut off an earlier read", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        let stopReading: (error: Error) => void = () => undefined;
        mocks.embed.mockReturnValueOnce(
            new Promise((_, reject) => {
                stopReading = reject;
            }),
        );
        const cutOff = loadTagNameVectors(["dog"]);
        await vi.waitFor(() => expect(mocks.embed).toHaveBeenCalledOnce());
        runSessionResets();
        stopReading(new Error("terminated"));
        await cutOff;

        const vectors = await loadTagNameVectors(["dog"]);
        expect(vectors.get("dog")).toEqual(vectorFor("dog"));
        vi.restoreAllMocks();
    });

    it("does not load the model when it may not load unasked", async () => {
        mocks.mayLoad.mockReturnValue(false);
        const vectors = await loadTagNameVectors(["dog"]);
        expect(vectors.size).toBe(0);
        expect(mocks.embed).not.toHaveBeenCalled();
    });

    it("keeps the names it could read and retries after a reset", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.embed
            .mockResolvedValueOnce(vectorFor("dog"))
            .mockRejectedValueOnce(new Error("no memory"));

        const vectors = await loadTagNameVectors(["dog", "cat"]);
        expect([...vectors.keys()]).toEqual(["dog"]);
        expect(mocks.release).toHaveBeenCalledTimes(1);

        await loadTagNameVectors(["cat"]);
        expect(mocks.embed).toHaveBeenCalledTimes(2);

        runSessionResets();
        const retried = await loadTagNameVectors(["dog", "cat"]);
        expect([...retried.keys()]).toEqual(["dog", "cat"]);
        expect(mocks.embed).toHaveBeenCalledTimes(3);
        vi.restoreAllMocks();
    });
});
