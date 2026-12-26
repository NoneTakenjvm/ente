/**
 * CLIP helpers for Similar: cosine distance, pair scores relative to each
 * photo's neighbourhood, pair collection and one-to-one pairing.
 *
 * Cosine distance is {@code 1 - dot} on L2-normalized embeddings (0 = identical).
 * A file's "usual" distance is the mean distance to its neighbours ranked 2nd
 * to 21st (the nearest is presumed to be the copy itself). A pair's score is
 * {@code round(100 * distance / sqrt(usualA * usualB))}, the distance in % of
 * usual, and the slider spans
 * {@link CLIP_SCORE_SLIDER_MIN}–{@link CLIP_SCORE_SLIDER_MAX}.
 *
 * Worker-safe (no DOM).
 */

/** Every collected pair as parallel arrays (row i is one pair). */
export type ClipPairs = {
    leftIds: Float64Array;
    rightIds: Float64Array;
    scores: Uint8Array;
};

/** Slider floor — near-identical copies only. */
export const CLIP_SCORE_SLIDER_MIN = 5;

/** Slider ceiling; pairs are collected up to this so the slider never rescans. */
export const CLIP_SCORE_SLIDER_MAX = 50;

/** Nearest neighbours kept per file; all but the first make up "usual". */
const NEIGHBOUR_COUNT = 21;

/** Lower limit of "usual", so bursts of near-identical shots still pair up. */
const USUAL_DISTANCE_FLOOR = 0.1;

/** "Usual" when there is no second neighbour to measure it from. */
const LONE_USUAL_DISTANCE = 0.5;

/**
 * Cosine distance between two L2-normalized vectors (0 = identical).
 * Mismatched / empty → Infinity.
 */
export const embeddingCosineDistance = (
    left: ArrayLike<number> | undefined,
    right: ArrayLike<number> | undefined,
): number => {
    if (!left?.length || !right?.length || left.length !== right.length) {
        return Number.POSITIVE_INFINITY;
    }
    let sum = 0;
    for (let i = 0; i < left.length; i++) {
        sum += left[i]! * right[i]!;
    }
    return 1 - sum;
};

/** Clamp a threshold into the Similar CLIP slider range. */
export const clampClipScoreThreshold = (score: number): number =>
    Math.min(
        CLIP_SCORE_SLIDER_MAX,
        Math.max(CLIP_SCORE_SLIDER_MIN, Math.round(score)),
    );

/**
 * Compare every pair of packed vectors and keep those scoring at most
 * {@link maxScore}. O(n²) dot products — run it in a worker.
 *
 * [Note: Similar pairs come from nearest-neighbour lists]
 *
 * Only pairs where one file is among the other's 21 nearest are scored. If `b`
 * is missing from `a`'s list then `d(a,b) >= usual(a)`, and by the triangle
 * inequality `b` lies within `4 * d(a,b)` of all of `a`'s neighbours, so
 * `usual(b) <= 4 * d(a,b)` and the pair scores at least 50. So nothing under
 * {@link CLIP_SCORE_SLIDER_MAX} is missed, except inside bursts of more than 21
 * near-identical photos (where the floor on "usual" applies), and there every
 * photo still has 21 candidates at least as close.
 *
 * @param fileIds row i of {@link packed} belongs to `fileIds[i]`
 * @param onRow called after each row with the number of rows done
 * @param queryCount only the first `queryCount` rows are searched, each
 * against every other row, so every pair has at least one query file and no
 * pair repeats. Defaults to all rows.
 */
