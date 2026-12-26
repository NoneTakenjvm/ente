import { registerReset } from "@/lib/session-lifecycle";
/**
 * On-device CLIP image embeddings for kit nearness ranking.
 *
 * Inference runs in {@link ../workers/clip-embedding.worker.ts} (Transformers.js
 * + MobileCLIP2-S2 vision tower). Loads WASM `fp32` first (ORT init),
 * then upgrades to WebGPU `fp32` if the FastViT graph runs.
 * Scan uses an ORT **batch size** (Auto or 4/8/12/16): multiple thumbnails go
 * through one forward pass. Up to two batches stay in flight so JPEG decode of
 * the next overlaps GPU work on the current. Embeddings are flushed to IDB as
 * encrypted chunks via an async write queue (O(batch), not O(library)). Changing
 * {@link KIT_EMBEDDING_MODEL_ID} invalidates the index.
 *
 * Full-library scans are started explicitly from Manage → Settings. Elsewhere
 * only a few photos are scanned: the examples of a nearness sort and the photos
 * coming up in Tag Helper.
 *
 * Videos are never embedded (poster thumbnail ≠ content). Candidates come from
 * {@link eligibleImageFiles}; any stale video vectors in {@link existing} are
 * dropped at job start.
 */
import {
    KIT_EMBEDDING_DIMS,
    KIT_EMBEDDING_MODEL_ID,
} from "@/lib/embedding-vector";
import { guardTextModel } from "@/lib/text-model-guard";
import { createWorkerClient, type WorkerClient } from "@/lib/worker-client";
import { getSessionCacheKey } from "@/lib/cache-key";
import {
    CLIP_EMBEDDING_BATCH_SIZE_AUTO,
    clampClipEmbeddingBatchSize,
} from "@/lib/app-settings";
import {
    getDecryptedThumbnailBytes,
} from "@/lib/thumbnail-bytes";
import {
    appendEmbeddingChunk,
    clearEmbeddingChunks,
    loadAllEmbeddingChunks,
    loadEmbeddingMeta,
    saveEmbeddingMeta,
    type PersistedEmbeddingMeta,
} from "@/db/kv";
import {
    eligibleImageFiles,
    progressReporter,
    runWithConcurrency,
} from "@/lib/job-utils";
import { isEnteVideoFile } from "@/lib/media-kind";
import { waitWhileGalleryScrolling } from "@/lib/gallery-scroll-activity";
import type { EnteFile } from "ente-media/file";
import { useSettingsStore } from "@/stores/settings-store";
import type {
    ClipEmbeddingBatchMode,
    ClipEmbeddingDevice,
    ClipEmbeddingDtype,
    ClipEmbeddingEmbedBatchDoneMessage,
    ClipEmbeddingEmbedTextDoneMessage,
    ClipEmbeddingInbound,
    ClipEmbeddingInitDoneMessage,
    ClipEmbeddingOutbound,
    ClipEmbeddingWarmTextDoneMessage,
} from "@/workers/clip-embedding-worker-types";

export { KIT_EMBEDDING_DIMS, KIT_EMBEDDING_MODEL_ID };

/**
 * In-RAM CLIP vector. Packed floats use ~4 bytes/dim instead of JS number[]
 * (~8+ bytes/element plus array overhead) across the full index.
 */
export type EmbeddingVector = Float32Array;

export type EmbeddingMap = Map<number, EmbeddingVector>;
export type ReadonlyEmbeddingMap = ReadonlyMap<number, EmbeddingVector>;

type KitEmbeddingDevice = ClipEmbeddingDevice;

/**
 * Ensure a dims-checked Float32Array (returns the same instance when already packed).
 */
export const packEmbeddingVector = (
    data: ArrayLike<number>,
): EmbeddingVector | undefined => {
    if (data.length !== KIT_EMBEDDING_DIMS) {
        return undefined;
    }
    if (data instanceof Float32Array) {
        return data;
    }
    return Float32Array.from(data);
};

