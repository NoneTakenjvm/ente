/**
 * Two checks of the tagged photos: tags a photo probably lacks, and tags that do
 * not fit the photo they are on. Both use the detectors of `tag-detector-job.ts`.
 *
 * [Note: What makes a tag look wrong]
 *
 * A missing tag is judged by its chance. A tag that is already there is compared
 * with the tag's other photos instead: its detector learned from this photo too,
 * so it rarely calls the tag unlikely, least of all when few photos have it. At
 * the same length of the list the comparison finds more wrong tags, for common
 * and for rare ones. Numbers: `docs/research/kit-nearness-s2-research.md`,
 * pass 9.
 */
import {
    learningPhotoIds,
    loadTagDetectors,
    scoreFilesInWorker,
    type DetectorLibrary,
} from "@/lib/tag-detector-job";
import { logOddsOf, standardDeviation } from "@/lib/tag-detectors";

/** Photos to look at for one tag. */
export interface TagCheckGroup {
    tag: string;
    /** Clearest case first. */
    fileIds: number[];
}

/** What is left to decide for one tag. */
export interface OpenTagGroup extends TagCheckGroup {
    /** The open photos of the batch on screen. */
    batchIds: number[];
}

/** How well photos fit tags. */
interface TagFit {
    tagNames: readonly string[];
    fileIds: readonly number[];
    /** Row-major `fileIds × tagNames`. */
    logOdds: Float32Array;
}

interface ScoredPhoto {
    fileId: number;
    score: number;
}

/** Photos shown per tag; the next ones appear once all of these are settled. */
export const TAG_BATCH_SIZE = 24;

/** A missing tag is suggested from a 70% chance on. */
const MIN_MISSING_LOG_ODDS = logOddsOf(0.7);

/** Standard deviations below its tag's average photo where a tag looks wrong. */
const WRONG_TAG_DEVIATIONS = 2;

/** Learning photos a tag needs before it is checked. */
const MIN_TAGGED_PHOTOS = 8;

/** Photos per scoring call, so buffers stay small on a phone. */
const SCORE_SLICE_SIZE = 2000;

/** Key of the decision about {@link tag} on one photo. */
export const tagCheckKey = (fileId: number, tag: string): string =>
    `${fileId}:${tag}`;

/** Find the tags that tagged photos probably lack. */
export const findMissingTags = async (
    library: DetectorLibrary,
): Promise<TagCheckGroup[]> =>
    groupMissingTags(await measureTagFit(library), library.fileIdsByTag);

/**
 * Find the tags that do not seem to fit a photo they are on.
 *
 * @param removableIdsByTag see `removableFileIdsByTag`
 */
export const findIncorrectTags = async (
    library: DetectorLibrary,
    removableIdsByTag: ReadonlyMap<string, ReadonlySet<number>>,
): Promise<TagCheckGroup[]> =>
    groupIncorrectTags(
        await measureTagFit(library),
        library.fileIdsByTag,
        removableIdsByTag,
    );

/** Group the photos that probably lack a tag, largest group first. */
export const groupMissingTags = (
    fit: TagFit,
    fileIdsByTag: ReadonlyMap<string, ReadonlySet<number>>,
): TagCheckGroup[] =>
    largestFirst(
        fit.tagNames.map((tag, column) => {
            const taggedIds = fileIdsByTag.get(tag);
            const photos = scoredPhotos(
                fit,
                column,
                (fileId, score) =>
                    score >= MIN_MISSING_LOG_ODDS && !taggedIds?.has(fileId),
            );
            return {
                tag,
                fileIds: photos
                    .sort((a, b) => b.score - a.score)
                    .map(({ fileId }) => fileId),
            };
        }),
    );

/**
 * Group the photos that fit a tag they have much worse than its other photos do,
 * largest group first. Only lists photos that lose the tag when it is removed.
 */