export const collectClipPairs = (
    fileIds: ArrayLike<number>,
    packed: Float32Array,
    dims: number,
    maxScore: number = CLIP_SCORE_SLIDER_MAX,
    onRow?: (completed: number) => void,
    queryCount: number = fileIds.length,
): ClipPairs => {
    // Slots from `row * NEIGHBOUR_COUNT` are that searched row's list, nearest
    // first; unused slots hold row -1 at Infinity.
    const neighbours = new Int32Array(queryCount * NEIGHBOUR_COUNT).fill(-1);
    const distances = new Float64Array(queryCount * NEIGHBOUR_COUNT).fill(
        Number.POSITIVE_INFINITY,
    );
    for (let row = 0; row < queryCount; row++) {
        const rowList = row * NEIGHBOUR_COUNT;
        const rowLast = rowList + NEIGHBOUR_COUNT - 1;
        let rowWorst = distances[rowLast]!;
        for (let other = row + 1; other < fileIds.length; other++) {
            const distance = rowDistance(packed, dims, row, other);
            if (distance < rowWorst) {
                insertNeighbour(neighbours, distances, rowList, other, distance);
                rowWorst = distances[rowLast]!;
            }
            if (
                other < queryCount &&
                distance < distances[(other + 1) * NEIGHBOUR_COUNT - 1]!
            ) {
                const otherList = other * NEIGHBOUR_COUNT;
                insertNeighbour(neighbours, distances, otherList, row, distance);
            }
        }
        onRow?.(row + 1);
    }

    const usual = new Float64Array(queryCount);
    for (let row = 0; row < queryCount; row++) {
        usual[row] = usualDistance(distances, row * NEIGHBOUR_COUNT);
    }

    // Rows that were not searched have no list, so their "usual" is worked out
    // only when a pair needs it, in one spare list.
    const unsearchedUsual = new Map<number, number>();
    const spareNeighbours = new Int32Array(NEIGHBOUR_COUNT);
    const spareDistances = new Float64Array(NEIGHBOUR_COUNT);
    const offerSpare = (row: number, other: number): void => {
        const distance = rowDistance(packed, dims, row, other);
        if (distance < spareDistances[NEIGHBOUR_COUNT - 1]!) {
            insertNeighbour(
                spareNeighbours,
                spareDistances,
                0,
                other,
                distance,
            );
        }
    };
    // Never below the real value: it looks only at `near` and its neighbours.
    const usualUpperBound = (row: number, near: number): number => {
        spareDistances.fill(Number.POSITIVE_INFINITY);
        offerSpare(row, near);
        const nearList = near * NEIGHBOUR_COUNT;
        for (let slot = nearList; slot < nearList + NEIGHBOUR_COUNT; slot++) {
            const other = neighbours[slot]!;
            if (other >= 0 && other !== row) {
                offerSpare(row, other);
            }
        }
        return usualDistance(spareDistances, 0);
    };
    const fullScanUsual = (row: number): number => {
        spareDistances.fill(Number.POSITIVE_INFINITY);
        for (let other = 0; other < fileIds.length; other++) {
            if (other !== row) {
                offerSpare(row, other);
            }
        }
        return usualDistance(spareDistances, 0);
    };

    const leftIds: number[] = [];
    const rightIds: number[] = [];
    const scores: number[] = [];
    for (let row = 0; row < queryCount; row++) {
        const rowList = row * NEIGHBOUR_COUNT;
        for (let slot = rowList; slot < rowList + NEIGHBOUR_COUNT; slot++) {
            const other = neighbours[slot]!;
            if (other < 0) {
                break;
            }
            // An earlier row that also lists this one has already emitted it.
            if (
                other < row &&
                listHolds(neighbours, other * NEIGHBOUR_COUNT, row)
            ) {
                continue;
            }
            const distance = distances[slot]!;
            let otherUsual =
                other < queryCount ? usual[other] : unsearchedUsual.get(other);
            if (otherUsual === undefined) {
                const bound = usualUpperBound(other, row);
                if (pairScore(distance, usual[row]!, bound) > maxScore) {
                    continue;
                }
                otherUsual = fullScanUsual(other);
                unsearchedUsual.set(other, otherUsual);
            }
            const score = pairScore(distance, usual[row]!, otherUsual);
            if (score > maxScore) {
                continue;
            }
            leftIds.push(fileIds[Math.min(row, other)]!);
            rightIds.push(fileIds[Math.max(row, other)]!);
            scores.push(score);
        }
    }
    return {
        leftIds: Float64Array.from(leftIds),
        rightIds: Float64Array.from(rightIds),
        scores: Uint8Array.from(scores),
    };
};

