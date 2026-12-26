/**
 * Main-thread side of the tag detectors: which photos they learn from, what is
 * saved, and the photo rankings built on them. The maths is in
 * `tag-detectors.ts`, what people say about tags in `people-evidence.ts`, and
 * choosing between kits in `kit-choice.ts`.
 *
 * [Note: Learning tag detectors]
 *
 * Detectors learn from every scanned still that has at least one learning tag:
 * the tags opted into kit nearness and the tags of the kits. A photo with none
 * of them was probably never sorted, so it says nothing about a missing tag.
 *
 * Learning one tag takes up to a second on a large library, so detectors are
 * saved and learned again only once the photos behind them changed noticeably.
 * Callers learn a few tags per worker request, which lets a caller that needs
 * two tags slip in between the requests of one that needs a hundred.
 */
import { toast } from "sonner";
import { loadKv, saveKv, type PersistedTagDetector } from "@/db/kv";
import { eligibleImageFiles } from "@/lib/job-utils";
import {
    KIT_EMBEDDING_DIMS,
    KIT_EMBEDDING_MODEL_ID,
    type ReadonlyEmbeddingMap,
} from "@/lib/kit-embedding";
import {
    kitChoiceLogOdds,
    type KitChoice,
    type KitPresenceEstimate,
} from "@/lib/kit-choice";
import { isEnteVideoFile } from "@/lib/media-kind";
import { packFileIds, unpackFileIds } from "@/lib/packed-file-ids";
import {
    createPeopleWeigher,
    weighPeopleOn,
    type PeopleEvidence,
    type PeopleIndex,
} from "@/lib/people-evidence";
import { packEmbeddings } from "@/lib/relative-sort";
import { registerReset } from "@/lib/session-lifecycle";
import type {
    PackedVectors,
    ScorablePhotos,
    TagDetector,
} from "@/lib/tag-detectors";
import { loadTagNameVectors } from "@/lib/tag-name-vectors";
import type { TagPreset } from "@/lib/tag-presets";
import { withImpliedTags } from "@/lib/tag-rules";
import { createWorkerClient } from "@/lib/worker-client";
import { useEmbeddingIndexStore } from "@/stores/embedding-index-store";
import { useLibraryStore } from "@/stores/library-store";
import { usePeopleStore } from "@/stores/people-store";
import { useSessionStore } from "@/stores/session-store";
import { useTagSpeedStore } from "@/stores/tag-speed-store";
import { useTagStore } from "@/stores/tag-store";
import type {
    TagDetectorWorkerRequest,
    TagDetectorWorkerResponse,
} from "@/workers/tag-detector-worker-types";
import type { EnteFile } from "ente-media/file";

/** What detectors are learned from; a snapshot of the stores. */
export interface DetectorLibrary {
    /** Owned stills that are not archived. */
    files: readonly EnteFile[];
    embeddings: ReadonlyEmbeddingMap;
    fileIdsByTag: ReadonlyMap<string, ReadonlySet<number>>;
    /** Tags whose absence from a photo means something. */
    learningTags: ReadonlySet<string>;
    people: PeopleIndex;
}

/** A detector, and what the people on a photo say about its tag. */
export interface LearnedDetector extends TagDetector {
    people?: PeopleEvidence;
}

interface SavedDetector extends Omit<PersistedTagDetector, "weights"> {
    weights: Float32Array;
}

/** Bump when the recipe changes, so that saved detectors are learned again. */
const RECIPE = 2;

/** Tags on fewer photos than this also learn from the tag's name. */
const NAME_PHOTO_LIMIT = 64;

/** Share of a tag's photos that may change before it is learned again. */
const MAX_TAG_CHANGE = 0.05;

/** The same for the number of learning photos. */
const MAX_LIBRARY_CHANGE = 0.1;

/** Each has its own copy of the learning photos, so more would cost memory. */
const LEARNING_WORKERS = 2;

const TAGS_PER_REQUEST = 6;

