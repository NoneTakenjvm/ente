import { loadKv, saveKv } from "@/db/kv";
import {
    learningPhotoIds,
    loadTagDetectors,
    scoreFilesInWorker,
    type DetectorLibrary,
} from "@/lib/tag-detector-job";
import { logOddsOf } from "@/lib/tag-detectors";

/** Photos of one tag that look like they should carry it. */
export interface MissingTagGroup {
    tag: string;
    /** Most likely photo first. */
    fileIds: number[];
}

/** Photos are suggested for a tag from a 70% chance on. */
const MIN_LOG_ODDS = logOddsOf(0.7);

/** Learning photos a tag needs before it is checked. */
const MIN_TAGGED_PHOTOS = 8;

/** Photos per scoring call, so buffers stay small on a phone. */
const SCORE_SLICE_SIZE = 2000;

/** Key of a dismissed suggestion of {@link tag} for one photo. */
export const missingTagKey = (fileId: number, tag: string): string =>
    `${fileId}:${tag}`;

/** Load the encrypted set of dismissed suggestions (see {@link missingTagKey}). */
export const hydrateMissingTagDismissals = async (): Promise<Set<string>> =>
    new Set(await loadKv("missingTagDismissals"));

/** Write the whole dismissed-suggestion set. */
export const persistMissingTagDismissals = (
    dismissals: ReadonlySet<string>,
): Promise<void> => saveKv("missingTagDismissals", [...dismissals]);

/**
 * Group the photos that probably lack a tag, largest group first.
 *
 * @param logOdds row-major `fileIds × tagNames`
 */
export const groupMissingTags = (
    tagNames: readonly string[],
    fileIds: readonly number[],
    logOdds: Float32Array,
    fileIdsByTag: ReadonlyMap<string, ReadonlySet<number>>,
    dismissed: ReadonlySet<string>,
): MissingTagGroup[] =>
    tagNames
        .map((tag, column): MissingTagGroup => {
            const tagged = fileIdsByTag.get(tag);
            const suggestions: { fileId: number; score: number }[] = [];
            fileIds.forEach((fileId, row) => {
                const score = logOdds[row * tagNames.length + column]!;
                if (
                    score >= MIN_LOG_ODDS &&
                    !tagged?.has(fileId) &&
                    !dismissed.has(missingTagKey(fileId, tag))
                ) {
                    suggestions.push({ fileId, score });
                }
            });
            suggestions.sort((a, b) => b.score - a.score);
            return { tag, fileIds: suggestions.map(({ fileId }) => fileId) };
        })
        .filter((group) => group.fileIds.length > 0)
        .sort(
            (a, b) =>
                b.fileIds.length - a.fileIds.length ||
                a.tag.localeCompare(b.tag),
        );

/** Keep only the suggestions for {@link fileIds}; groups without any drop out. */
export const limitMissingTagGroups = (
    groups: readonly MissingTagGroup[],
    fileIds: ReadonlySet<number>,
): MissingTagGroup[] =>
    groups
        .map((group) => ({
            tag: group.tag,
            fileIds: group.fileIds.filter((fileId) => fileIds.has(fileId)),
        }))
        .filter((group) => group.fileIds.length > 0);

/** Check every tagged photo for learnable tags it probably lacks. */
export const findMissingTags = async (
    library: DetectorLibrary,
    dismissed: ReadonlySet<string>,
): Promise<MissingTagGroup[]> => {
    const fileIds = learningPhotoIds(library);
    const candidates = [...library.learningTags].filter((tag) => {
        const tagged = library.fileIdsByTag.get(tag);
        return (
            fileIds.filter((fileId) => tagged?.has(fileId)).length >=
            MIN_TAGGED_PHOTOS
        );
    });
    const detectorsByTag = await loadTagDetectors(candidates, library);
    const detectors = candidates.flatMap(
        (tag) => detectorsByTag.get(tag) ?? [],
    );
    if (detectors.length === 0) {
        return [];
    }
    const tagNames = candidates.filter((tag) => detectorsByTag.has(tag));
    const logOdds = new Float32Array(fileIds.length * detectors.length);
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
    return groupMissingTags(
        tagNames,
        fileIds,
        logOdds,
        library.fileIdsByTag,
        dismissed,
    );
};