/** JSON / mldata wire form — number[] only. */
export const embeddingToNumberArray = (
    vector: ArrayLike<number>,
): number[] => (Array.isArray(vector) ? vector : Array.from(vector));

/**
 * How long a loaded model stays in memory with nothing to do. Terminating its
 * worker is the only way to get the memory back.
 */
const MODEL_IDLE_MS = 120_000;

const thumbnailPrefetchConcurrency = 20;
/** Flush dirty vectors once this many accumulate. */
const writeChunkSize = 64;
/** UI progress updates — avoid setState on every embed. */
const progressMinIntervalMs = 200;

let activeDevice: KitEmbeddingDevice | undefined;
let activeDtype: ClipEmbeddingDtype | undefined;
let activeBatchMode: ClipEmbeddingBatchMode | undefined;
let batchFallbackReason: string | undefined;
/** Why WebGPU was skipped / failed (for Settings toast + console). */
let webGpuSkipReason: string | undefined;

let initPromise: Promise<void> | undefined;

/** Forget what the vision worker reported once it is gone. */
const resetWorkerState = (): void => {
    initPromise = undefined;
    activeDevice = undefined;
    activeDtype = undefined;
    activeBatchMode = undefined;
    batchFallbackReason = undefined;
    webGpuSkipReason = undefined;
};

const createClipWorker = (): Worker =>
    new Worker(new URL("../workers/clip-embedding.worker.ts", import.meta.url));

type ClipWorkerClient = WorkerClient<ClipEmbeddingInbound, ClipEmbeddingOutbound>;

/** Holds the vision model. */
const clipWorker: ClipWorkerClient = createWorkerClient({
    createWorker: createClipWorker,
    idleMs: MODEL_IDLE_MS,
    onTerminate: resetWorkerState,
});

/** Holds the text model, apart so that either model can be freed alone. */
const textWorker: ClipWorkerClient = createWorkerClient({
    createWorker: createClipWorker,
    idleMs: MODEL_IDLE_MS,
});

/** Requests to one worker that may overlap, see [Note: CLIP models take turns]. */
interface WorkerTurn {
    worker: ClipWorkerClient;
    /** Settles once the turn before is over and its model is freed. */
    start: Promise<void>;
    /** Settles once every request of this turn is answered. */
    end: Promise<void>;
}

let latestTurn: WorkerTurn = {
    worker: clipWorker,
    start: Promise.resolve(),
    end: Promise.resolve(),
};

/** Aborted on logout, so that requests still waiting for their turn give up. */
let session = new AbortController();

/**
 * Run a request when it is its worker's turn.
 *
 * [Note: CLIP models take turns]
 *
 * Each model takes hundreds of megabytes, and both at once are more than some
 * phones give a page. So only requests to the same worker overlap. One to the
 * other worker waits until they are answered and frees their model first.
 */
const inTurn = <T>(
    worker: ClipWorkerClient,
    request: () => Promise<T>,
): Promise<T> => {
    if (latestTurn.worker !== worker) {
        const previous = latestTurn;
        latestTurn = {
            worker,
            start: previous.end.then(() => previous.worker.release()),
            end: Promise.resolve(),
        };
    }
    const turn = latestTurn;
    const { signal } = session;
    const reply = turn.start.then(() => {
        signal.throwIfAborted();
        return request();
    });
    turn.end = Promise.allSettled([turn.end, reply]).then(() => undefined);
    return reply;
};

const isCoarsePointerMobile = (): boolean => {
    if (typeof window === "undefined" || !window.matchMedia) {
        return false;
    }
    return window.matchMedia("(pointer: coarse)").matches;
};

/**
 * Default ORT batch size when settings are Auto.
 * WebGPU benefits from larger batches; WASM stays small (CPU + memory).
 */