/** Photos unlike the examples that a ranking by examples needs. */
const MIN_CONTRAST_PHOTOS = 64;

const LEARNING_TOAST_ID = "learning-tags";

const WORKER_IDLE_MS = 60_000;

const createDetectorWorker = (): Worker =>
    new Worker(new URL("../workers/tag-detector.worker.ts", import.meta.url));

const learningWorker = createWorkerClient<
    TagDetectorWorkerRequest,
    TagDetectorWorkerResponse
>({
    createWorker: createDetectorWorker,
    poolSize: LEARNING_WORKERS,
    idleMs: WORKER_IDLE_MS,
});

/** Separate, so that scoring never waits for tags to be learned. */
const scoringWorker = createWorkerClient<
    TagDetectorWorkerRequest,
    TagDetectorWorkerResponse
>({ createWorker: createDetectorWorker, idleMs: WORKER_IDLE_MS });

let savedDetectors: Promise<Map<string, SavedDetector>> | undefined;

/** Requests in flight by tag, so that two callers never learn the same one. */
const learningByTag = new Map<string, Promise<void>>();

/** Tags wanted and learned since the learning toast appeared. */
const wantedTags = new Set<string>();
const learnedTags = new Set<string>();
let learningCallers = 0;

/** Presence pass now running, and the newest caller's ticket. */
let presenceInFlight: Promise<unknown> | undefined;
let latestPresenceTicket = 0;

/** The library, tags and kits as they are now. */
export const currentDetectorLibrary = (): DetectorLibrary => {
    const { fileIdsByTag, typeConfig } = useTagStore.getState();
    const learningTags = new Set(
        useTagSpeedStore
            .getState()
            .presets.flatMap((preset) => kitChoiceOf(preset).tags),
    );
    for (const [tag, included] of typeConfig.includeInKitNearnessByName) {
        if (included) {
            learningTags.add(tag);
        }
    }
    return {
        files: eligibleImageFiles(
            useLibraryStore.getState().allFiles,
            useSessionStore.getState().userID ?? 0,
        ),
        embeddings: useEmbeddingIndexStore.getState().entries,
        fileIdsByTag,
        learningTags,
        people: usePeopleStore.getState().entries,
    };
};

/** A kit with its tags and every tag these imply. */
export const kitChoiceOf = ({ id, tags }: TagPreset): KitChoice => ({
    id,
    tags: withImpliedTags(
        tags,
        useTagStore.getState().typeConfig.impliedTagsByName,
    ),
});

/** Scanned stills with at least one learning tag. */
export const learningPhotoIds = ({
    files,
    embeddings,
    fileIdsByTag,
    learningTags,
}: DetectorLibrary): number[] => {
    const taggedIds = new Set<number>();
    for (const tag of learningTags) {
        for (const fileId of fileIdsByTag.get(tag) ?? []) {
            taggedIds.add(fileId);
        }
    }
    return files.flatMap(({ id }) =>
        taggedIds.has(id) && hasVector(id, embeddings) ? [id] : []);
};

/**
 * Detectors for `tagNames`; missing and outdated ones are learned first. A tag
 * is absent when there is nothing to learn from: no photo has it, or every one.
 */
export const loadTagDetectors = async (
    tagNames: readonly string[],
    library: DetectorLibrary,
): Promise<ReadonlyMap<string, LearnedDetector>> => {
    savedDetectors ??= loadSavedDetectors();
    const saved = await savedDetectors;
    const examples = await gatherExamples(tagNames, library);
    const learnable = [...examples.byTag.keys()];
    const outdated = learnable.filter((tag) =>
        isOutdated(saved.get(tag), examples, tag));
    if (outdated.length > 0) {
        await learnOutdated(outdated, saved, examples, library);
    }
    const weighPeople = createPeopleWeigher(examples.photoIds, library.people);
    return new Map(
        learnable.map((tag) => [
            tag,
            {
                ...saved.get(tag)!,
                people: weighPeople(examples.byTag.get(tag)!.taggedIds),
            },
        ]),
    );
};

