import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
    ClipEmbeddingInbound,
    ClipEmbeddingOutbound,
} from "@/workers/clip-embedding-worker-types";

const MARK = "ntphotos-text-model-loading";

class MockWorker {
    static instances: MockWorker[] = [];
    onmessage:
        ((event: { data: ClipEmbeddingOutbound }) => void) | null = null;
    posted: ClipEmbeddingInbound[] = [];
    terminated = false;

    constructor() {
        MockWorker.instances.push(this);
    }

    postMessage(message: ClipEmbeddingInbound): void {
        this.posted.push(message);
    }

    terminate(): void {
        this.terminated = true;
    }

    /** Answer the last request. */
    reply(response: { error?: string } = {}): void {
        const { id, kind } = this.posted.at(-1)!;
        this.onmessage?.({
            data: {
                id,
                kind: `${kind}-done`,
                vector: new Float32Array(2),
                results: [],
                device: "wasm",
                ...response,
            } as ClipEmbeddingOutbound,
        });
    }
}

const storage = new Map<string, string>();
const listeners: [type: string, listener: () => void][] = [];
let visibilityState = "visible";

const addEventListener = (type: string, listener: () => void): void => {
    listeners.push([type, listener]);
};

const firePageEvent = (type: string): void => {
    for (const [listenedType, listener] of listeners) {
        if (listenedType === type) {
            listener();
        }
    }
};

const setPageVisible = (visible: boolean): void => {
    visibilityState = visible ? "visible" : "hidden";
    firePageEvent("visibilitychange");
};

/** Start the app anew, as after a page load. */
const loadApp = async () => {
    vi.resetModules();
    listeners.length = 0;
    MockWorker.instances = [];
    return {
        ...(await import("@/lib/kit-embedding")),
        ...(await import("@/lib/text-model-guard")),
        ...(await import("@/lib/session-lifecycle")),
    };
};

/** The nth worker that was started, once it has a request. */
const startedWorker = (index: number): Promise<MockWorker> =>
    vi.waitFor(() => {
        const worker = MockWorker.instances[index];
        expect(worker?.posted.length).toBeGreaterThan(0);
        return worker!;
    });

/** Let every settled promise run its callbacks. */
const settle = (): Promise<void> =>
    new Promise((resolve) => {
        setImmediate(resolve);
    });

beforeEach(() => {
    storage.clear();
    visibilityState = "visible";
    vi.stubGlobal("Worker", MockWorker);
    vi.stubGlobal("window", {
        localStorage: {
            getItem: (key: string) => storage.get(key) ?? null,
            setItem: (key: string, value: string) => storage.set(key, value),
            removeItem: (key: string) => storage.delete(key),
        },
        addEventListener,
    });
    vi.stubGlobal("document", {
        addEventListener,
        get visibilityState() {
            return visibilityState;
        },
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("text model crash guard", () => {
    it("holds back after a crash until a text request succeeds", async () => {
        storage.set(MARK, "1");
        const { embedTextInWorker, mayLoadTextModelUnasked } = await loadApp();
        expect(mayLoadTextModelUnasked()).toBe(false);

        const failed = embedTextInWorker("a photo of dog");
        (await startedWorker(0)).reply({ error: "no memory" });
        await expect(failed).rejects.toThrow("no memory");
        expect(mayLoadTextModelUnasked()).toBe(false);
        expect(storage.has(MARK)).toBe(true);

        const succeeded = embedTextInWorker("a photo of dog");
        await vi.waitFor(() =>
            expect(MockWorker.instances[0]!.posted).toHaveLength(2));
        MockWorker.instances[0]!.reply();
        await succeeded;
        expect(mayLoadTextModelUnasked()).toBe(true);
        expect(storage.has(MARK)).toBe(false);
    });

    it("remembers a crash over later starts", async () => {
        storage.set(MARK, "1");
        await loadApp();
        setPageVisible(false);
        firePageEvent("pagehide");
        const { mayLoadTextModelUnasked } = await loadApp();
        expect(mayLoadTextModelUnasked()).toBe(false);
    });

    it.each([
        ["success", {}],
        ["failure", { error: "no memory" }],
    ])("keeps the mark only while a request runs (%s)", async (_, response) => {
        const { embedTextInWorker, mayLoadTextModelUnasked } = await loadApp();
        expect(mayLoadTextModelUnasked()).toBe(true);
        const request = embedTextInWorker("a photo of dog").catch(
            () => undefined,
        );
        const worker = await startedWorker(0);
        expect(storage.has(MARK)).toBe(true);
        worker.reply(response);
        await request;
        expect(storage.has(MARK)).toBe(false);
    });

    it("leaves the mark of another tab alone", async () => {
        await loadApp();
        storage.set(MARK, "1");
        setPageVisible(false);
        firePageEvent("pagehide");
        expect(storage.has(MARK)).toBe(true);
    });

    it("lifts the mark while the page is hidden", async () => {
        const { embedTextInWorker } = await loadApp();
        void embedTextInWorker("a photo of dog").catch(() => undefined);
        await startedWorker(0);

        setPageVisible(false);
        expect(storage.has(MARK)).toBe(false);
        setPageVisible(true);
        expect(storage.has(MARK)).toBe(true);
        firePageEvent("pagehide");
        expect(storage.has(MARK)).toBe(false);
    });
});

describe("CLIP models take turns", () => {
    it("frees an idle vision model before loading the text model", async () => {
        const { embedImagesInWorker, embedTextInWorker } = await loadApp();
        const images = embedImagesInWorker([]);
        const vision = await startedWorker(0);
        vision.reply();
        await images;
        expect(vision.terminated).toBe(false);

        void embedTextInWorker("a photo of dog").catch(() => undefined);
        const text = await startedWorker(1);
        expect(vision.terminated).toBe(true);
        expect(text.posted[0]!.kind).toBe("embed-text");
    });

    it("lets a busy model finish, in both directions", async () => {
        const { embedImagesInWorker, embedTextInWorker } = await loadApp();
        const firstImages = embedImagesInWorker([]);
        const vision = await startedWorker(0);
        const names = Promise.all([
            embedTextInWorker("a photo of dog"),
            embedTextInWorker("a photo of cat"),
        ]);
        await settle();
        expect(MockWorker.instances).toHaveLength(1);

        vision.reply();
        await expect(firstImages).resolves.toEqual([]);
        const text = await startedWorker(1);
        const secondImages = embedImagesInWorker([]);
        await settle();
        expect(MockWorker.instances).toHaveLength(2);
        expect(text.posted).toHaveLength(2);

        text.reply();
        await settle();
        expect(text.terminated).toBe(false);
        text.posted.pop();
        text.reply();
        await names;
        (await startedWorker(2)).reply();
        await secondImages;
        expect(text.terminated).toBe(true);
    });

    it("drops requests that are still waiting on logout", async () => {
        const { embedImagesInWorker, embedTextInWorker, runSessionResets } =
            await loadApp();
        const images = embedImagesInWorker([]);
        await startedWorker(0);
        const text = embedTextInWorker("a photo of dog");
        runSessionResets();
        await expect(images).rejects.toThrow("terminated");
        await expect(text).rejects.toThrow("terminated");
        expect(MockWorker.instances).toHaveLength(1);
    });
});