/** Order-independent key for the pair of files `fileId` and `otherFileId`. */
export const exemptPairKey = (fileId: number, otherFileId: number): string =>
    fileId < otherFileId ?
        `${fileId}-${otherFileId}` :
        `${otherFileId}-${fileId}`;

/**
 * Pair up files whose CLIP score is at most {@link threshold}.
 *
 * [Note: One-to-one Similar pairs]
 *
 * Pairs are taken tightest first and each file joins at most one, so every
 * result is a file and its closest match that is still unpaired. Results are
 * never larger than two, so one duplicate can't pull unrelated photos in.
 *
 * @param isLive drops files no longer eligible since the pairs were collected
 * @param exemptions {@link exemptPairKey}s of pairs the user said to ignore;
 * their files stay free to pair with their next-closest match
 * @returns `[leftId, rightId]` pairs, tightest first
 */
export const groupClipPairs = (
    pairs: ClipPairs,
    threshold: number,
    isLive: (fileId: number) => boolean,
    exemptions: ReadonlySet<string> = new Set(),
): number[][] => {
    const kept: number[] = [];
    for (let i = 0; i < pairs.scores.length; i++) {
        if (
            pairs.scores[i]! <= threshold &&
            isLive(pairs.leftIds[i]!) &&
            isLive(pairs.rightIds[i]!) &&
            !exemptions.has(
                exemptPairKey(pairs.leftIds[i]!, pairs.rightIds[i]!),
            )
        ) {
            kept.push(i);
        }
    }
    kept.sort((a, b) => pairs.scores[a]! - pairs.scores[b]! || a - b);

    const pairedIds = new Set<number>();
    const groups: number[][] = [];
    for (const i of kept) {
        const leftId = pairs.leftIds[i]!;
        const rightId = pairs.rightIds[i]!;
        if (pairedIds.has(leftId) || pairedIds.has(rightId)) {
            continue;
        }
        pairedIds.add(leftId);
        pairedIds.add(rightId);
        groups.push([leftId, rightId]);
    }
    return groups;
};

/** Cosine distance between rows `row` and `other` of the packed vectors. */
const rowDistance = (
    packed: Float32Array,
    dims: number,
    row: number,
    other: number,
): number => {
    const rowStart = row * dims;
    const otherStart = other * dims;
    let dot = 0;
    for (let d = 0; d < dims; d++) {
        dot += packed[rowStart + d]! * packed[otherStart + d]!;
    }
    return 1 - dot;
};

/**
 * Insert into the nearest-first list starting at slot `start`, dropping its
 * last entry. The caller checks that `distance` beats that last entry.
 */
const insertNeighbour = (
    neighbours: Int32Array,
    distances: Float64Array,
    start: number,
    neighbour: number,
    distance: number,
): void => {
    let slot = start + NEIGHBOUR_COUNT - 1;
    while (slot > start && distances[slot - 1]! > distance) {
        neighbours[slot] = neighbours[slot - 1]!;
        distances[slot] = distances[slot - 1]!;
        slot--;
    }
    neighbours[slot] = neighbour;
    distances[slot] = distance;
};

/** Whether the list starting at slot `start` includes row `neighbour`. */
const listHolds = (
    neighbours: Int32Array,
    start: number,
    neighbour: number,
): boolean => {
    for (let slot = start; slot < start + NEIGHBOUR_COUNT; slot++) {
        if (neighbours[slot] === neighbour) {
            return true;
        }
    }
    return false;
};

/** The "usual" distance of the nearest-first list starting at slot `start`. */
const usualDistance = (distances: Float64Array, start: number): number => {
    let sum = 0;
    let count = 0;
    for (let slot = start + 1; slot < start + NEIGHBOUR_COUNT; slot++) {
        if (distances[slot] === Number.POSITIVE_INFINITY) {
            break;
        }
        sum += distances[slot]!;
        count++;
    }
    return count === 0 ?
        LONE_USUAL_DISTANCE :
        Math.max(USUAL_DISTANCE_FLOOR, sum / count);
};

/** A pair's distance in % of the two files' usual distance. */
const pairScore = (
    distance: number,
    usual: number,
    otherUsual: number,
): number =>
    Math.max(0, Math.round((100 * distance) / Math.sqrt(usual * otherUsual)));