/**
 * Log-odds that each photo has each detector's tag, row-major
 * `fileIds × detectors`. Every photo must have a vector.
 */
export const scoreFilesInWorker = async (
    fileIds: readonly number[],
    detectors: readonly LearnedDetector[],
    embeddings: ReadonlyEmbeddingMap,
): Promise<Float32Array> => {
    const photos = packScorablePhotos(fileIds, detectors, embeddings);
    const { logOdds, error } = await scoringWorker.request(
        { kind: "detect", photos, detectors: withoutPeople(detectors) },
        [photos.vectors.buffer],
    );
    if (!logOdds) {
        throw new Error(error ?? "Could not score photos");
    }
    return logOdds;
};

/**
 * Ids of the scanned stills in `files`, the ones that most likely have all of
 * `kitTags` first. Undefined when nothing can be learned about these tags.
 */
export const rankFilesForKit = async (
    kitTags: readonly string[],
    files: readonly EnteFile[],
    library: DetectorLibrary,
): Promise<number[] | undefined> => {
    const detectorByTag = await loadTagDetectors(kitTags, library);
    if (detectorByTag.size === 0) {
        return undefined;
    }
    const { embeddings, fileIdsByTag } = library;
    const detectors = [...detectorByTag.values()];
    const photoIds = learningPhotoIds(withLearningTags(library, kitTags));
    const photos = packScorablePhotos(photoIds, detectors, embeddings);
    const fileIds = scannedStillIds(files, embeddings);
    const candidates = packScorablePhotos(fileIds, detectors, embeddings);
    const { scores, error } = await scoringWorker.request(
        {
            kind: "score-for-kit",
            photos,
            labelsByTag: [...detectorByTag.keys()].map((tag) =>
                labelPhotos(photoIds, fileIdsByTag.get(tag))),
            detectors: withoutPeople(detectors),
            candidates,
        },
        [photos.vectors.buffer, candidates.vectors.buffer],
    );
    if (!scores) {
        throw new Error(error ?? "Could not score photos");
    }
    return sortByScore(fileIds, scores);
};

/**
 * Ids of the scanned stills in `files`, ordered by the most likely of `tags` on
 * each. Undefined when nothing can be learned about these tags.
 */
export const rankFilesByAnyTag = async (
    tags: readonly string[],
    files: readonly EnteFile[],
    library: DetectorLibrary,
): Promise<number[] | undefined> => {
    const detectors = [...(await loadTagDetectors(tags, library)).values()];
    return detectors.length > 0 ?
        rankFilesByDetectors(detectors, files, library.embeddings) :
        undefined;
};

/**
 * Ids of the scanned stills in `files`, the ones most like the examples first.
 * Undefined without scanned examples, or without other photos to compare with.
 */
export const rankFilesByExamples = async (
    exampleIds: readonly number[],
    files: readonly EnteFile[],
    library: DetectorLibrary,
): Promise<number[] | undefined> => {
    const { embeddings } = library;
    const examples = new Set(
        exampleIds.filter((id) => hasVector(id, embeddings)),
    );
    const contrastIds = (photoIds: readonly number[]): number[] =>
        photoIds.filter((id) => !examples.has(id));
    let others = contrastIds(learningPhotoIds(library));
    if (others.length < MIN_CONTRAST_PHOTOS) {
        others = contrastIds(scannedStillIds(library.files, embeddings));
    }
    if (examples.size === 0 || others.length === 0) {
        return undefined;
    }
    const photoIds = [...examples, ...others];
    const photos = packPhotos(photoIds, embeddings);
    let detector: TagDetector | undefined;
    const { error } = await scoringWorker.request(
        {
            kind: "train",
            photos,
            tags: [{ labels: labelPhotos(photoIds, examples) }],
        },
        [photos.vectors.buffer],
        ({ trained }) => {
            detector = trained?.detector;
        },
    );
    if (!detector) {
        throw new Error(error ?? "Could not learn from the photos");
    }
    const people = createPeopleWeigher(photoIds, library.people)(examples);
    return rankFilesByDetectors([{ ...detector, people }], files, embeddings);
};