const defaultKitEmbeddingBatchSizeFor = (
    device: KitEmbeddingDevice,
): number => {
    if (device === "webgpu") {
        return isCoarsePointerMobile() ? 2 : 6;
    }
    return isCoarsePointerMobile() ? 1 : 2;
};

/**
 * Resolve ORT batch size from a persisted setting (Auto or 4/8/12/16).
 */
const resolveKitEmbeddingBatchSize = (
    device: KitEmbeddingDevice,
    setting: number,
): number => {
    const clamped = clampClipEmbeddingBatchSize(setting);
    if (clamped === CLIP_EMBEDDING_BATCH_SIZE_AUTO) {
        return defaultKitEmbeddingBatchSizeFor(device);
    }
    return clamped;
};

/** Set when a true batch forward failed and the worker serialised. */
export const getKitEmbeddingBatchFallbackReason = (): string | undefined =>
    batchFallbackReason;

/** Human-readable reason when the session fell back to WASM. */
export const getKitEmbeddingWebGpuSkipReason = (): string | undefined =>
    webGpuSkipReason;

/** Load the model (WASM, then WebGPU upgrade) if it is not already resident. */
const ensureKitEmbeddingWorkerReady = (): Promise<void> => {
    initPromise ??= inTurn(clipWorker, () =>
        clipWorker.request({ kind: "init" }))
        .then((reply) => {
            const done = reply as ClipEmbeddingInitDoneMessage;
            if (done.error) {
                throw new Error(done.error);
            }
            activeDevice = done.device;
            activeDtype = done.dtype;
            webGpuSkipReason = done.webGpuSkipReason;
            if (webGpuSkipReason && done.device === "wasm") {
                console.warn(
                    "[kit-embedding] falling back to WASM:",
                    webGpuSkipReason,
                );
            }
            console.warn(
                `[kit-embedding] ${KIT_EMBEDDING_MODEL_ID} device=${done.device} dtype=${done.dtype ?? "?"}`,
            );
        })
        .catch((error: unknown) => {
            resetWorkerState();
            throw error;
        });
    return initPromise;
};

type EmbedBatchResults = ClipEmbeddingEmbedBatchDoneMessage["results"];

const embedBatchInWorker = async (
    items: Array<{ fileId: number; bytes: Uint8Array }>,
): Promise<EmbedBatchResults> => {
    const payload = items.map((item) => ({
        fileId: item.fileId,
        bytes: item.bytes.slice(),
    }));
    const done = (await inTurn(clipWorker, () =>
        clipWorker.request(
            { kind: "embed-batch", items: payload },
            payload.map((item) => item.bytes.buffer),
        ))) as ClipEmbeddingEmbedBatchDoneMessage;
    if (done.error) {
        throw new Error(done.error);
    }
    if (done.batchMode) {
        activeBatchMode = done.batchMode;
    }
    if (done.batchFallbackReason) {
        batchFallbackReason = done.batchFallbackReason;
    }
    return done.results;
};

/**
 * Embed image bytes in the CLIP worker without touching the index. Results are
 * parallel to `items`; a failed image has no vector.
 */
export const embedImagesInWorker = async (
    items: Array<{ fileId: number; bytes: Uint8Array }>,
): Promise<EmbedBatchResults> => {
    await ensureKitEmbeddingWorkerReady();
    const batchSize = resolveKitEmbeddingBatchSize(
        activeDevice ?? "wasm",
        useSettingsStore.getState().clipEmbeddingBatchSize,
    );
    const results: EmbedBatchResults = [];
    for (let start = 0; start < items.length; start += batchSize) {
        results.push(
            ...(await embedBatchInWorker(items.slice(start, start + batchSize))),
        );
    }
    return results;
};

/**
 * Embed a short text prompt with the CLIP text tower, in its own worker.
 * The text never leaves the device and is not logged.
 */
export const embedTextInWorker = async (text: string): Promise<Float32Array> => {
    const done = (await requestTextModel({
        kind: "embed-text",
        text,
    })) as ClipEmbeddingEmbedTextDoneMessage;
    if (!done.vector) {
        throw new Error("embed-text returned no vector");
    }
    return done.vector;
};

