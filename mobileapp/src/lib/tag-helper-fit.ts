import { eligibleImageFiles } from "@/lib/job-utils";
import {
    kitChoiceLogOdds,
    kitMatchChances,
    type KitChoice,
} from "@/lib/kit-choice";
import { weighPeopleOn } from "@/lib/people-evidence";
import { sortFilesByUpload } from "@/lib/sort-files";
import {
    kitChoiceOf,
    learningPhotoIds,
    type DetectorLibrary,
    type LearnedDetector,
} from "@/lib/tag-detector-job";
import { detectTags } from "@/lib/tag-detectors";
import type { TagPreset } from "@/lib/tag-presets";
import { extractEffectiveTags } from "@/lib/tag-rules";
import { isTagIncludedInEffectsPresence } from "@/lib/tag-types";
import type { EnteFile } from "ente-media/file";

/** A kit as the Tag Helper lists it. */
export interface HelperKit extends KitChoice {
    preset: TagPreset;
    /** Learning photos that have every tag of the kit. */
    memberCount: number;
}

export interface KitFit extends HelperKit {
    /**
     * Chance (0..1) that the photo has exactly this kit's tags. Undefined
     * without a vector, or while nothing is known about one of the tags.
     */
    match: number | undefined;
}

/**
 * Whether the file has no user tag that counts toward presence.
 */
export const isFileUntagged = (
    file: EnteFile,
    includeInEffectsPresenceByName: ReadonlyMap<string, boolean>,
): boolean => {
    const isPresent = (tag: string): boolean =>
        isTagIncludedInEffectsPresence(tag, includeInEffectsPresenceByName);
    return !extractEffectiveTags(file).some(isPresent);
};

/**
 * Ids of the user's untagged, owned, non-archived images, newest upload first.
 */
export const listUntaggedImageIds = (
    files: readonly EnteFile[],
    userId: number,
    includeInEffectsPresenceByName: ReadonlyMap<string, boolean>,
): number[] => {
    const isUntagged = (file: EnteFile): boolean =>
        isFileUntagged(file, includeInEffectsPresenceByName);
    const untagged = eligibleImageFiles(files, userId).filter(isUntagged);
    return sortFilesByUpload(untagged).map((file) => file.id);
};

/** The presets that have tags, with how many photos already carry them. */
export const listHelperKits = (
    presets: readonly TagPreset[],
    library: DetectorLibrary,
): HelperKit[] => {
    const photoIds = learningPhotoIds(library);
    return presets
        .filter((preset) => preset.tags.length > 0)
        .map((preset) => {
            const kit = kitChoiceOf(preset);
            const taggedIds = kit.tags.map((tag) =>
                library.fileIdsByTag.get(tag));
            return {
                ...kit,
                preset,
                memberCount: photoIds.filter((id) =>
                    taggedIds.every((ids) => ids?.has(id))).length,
            };
        });
};

/**
 * Order the kits for one photo, best match first. Kits without a match follow,
 * the most used first.
 *
 * @param photo the photo's id and CLIP vector, if it has one
 * @param detectorByTag detectors of the kits' tags, and no others
 */
export const rankKitsForImage = (
    photo: { fileId: number; vector: Float32Array } | undefined,
    kits: readonly HelperKit[],
    detectorByTag: ReadonlyMap<string, LearnedDetector>,
): KitFit[] => {
    const logOddsByTag = new Map<string, number>();
    if (photo) {
        const { fileId, vector } = photo;
        const detectors = [...detectorByTag.values()];
        const logOdds = detectTags(
            {
                dim: vector.length,
                vectors: vector,
                outsideEvidence: weighPeopleOn(
                    [fileId],
                    detectors.map(({ people }) => people),
                ),
            },
            detectors,
        );
        [...detectorByTag].forEach(([tag, detector], column) => {
            logOddsByTag.set(tag, kitChoiceLogOdds(logOdds[column]!, detector));
        });
    }
    const matchByKitId = kitMatchChances(kits, logOddsByTag);
    return kits
        .map((kit): KitFit => ({ ...kit, match: matchByKitId.get(kit.id) }))
        .sort(
            (a, b) =>
                (b.match ?? -1) - (a.match ?? -1) ||
                b.memberCount - a.memberCount ||
                a.preset.name.localeCompare(b.preset.name),
        );
};