/**
 * How likely the shown photos are to have each kit tag, for `countKitPresence`.
 * Undefined when a newer call superseded this one.
 *
 * [Note: Latest-wins kit presence]
 *
 * The worker answers in order, so a burst of filter edits would queue one full
 * pass each. Callers wait for the pass already running, and only the newest of
 * them starts the next one.
 */
export const estimateKitPresence = async (
    kits: readonly KitChoice[],
    shownFiles: readonly EnteFile[],
    library: DetectorLibrary,
): Promise<KitPresenceEstimate | undefined> => {
    latestPresenceTicket += 1;
    const ticket = latestPresenceTicket;
    while (presenceInFlight) {
        await presenceInFlight.catch(() => undefined);
    }
    if (ticket !== latestPresenceTicket) {
        return undefined;
    }
    const pass = runPresencePass(kits, shownFiles, library);
    presenceInFlight = pass;
    try {
        return await pass;
    } finally {
        presenceInFlight = undefined;
    }
};

const runPresencePass = async (
    kits: readonly KitChoice[],
    shownFiles: readonly EnteFile[],
    library: DetectorLibrary,
): Promise<KitPresenceEstimate> => {
    const detectorByTag = await loadTagDetectors(
        kits.flatMap((kit) => kit.tags),
        library,
    );
    const detectors = [...detectorByTag.values()];
    const fileIds = scannedStillIds(shownFiles, library.embeddings);
    const logOdds = await scoreFilesInWorker(
        fileIds,
        detectors,
        library.embeddings,
    );
    return {
        tagNames: [...detectorByTag.keys()],
        fileIds,
        logOdds: logOdds.map((value, index) =>
            kitChoiceLogOdds(value, detectors[index % detectors.length]!)),
    };
};

/** What there is to learn a set of tags from. */
interface LearningExamples {
    /** Every learning photo, with and without the tags. */
    photoIds: number[];
    /** Their number without those that count only because of the tags. */
    libraryCount: number;
    /** Tags with something to learn from. */
    byTag: Map<
        string,
        { taggedIds: number[]; nameVector: Float32Array | undefined }
    >;
}

const gatherExamples = async (
    tagNames: readonly string[],
    library: DetectorLibrary,
): Promise<LearningExamples> => {
    const photoIds = learningPhotoIds(withLearningTags(library, tagNames));
    const isLearningPhoto = new Set(photoIds);
    const taggedIdsByTag = new Map(
        tagNames.map((tag) => [
            tag,
            [...(library.fileIdsByTag.get(tag) ?? [])].filter((id) =>
                isLearningPhoto.has(id)),
        ]),
    );
    const rareTags = [...taggedIdsByTag.keys()].filter(
        (tag) => taggedIdsByTag.get(tag)!.length < NAME_PHOTO_LIMIT,
    );
    const nameVectors = await loadTagNameVectors(rareTags);
    const byTag: LearningExamples["byTag"] = new Map();
    for (const [tag, taggedIds] of taggedIdsByTag) {
        const nameVector =
            taggedIds.length < NAME_PHOTO_LIMIT ?
                nameVectors.get(tag) :
                undefined;
        if (
            taggedIds.length < photoIds.length &&
            (taggedIds.length > 0 || nameVector)
        ) {
            byTag.set(tag, { taggedIds, nameVector });
        }
    }
    return {
        photoIds,
        libraryCount: learningPhotoIds(library).length,
        byTag,
    };
};

const isOutdated = (
    detector: SavedDetector | undefined,
    examples: LearningExamples,
    tag: string,
): boolean => {
    const { taggedIds, nameVector } = examples.byTag.get(tag)!;
    if (!detector || (nameVector && !detector.hadNameVector)) {
        return true;
    }
    const previousIds = unpackFileIds(detector.taggedIds);
    const keptCount = taggedIds.filter((id) => previousIds.has(id)).length;
    const changedCount = taggedIds.length + previousIds.size - 2 * keptCount;
    return (
        changedCount > MAX_TAG_CHANGE * previousIds.size ||
        Math.abs(examples.libraryCount - detector.libraryCount) >
            MAX_LIBRARY_CHANGE * detector.libraryCount
    );
};