/**
 * Start loading the CLIP text tower so the first {@link embedTextInWorker}
 * call doesn't wait for the model download.
 */
export const warmTextModelInWorker = async (): Promise<void> => {
    await requestTextModel({ kind: "warm-text" });
};

/** Free the text model's memory once nothing is using it. */
export const releaseTextModel = (): void => {
    textWorker.release();
};

const requestTextModel = (
    message:
        | { kind: "embed-text"; text: string } |
        { kind: "warm-text" },
): Promise<
    ClipEmbeddingEmbedTextDoneMessage | ClipEmbeddingWarmTextDoneMessage
> =>
    inTurn(textWorker, () =>
        guardTextModel(async () => {
            const done = (await textWorker.request(message)) as
                ClipEmbeddingEmbedTextDoneMessage |
                ClipEmbeddingWarmTextDoneMessage;
            if (done.error) {
                throw new Error(done.error);
            }
            return done;
        }));

const emptyMeta = (): PersistedEmbeddingMeta => ({
    version: 2,
    modelId: KIT_EMBEDDING_MODEL_ID,
    dims: KIT_EMBEDDING_DIMS,
    nextChunkId: 0,
});

/**
 * Load the chunked embedding index (v2). Legacy v1 monolith is ignored.
 * Vectors are stored L2-normalized and packed as {@link Float32Array}.
 */
export const hydrateEmbeddingIndex = async (): Promise<EmbeddingMap> => {
    const cacheKey = getSessionCacheKey();
    const meta = await loadEmbeddingMeta(cacheKey);
    if (meta?.modelId !== KIT_EMBEDDING_MODEL_ID) {
        return new Map();
    }
    return loadAllEmbeddingChunks(meta, cacheKey);
};

/**
 * Drop embedding vectors for video files (poster thumbnail ≠ content).
 *
 * Returns the same map instance when nothing was removed.
 */
export const stripVideoEmbeddings = (
    entries: ReadonlyEmbeddingMap,
    files: readonly EnteFile[],
): EmbeddingMap => {
    let removed = false;
    for (const file of files) {
        if (isEnteVideoFile(file) && entries.has(file.id)) {
            removed = true;
            break;
        }
    }
    if (!removed) {
        return entries instanceof Map ? entries : new Map(entries);
    }
    const next = new Map(entries);
    for (const file of files) {
        if (isEnteVideoFile(file)) {
            next.delete(file.id);
        }
    }
    return next;
};

/**
 * Async write queue: dirty vectors flush as encrypted IDB chunks without
 * blocking the embed loop. Each flush is O(dirty), not O(full library).
 */
class EmbeddingWriteQueue {
    private dirty: EmbeddingMap = new Map();
    private readonly cacheKey: string;
    private flushChain = Promise.resolve();
    private failures = 0;

    constructor(cacheKey: string) {
        this.cacheKey = cacheKey;
    }

    enqueue(fileId: number, vector: EmbeddingVector): void {
        this.dirty.set(fileId, vector);
        if (this.dirty.size >= writeChunkSize) {
            this.scheduleFlush();
        }
    }

    scheduleFlush(): void {
        if (this.dirty.size === 0) {
            return;
        }
        const batch = new Map(this.dirty);
        this.dirty.clear();
        this.flushChain = this.flushChain
            .then(async () => {
                await appendEmbeddingChunk(batch, this.cacheKey);
                // Cross-device: upload this dirty batch (dynamic import avoids cycle).
                void import("@/lib/organizer-clip-sync").then(
                    ({ enqueueOrganizerClipUpload }) => {
                        enqueueOrganizerClipUpload(batch);
                    },
                );
            })
            .catch((error: unknown) => {
                this.failures += 1;
                console.warn("[kit-embedding] chunk flush failed", error);
                // Re-queue so drain() can retry once at the end.
                for (const [id, vector] of batch) {
                    this.dirty.set(id, vector);
                }
            });
    }

