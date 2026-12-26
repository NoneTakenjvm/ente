/**
 * What the people on a photo say about its tags.
 *
 * [Note: People evidence]
 *
 * CLIP can hardly tell two people apart, but Ente's face recognition can. For
 * each tag this counts how often the people named in Ente are on learning photos
 * with and without it, and picks the one or two that say most about it, as long
 * as the link is clearly more than chance. They split photos into groups: both of
 * them on it, only one, or neither. How much more common the tag is in a photo's
 * group than overall is added to the log-odds of the tag's detector.
 *
 * The more of a tag the people explain, the less its detector counts, down to
 * half. All it could learn about a person is what they wore and where they were.
 *
 * It is only counting, so it is done again on every load and never saved.
 *
 * Ente finds faces some time after an upload. Photos newer than the newest one
 * with a named person are therefore left to the detector alone: "nobody is
 * listed" says nothing about them yet.
 */
import { logOddsOf, type OutsideEvidence } from "@/lib/tag-detectors";

/** Ids of the photos each person named in Ente is on, by the person's id. */
export type PeopleIndex = ReadonlyMap<string, ReadonlySet<number>>;

export interface PeopleEvidence {
    /** Photos of the people that say most about the tag. */
    fileIdsByPerson: readonly ReadonlySet<number>[];
    /** Log-odds to add; bit `n` of the index is set when person `n` is on it. */
    logOddsByGroup: readonly number[];
    /** Share of the detector's own log-odds that still counts. */
    detectorWeight: number;
    /** Newest photo to judge. */
    newestFileId: number;
}

/** Learning photos that show the same of the chosen people. */
interface PhotoGroup {
    photos: number;
    tagged: number;
}

/** People that one tag may depend on. */
const MAX_PEOPLE = 2;

/**
 * How much likelier (in nats) the tags must be when split by a person than when
 * not. Chance alone gets there about once in 200 people.
 */
const MIN_LINK = 4;

/**
 * Prepare to weigh the people on `photoIds`. The returned function does so for
 * one tag, given the photos that carry it; it is undefined for a tag that has
 * nothing to do with anyone.
 */
export const createPeopleWeigher = (
    photoIds: readonly number[],
    people: PeopleIndex,
): ((taggedIds: Iterable<number>) => PeopleEvidence | undefined) => {
    let newestFileId = 0;
    for (const fileIds of people.values()) {
        for (const fileId of fileIds) {
            newestFileId = Math.max(newestFileId, fileId);
        }
    }
    const rowById = new Map(
        photoIds
            .filter((fileId) => fileId <= newestFileId)
            .map((fileId, row) => [fileId, row]),
    );
    const rowsOf = (fileIds: Iterable<number>): number[] =>
        [...fileIds].flatMap((fileId) => rowById.get(fileId) ?? []);
    const candidates = [...people.values()].map((fileIds) => ({
        fileIds,
        rows: rowsOf(fileIds),
    }));

    return (taggedIds) => {
        const taggedRows = rowsOf(taggedIds);
        const isTagged = new Uint8Array(rowById.size);
        taggedRows.forEach((row) => {
            isTagged[row] = 1;
        });
        const all = { photos: rowById.size, tagged: taggedRows.length };

        const chosen: ReadonlySet<number>[] = [];
        const groupByRow = new Uint8Array(rowById.size);
        let groups: PhotoGroup[] = [all];
        while (chosen.length < MAX_PEOPLE) {
            let best = { link: MIN_LINK, groups, rows: [] as number[] };
            let person: ReadonlySet<number> | undefined;
            for (const { fileIds, rows } of candidates) {
                const split = splitGroups(groups, rows, groupByRow, isTagged);
                const link = tagLikelihood(split) - tagLikelihood(groups);
                if (link > best.link) {
                    best = { link, groups: split, rows };
                    person = fileIds;
                }
            }
            if (!person) {
                break;
            }
            chosen.push(person);
            for (const row of best.rows) {
                groupByRow[row]! += groups.length;
            }
            groups = best.groups;
        }
        if (chosen.length === 0) {
            return undefined;
        }
        const explained = 1 - tagLikelihood(groups) / tagLikelihood([all]);
        const detectorWeight = 1 / (1 + explained);
        // The part of the detector that no longer counts becomes the usual share.
        const usual =
            (1 - detectorWeight) * logOddsOf(all.tagged / all.photos);
        return {
            fileIdsByPerson: chosen,
            logOddsByGroup: groups.map(
                (group) => evidenceOf(group, all) + usual,
            ),
            detectorWeight,
            newestFileId,
        };
    };
};

/**
 * What the people on each photo say about each detector's tag, given the
 * {@link PeopleEvidence} for it. Undefined when no tag depends on anyone.
 */
export const weighPeopleOn = (
    fileIds: readonly number[],
    evidence: readonly (PeopleEvidence | undefined)[],
): OutsideEvidence | undefined => {
    if (evidence.every((entry) => entry === undefined)) {
        return undefined;
    }
    const logOdds = new Float32Array(fileIds.length * evidence.length);
    const detectorWeights = new Float32Array(logOdds.length).fill(1);
    evidence.forEach((entry, column) => {
        if (!entry) {
            return;
        }
        fileIds.forEach((fileId, row) => {
            if (fileId <= entry.newestFileId) {
                const group = entry.fileIdsByPerson.reduce(
                    (bits, photos, person) =>
                        photos.has(fileId) ? bits + 2 ** person : bits,
                    0,
                );
                const index = row * evidence.length + column;
                logOdds[index] = entry.logOddsByGroup[group]!;
                detectorWeights[index] = entry.detectorWeight;
            }
        });
    });
    return { logOdds, detectorWeights };
};

/** Split each group by one more person: first all without them, then all with. */
const splitGroups = (
    groups: readonly PhotoGroup[],
    rows: readonly number[],
    groupByRow: Uint8Array,
    isTagged: Uint8Array,
): PhotoGroup[] => {
    const withPerson = groups.map(() => ({ photos: 0, tagged: 0 }));
    for (const row of rows) {
        const group = withPerson[groupByRow[row]!]!;
        group.photos += 1;
        group.tagged += isTagged[row]!;
    }
    const withoutPerson = groups.map(({ photos, tagged }, index) => ({
        photos: photos - withPerson[index]!.photos,
        tagged: tagged - withPerson[index]!.tagged,
    }));
    return [...withoutPerson, ...withPerson];
};

/** Log-likelihood of the tags when each group has its own share of tagged photos. */
const tagLikelihood = (groups: readonly PhotoGroup[]): number => {
    let sum = 0;
    for (const { photos, tagged } of groups) {
        for (const count of [tagged, photos - tagged]) {
            sum += count > 0 ? count * Math.log(count / photos) : 0;
        }
    }
    return sum;
};

/**
 * How much more common the tag is in `group` than overall, as log-odds.
 *
 * One made-up photo at the usual share keeps small groups close to zero. A tag
 * on few photos cannot prove that it never occurs in a group, so what counts
 * against it is capped.
 */
const evidenceOf = (group: PhotoGroup, all: PhotoGroup): number => {
    const share = all.tagged / all.photos;
    const chance = (group.tagged + share) / (group.photos + 1);
    return Math.max(
        logOddsOf(chance) - logOddsOf(share),
        -Math.log(all.tagged + 1),
    );
};