/** Learn `tags` into `saved`, sharing the work with other callers. */
const learnOutdated = async (
    tags: readonly string[],
    saved: Map<string, SavedDetector>,
    examples: LearningExamples,
    library: DetectorLibrary,
): Promise<void> => {
    const previous = new Map(tags.map((tag) => [tag, saved.get(tag)]));
    let waiting = [...tags];
    learningCallers += 1;
    waiting.forEach((tag) => wantedTags.add(tag));
    try {
        while (waiting.length > 0) {
            showLearningProgress();
            const free = waiting.filter((tag) => !learningByTag.has(tag));
            if (free.length > 0) {
                await Promise.all(
                    Array.from({ length: LEARNING_WORKERS }, (_, index) =>
                        learnBatch(
                            free.slice(
                                index * TAGS_PER_REQUEST,
                                (index + 1) * TAGS_PER_REQUEST,
                            ),
                            saved,
                            examples,
                            library,
                        )),
                );
                await saveDetectors(saved, library);
            } else {
                await learningByTag.get(waiting[0]!);
            }
            // Done once the detector was replaced, by this or another caller.
            waiting = waiting.filter(
                (tag) => saved.get(tag) === previous.get(tag),
            );
        }
    } finally {
        learningCallers -= 1;
        if (learningCallers === 0) {
            wantedTags.clear();
            learnedTags.clear();
            toast.dismiss(LEARNING_TOAST_ID);
        }
    }
};

const learnBatch = async (
    tags: readonly string[],
    saved: Map<string, SavedDetector>,
    examples: LearningExamples,
    { embeddings, fileIdsByTag }: DetectorLibrary,
): Promise<void> => {
    if (tags.length === 0) {
        return;
    }
    const photos = packPhotos(examples.photoIds, embeddings);
    const request = learningWorker
        .request(
            {
                kind: "train",
                photos,
                tags: tags.map((tag) => ({
                    labels: labelPhotos(
                        examples.photoIds,
                        fileIdsByTag.get(tag),
                    ),
                    nameVector: examples.byTag.get(tag)!.nameVector,
                })),
            },
            [photos.vectors.buffer],
            ({ trained }) => {
                const { tagIndex, detector } = trained!;
                const tag = tags[tagIndex]!;
                const { taggedIds, nameVector } = examples.byTag.get(tag)!;
                saved.set(tag, {
                    ...detector,
                    libraryCount: examples.libraryCount,
                    taggedIds: packFileIds(taggedIds),
                    hadNameVector: nameVector !== undefined,
                });
                learnedTags.add(tag);
                showLearningProgress();
            },
        )
        .then(({ error }) => {
            if (error) {
                throw new Error(error);
            }
        })
        .finally(() => tags.forEach((tag) => learningByTag.delete(tag)));
    tags.forEach((tag) => learningByTag.set(tag, request));
    await request;
};

const showLearningProgress = (): void => {
    // A reply can still arrive after every caller gave up.
    if (learningCallers > 0) {
        toast.loading(
            `Learning your tags… ${learnedTags.size} / ${wantedTags.size}`,
            { id: LEARNING_TOAST_ID },
        );
    }
};

/** Failing to load only means learning again. */
const loadSavedDetectors = async (): Promise<Map<string, SavedDetector>> => {
    const stored = await loadKv("tagDetectors").catch((error: unknown) => {
        console.warn("Saved tag detectors unavailable", error);
        return undefined;
    });
    return new Map(
        stored?.modelId === KIT_EMBEDDING_MODEL_ID && stored.recipe === RECIPE ?
            Object.entries(stored.byTag).map(([tag, detector]) => [
                tag,
                { ...detector, weights: Float32Array.from(detector.weights) },
            ]) :
            [],
    );
};