    async drain(): Promise<void> {
        this.scheduleFlush();
        await this.flushChain;
        if (this.dirty.size > 0) {
            this.scheduleFlush();
            await this.flushChain;
        }
        if (this.failures > 0) {
            console.warn(
                `[kit-embedding] ${this.failures} chunk flush failure(s)`,
            );
        }
    }
}

/**
 * Ensure meta exists for this model (clears obsolete chunks when needed).
 * Call before appending embedding chunks.
 */
export const ensureEmbeddingMeta = async (cacheKey: string): Promise<void> => {
    const existing = await loadEmbeddingMeta(cacheKey);
    if (existing?.modelId === KIT_EMBEDDING_MODEL_ID) {
        return;
    }
    await clearEmbeddingChunks();
    await saveEmbeddingMeta(emptyMeta(), cacheKey);
};

type KitEmbeddingProgress = {
    completed: number;
    total: number;
    phase: "model" | "embed";
    device?: KitEmbeddingDevice;
    dtype?: ClipEmbeddingDtype;
    /** ORT batch size requested (images per forward pass). */
    batchSize?: number;
    /** How the worker actually issued the last forward. */
    batchMode?: ClipEmbeddingBatchMode;
};

type RunKitEmbeddingJobOptions = {
    files: readonly EnteFile[];
    userId: number;
    existing?: EmbeddingMap;
    /**
     * When set, only these files are candidates (still must be owned images).
     * Default: every owned image in {@link files}.
     */
    onlyFileIds?: ReadonlySet<number>;
    onProgress?: (progress: KitEmbeddingProgress) => void;
    /**
     * Called after chunk flushes / job end so UI can refresh rankings.
     */
    onBatchPersisted?: (entries: EmbeddingMap) => void;
    signal?: AbortSignal;
};

type ReadyThumb = {
    file: EnteFile;
    bytes: Uint8Array;
};

/**
 * Embed owned images missing vectors. Prefetches thumbs, runs ORT in batches,
 * and flushes encrypted chunks via {@link EmbeddingWriteQueue}.
 */
