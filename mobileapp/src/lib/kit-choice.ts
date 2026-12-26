/**
 * Which kit suits a photo, judged with the tag detectors.
 *
 * [Note: Kit choice]
 *
 * A kit is right when the photo has every tag of the kit and none of the tags
 * that only other kits have. Its chance is the product of `p` over its own tags
 * and `1 − p` over all other kit tags. Divided by the same product for a photo
 * with no kit tag at all, only the log-odds of the kit's own tags are left. So
 * kits are compared by the sum of their tags' log-odds: a larger kit wins only
 * when each extra tag is more likely there than not.
 */
import { logOddsOf, type TagDetector } from "@/lib/tag-detectors";

export interface KitChoice {
    id: string;
    /** The kit's tags and the tags they imply. */
    tags: readonly string[];
}

/** How likely the shown photos are to have each kit tag. */
export interface KitPresenceEstimate {
    tagNames: string[];
    /** Shown photos with a vector. */
    fileIds: number[];
    /** {@link kitChoiceLogOdds}, row-major `fileIds × tagNames`. */
    logOdds: Float32Array;
}

/**
 * Log-odds of a chance of 1 − 10⁻⁶. Used for tags a photo is known to carry,
 * its negative for tags nothing is known about, and as the cap in between.
 */
const CERTAIN_LOG_ODDS = Math.log(1e6 - 1);

/** A tag on fewer photos than this still counts as this common. */
const MIN_TAG_PREVALENCE = 0.02;

/**
 * Log-odds of a tag for choosing a kit. A tag that is on very few photos counts
 * as a bit more common than it was, or a kit made last week would hardly ever
 * be suggested.
 */
export const kitChoiceLogOdds = (
    logOdds: number,
    { prevalence }: Pick<TagDetector, "prevalence">,
): number => {
    const boost = Math.max(
        0,
        logOddsOf(MIN_TAG_PREVALENCE) - logOddsOf(prevalence),
    );
    return Math.min(
        CERTAIN_LOG_ODDS,
        Math.max(-CERTAIN_LOG_ODDS, logOdds + boost),
    );
};

/**
 * Chance (0..1) per kit that a photo has exactly that kit's tags. Kits with a
 * tag that has no log-odds are left out.
 *
 * @param logOddsByTag {@link kitChoiceLogOdds} of every kit tag that is known
 */
export const kitMatchChances = (
    kits: readonly KitChoice[],
    logOddsByTag: ReadonlyMap<string, number>,
): Map<string, number> => {
    let noTagLogChance = 0;
    for (const logOdds of logOddsByTag.values()) {
        noTagLogChance -= Math.log1p(Math.exp(logOdds));
    }
    const chances = new Map<string, number>();
    for (const kit of kits) {
        if (kit.tags.every((tag) => logOddsByTag.has(tag))) {
            let logChance = noTagLogChance;
            for (const tag of kit.tags) {
                logChance += logOddsByTag.get(tag)!;
            }
            chances.set(kit.id, Math.exp(logChance));
        }
    }
    return chances;
};

/**
 * Count, per kit, the shown photos it suits best among the kits not excluded.
 *
 * Every photo with a vector or a kit tag goes to exactly one kit, so unchecking
 * a kit sends its photos to the next best one. Ties go to the kit with more
 * tags, then the lower id.
 */
export const countKitPresence = (
    kits: readonly KitChoice[],
    shownFileIds: readonly number[],
    fileIdsByTag: ReadonlyMap<string, ReadonlySet<number>>,
    estimate: KitPresenceEstimate,
    excludedKitIds: ReadonlySet<string>,
): Map<string, number> => {
    const counts = new Map(kits.map((kit) => [kit.id, 0]));
    const included = kits.filter(
        (kit) => kit.tags.length > 0 && !excludedKitIds.has(kit.id),
    );
    const columnByTag = new Map(
        estimate.tagNames.map((tag, column) => [tag, column]),
    );
    const rowByFileId = new Map(estimate.fileIds.map((id, row) => [id, row]));

    for (const fileId of shownFileIds) {
        const row = rowByFileId.get(fileId);
        let best: KitChoice | undefined;
        let bestScore = Number.NEGATIVE_INFINITY;
        let hasEvidence = row !== undefined;
        for (const kit of included) {
            let score = 0;
            for (const tag of kit.tags) {
                const column = columnByTag.get(tag);
                if (fileIdsByTag.get(tag)?.has(fileId)) {
                    hasEvidence = true;
                    score += CERTAIN_LOG_ODDS;
                } else if (row === undefined || column === undefined) {
                    score -= CERTAIN_LOG_ODDS;
                } else {
                    score +=
                        estimate.logOdds[
                            row * estimate.tagNames.length + column
                        ]!;
                }
            }
            if (
                !best ||
                score > bestScore ||
                (score === bestScore && breaksTieOver(kit, best))
            ) {
                best = kit;
                bestScore = score;
            }
        }
        if (best && hasEvidence) {
            counts.set(best.id, counts.get(best.id)! + 1);
        }
    }
    return counts;
};

const breaksTieOver = (kit: KitChoice, other: KitChoice): boolean =>
    kit.tags.length === other.tags.length ?
        kit.id < other.id :
        kit.tags.length > other.tags.length;