/** Failing to save only means learning again next time. */
const saveDetectors = async (
    detectors: ReadonlyMap<string, SavedDetector>,
    { fileIdsByTag, learningTags }: DetectorLibrary,
): Promise<void> => {
    try {
        await saveKv("tagDetectors", {
            modelId: KIT_EMBEDDING_MODEL_ID,
            recipe: RECIPE,
            byTag: Object.fromEntries(
                [...detectors]
                    // Tags that were renamed or deleted are dropped.
                    .filter(
                        ([tag]) => fileIdsByTag.has(tag) || learningTags.has(tag),
                    )
                    .map(([tag, detector]) => [
                        tag,
                        {
                            ...detector,
                            weights: Array.from(detector.weights, (weight) =>
                                Number(weight.toPrecision(6))),
                        },
                    ]),
            ),
        });
    } catch (error: unknown) {
        console.warn("Tag detectors not saved", error);
    }
};

const rankFilesByDetectors = async (
    detectors: readonly LearnedDetector[],
    files: readonly EnteFile[],
    embeddings: ReadonlyEmbeddingMap,
): Promise<number[]> => {
    const fileIds = scannedStillIds(files, embeddings);
    const logOdds = await scoreFilesInWorker(fileIds, detectors, embeddings);
    return sortByScore(
        fileIds,
        fileIds.map((_, row) =>
            Math.max(
                ...logOdds.subarray(
                    row * detectors.length,
                    (row + 1) * detectors.length,
                ),
            )),
    );
};

/** Highest score first, ties by id. */
const sortByScore = (
    fileIds: readonly number[],
    scores: ArrayLike<number>,
): number[] =>
    fileIds
        .map((id, row) => ({ id, score: scores[row]! }))
        .sort((a, b) => b.score - a.score || a.id - b.id)
        .map(({ id }) => id);

const withLearningTags = (
    library: DetectorLibrary,
    tags: readonly string[],
): DetectorLibrary => ({
    ...library,
    learningTags: new Set([...library.learningTags, ...tags]),
});

const scannedStillIds = (
    files: readonly EnteFile[],
    embeddings: ReadonlyEmbeddingMap,
): number[] =>
    files.flatMap((file) =>
        !isEnteVideoFile(file) && hasVector(file.id, embeddings) ?
            [file.id] :
            []);

/** One byte per photo, 1 when it is in `taggedIds`. */
const labelPhotos = (
    photoIds: readonly number[],
    taggedIds: ReadonlySet<number> | undefined,
): Uint8Array =>
    Uint8Array.from(photoIds, (id) => (taggedIds?.has(id) ? 1 : 0));

const packPhotos = (
    fileIds: readonly number[],
    embeddings: ReadonlyEmbeddingMap,
): PackedVectors => ({
    dim: KIT_EMBEDDING_DIMS,
    vectors: packEmbeddings(fileIds, embeddings),
});

/** Photos for `detectors` to score, with what the people on them say. */
const packScorablePhotos = (
    fileIds: readonly number[],
    detectors: readonly LearnedDetector[],
    embeddings: ReadonlyEmbeddingMap,
): ScorablePhotos => ({
    ...packPhotos(fileIds, embeddings),
    outsideEvidence: weighPeopleOn(
        fileIds,
        detectors.map(({ people }) => people),
    ),
});

/** The part of `detectors` that the worker needs. */
const withoutPeople = (
    detectors: readonly LearnedDetector[],
): TagDetector[] =>
    detectors.map(({ weights, offset, prevalence }) => ({
        weights,
        offset,
        prevalence,
    }));

const hasVector = (
    fileId: number,
    embeddings: ReadonlyEmbeddingMap,
): boolean => embeddings.get(fileId)?.length === KIT_EMBEDDING_DIMS;

registerReset(() => {
    learningWorker.terminate();
    scoringWorker.terminate();
    savedDetectors = undefined;
});