export const runKitEmbeddingJob = async (
    options: RunKitEmbeddingJobOptions,
): Promise<EmbeddingMap> => {
    const cacheKey = getSessionCacheKey();
    // Always copy — the job mutates the map; don't alias the zustand store.
    const entries = new Map(
        stripVideoEmbeddings(
            options.existing ?? (await hydrateEmbeddingIndex()),
            options.files,
        ),
    );
    options.onProgress?.({ completed: 0, total: 1, phase: "model" });
    await ensureKitEmbeddingWorkerReady();
    const device = activeDevice ?? "wasm";
    const batchSize = resolveKitEmbeddingBatchSize(
        device,
        useSettingsStore.getState().clipEmbeddingBatchSize,
    );
    console.warn(
        `[kit-embedding] ${KIT_EMBEDDING_MODEL_ID} device=${device} dtype=${activeDtype ?? "?"} batchSize=${batchSize}`,
    );
    options.onProgress?.({
        completed: 0,
        total: 1,
        phase: "model",
        device,
        dtype: activeDtype,
        batchSize,
        batchMode: activeBatchMode,
    });
    const chunkSize = Math.max(batchSize * 3, 12);

    let candidates = eligibleImageFiles(options.files, options.userId);
    if (options.onlyFileIds) {
        candidates = candidates.filter((file) =>
            options.onlyFileIds!.has(file.id));
    }
    const todo = candidates.filter((file) => !entries.has(file.id));
    const total = todo.length;
    if (total === 0) {
        options.onProgress?.({
            completed: 0,
            total: 0,
            phase: "embed",
            device,
            dtype: activeDtype,
            batchSize,
            batchMode: activeBatchMode,
        });
        return entries;
    }

    await ensureEmbeddingMeta(cacheKey);
    const writeQueue = new EmbeddingWriteQueue(cacheKey);

    let completed = 0;

    const reportProgress = progressReporter(progressMinIntervalMs, () => {
        options.onProgress?.({
            completed,
            total,
            phase: "embed",
            device,
            dtype: activeDtype,
            batchSize,
            batchMode: activeBatchMode,
        });
    });
    const noteProgress = (force = false): void => {
        reportProgress(force || completed >= total);
    };

    /** Fetch one chunk of thumbnails; files without bytes count as skipped. */
    const prefetchChunk = async (files: EnteFile[]): Promise<ReadyThumb[]> => {
        const thumbs: ReadyThumb[] = [];
        await runWithConcurrency(
            files,
            thumbnailPrefetchConcurrency,
            async (file) => {
                if (options.signal?.aborted) {
                    return;
                }
                await waitWhileGalleryScrolling(options.signal);
                if (options.signal?.aborted) {
                    return;
                }
                const bytes = await getDecryptedThumbnailBytes(file);
                if (bytes) {
                    thumbs.push({ file, bytes });
                } else {
                    completed += 1;
                    noteProgress();
                }
            },
        );
        return thumbs;
    };

    const applyBatchResults = (results: EmbedBatchResults): void => {
        for (const result of results) {
            if (result.vector) {
                entries.set(result.fileId, result.vector);
                writeQueue.enqueue(result.fileId, result.vector);
            }
            completed += 1;
        }
        noteProgress();
    };

    /**
     * Keep up to two ORT batches in flight so the worker can decode batch
     * N+1 while the GPU runs N. Awaiting each batch before posting the next
     * was the "jumps of 8 then pause" boundary.
     */
    const maxInFlightBatches = 2;
    const inFlight: Array<Promise<EmbedBatchResults>> = [];
    const applyOldestBatch = async (): Promise<void> => {
        const finished = await inFlight.shift();
        if (finished) {
            applyBatchResults(finished);
        }
    };

    const chunks: EnteFile[][] = [];
    for (let start = 0; start < todo.length; start += chunkSize) {
        chunks.push(todo.slice(start, start + chunkSize));
    }
    // The next chunk is fetched while the current one is embedded.
    let nextThumbs: Promise<ReadyThumb[]> | undefined = prefetchChunk(
        chunks[0]!,
    );

    try {
        noteProgress(true);
        for (let index = 0; index < chunks.length; index += 1) {
            if (options.signal?.aborted) {
                break;
            }
            const thumbs = (await nextThumbs)!;
            nextThumbs =
                index + 1 < chunks.length ?
                    prefetchChunk(chunks[index + 1]!) :
                    undefined;
            for (let start = 0; start < thumbs.length; start += batchSize) {
                if (options.signal?.aborted) {
                    break;
                }
                inFlight.push(
                    embedBatchInWorker(
                        thumbs.slice(start, start + batchSize).map((item) => ({
                            fileId: item.file.id,
                            bytes: item.bytes,
                        })),
                    ),
                );
                if (inFlight.length >= maxInFlightBatches) {
                    await applyOldestBatch();
                }
            }
        }
        while (inFlight.length > 0) {
            await applyOldestBatch();
        }
    } finally {
        // Settle fetches and batches left over by an abort or a failed batch.
        await nextThumbs?.catch(() => undefined);
        await Promise.allSettled(inFlight);
        noteProgress(true);
        await writeQueue.drain();
        options.onBatchPersisted?.(entries);
    }

    return entries;
};

/** Tear down the CLIP workers (e.g. on logout). Safe to call when unused. */
const terminateKitEmbeddingWorkers = (): void => {
    const reason = new Error("CLIP worker terminated");
    session.abort(reason);
    session = new AbortController();
    clipWorker.terminate(reason);
    textWorker.terminate(reason);
};

registerReset(terminateKitEmbeddingWorkers);