export const groupIncorrectTags = (
    fit: TagFit,
    fileIdsByTag: ReadonlyMap<string, ReadonlySet<number>>,
    removableIdsByTag: ReadonlyMap<string, ReadonlySet<number>>,
): TagCheckGroup[] =>
    largestFirst(
        fit.tagNames.map((tag, column) => {
            const photos = scoredPhotos(
                fit,
                column,
                (fileId) => fileIdsByTag.get(tag)?.has(fileId) ?? false,
            );
            const scores = Float64Array.from(photos, ({ score }) => score);
            const average =
                scores.reduce((total, score) => total + score, 0) /
                scores.length;
            const limit =
                average - WRONG_TAG_DEVIATIONS * standardDeviation(scores);
            return {
                tag,
                fileIds: photos
                    .filter(
                        ({ fileId, score }) =>
                            score < limit &&
                            removableIdsByTag.get(tag)?.has(fileId),
                    )
                    .sort((a, b) => a.score - b.score)
                    .map(({ fileId }) => fileId),
            };
        }),
    );

/** Keep only the photos in {@link fileIds}; groups without any drop out. */
export const limitTagGroups = (
    groups: readonly TagCheckGroup[],
    fileIds: ReadonlySet<number>,
): TagCheckGroup[] =>
    groups
        .map((group) => ({
            tag: group.tag,
            fileIds: group.fileIds.filter((fileId) => fileIds.has(fileId)),
        }))
        .filter((group) => group.fileIds.length > 0);

/**
 * What is left to decide in each group; groups that are done drop out. A batch
 * that is partly settled is not filled up, so dismissing the rest of it never
 * includes photos that only just appeared.
 */
export const openTagGroups = (
    groups: readonly TagCheckGroup[],
    isOpen: (tag: string, fileId: number) => boolean,
): OpenTagGroup[] =>
    groups.flatMap(({ tag, fileIds }) => {
        const openIds = fileIds.filter((fileId) => isOpen(tag, fileId));
        const firstOpen = openIds[0];
        if (firstOpen === undefined) {
            return [];
        }
        const position = fileIds.indexOf(firstOpen);
        const start = position - (position % TAG_BATCH_SIZE);
        const batch = new Set(fileIds.slice(start, start + TAG_BATCH_SIZE));
        return [
            {
                tag,
                fileIds: openIds,
                batchIds: openIds.filter((fileId) => batch.has(fileId)),
            },
        ];
    });

/** Score every tagged photo for every tag with enough photos to judge by. */
const measureTagFit = async (library: DetectorLibrary): Promise<TagFit> => {
    const fileIds = learningPhotoIds(library);
    const candidates = [...library.learningTags].filter((tag) => {
        const tagged = library.fileIdsByTag.get(tag);
        return (
            fileIds.filter((fileId) => tagged?.has(fileId)).length >=
            MIN_TAGGED_PHOTOS
        );
    });
    const detectorByTag = await loadTagDetectors(candidates, library);
    const tagNames = candidates.filter((tag) => detectorByTag.has(tag));
    const detectors = tagNames.map((tag) => detectorByTag.get(tag)!);
    const logOdds = new Float32Array(fileIds.length * detectors.length);
    if (detectors.length === 0) {
        return { tagNames, fileIds, logOdds };
    }
    for (let start = 0; start < fileIds.length; start += SCORE_SLICE_SIZE) {
        logOdds.set(
            await scoreFilesInWorker(
                fileIds.slice(start, start + SCORE_SLICE_SIZE),
                detectors,
                library.embeddings,
            ),
            start * detectors.length,
        );
    }
    return { tagNames, fileIds, logOdds };
};

/** The photos that match, with their score for the tag in `column`. */
const scoredPhotos = (
    { tagNames, fileIds, logOdds }: TagFit,
    column: number,
    matches: (fileId: number, score: number) => boolean,
): ScoredPhoto[] => {
    const photos: ScoredPhoto[] = [];
    fileIds.forEach((fileId, row) => {
        const score = logOdds[row * tagNames.length + column]!;
        if (matches(fileId, score)) {
            photos.push({ fileId, score });
        }
    });
    return photos;
};

const largestFirst = (groups: TagCheckGroup[]): TagCheckGroup[] =>
    groups
        .filter((group) => group.fileIds.length > 0)
        .sort(
            (a, b) =>
                b.fileIds.length - a.fileIds.length ||
                a.tag.localeCompare(b.tag),
        );
