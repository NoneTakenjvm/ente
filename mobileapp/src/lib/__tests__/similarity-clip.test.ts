import { describe, expect, it } from "vitest";
import {
    CLIP_SCORE_SLIDER_MAX,
    CLIP_SCORE_SLIDER_MIN,
    clampClipScoreThreshold,
    collectClipPairs,
    embeddingCosineDistance,
    exemptPairKey,
    groupClipPairs,
    type ClipPairs,
} from "@/lib/similarity-clip";

/** Unit vector in 2D at cosine distance `distance` from [1, 0]. */
const atDistance = (distance: number): number[] => {
    const dot = 1 - distance;
    return [dot, Math.sqrt(1 - dot * dot)];
};

const toPairs = (rows: Array<[number, number, number]>): ClipPairs => ({
    leftIds: Float64Array.from(rows.map(([left]) => left)),
    rightIds: Float64Array.from(rows.map(([, right]) => right)),
    scores: Uint8Array.from(rows.map(([, , score]) => score)),
});

const everyFile = (): boolean => true;

const pairList = (pairs: ClipPairs): string[] =>
    [...pairs.scores]
        .map((score, i) => `${pairs.leftIds[i]}-${pairs.rightIds[i]}:${score}`)
        .sort();

/** Seeded uniform generator (mulberry32), so failures reproduce. */
const seededRandom = (seed: number): (() => number) => {
    let state = seed;
    return (): number => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

const DIMS = 16;

/** Random unit vectors with a dense cluster, a burst and near-copies. */
const randomLibrary = (): Float32Array => {
    const random = seededRandom(7);
    const gaussian = (): number =>
        Math.sqrt(-2 * Math.log(1 - random())) *
        Math.cos(2 * Math.PI * random());
    const normalized = (vector: number[]): number[] => {
        const norm = Math.hypot(...vector);
        return vector.map((value) => value / norm);
    };
    const randomUnit = (): number[] =>
        normalized(Array.from({ length: DIMS }, gaussian));
    const near = (center: number[], noise: number): number[] =>
        normalized(center.map((value) => value + noise * gaussian()));

    const vectors = Array.from({ length: 250 }, randomUnit);
    const clusterCenter = randomUnit();
    const burstCenter = randomUnit();
    const copies = vectors
        .slice(0, 30)
        .map((vector, i) => near(vector, 0.01 * (i % 10)));
    vectors.push(
        ...Array.from({ length: 40 }, () => near(clusterCenter, 0.125)),
        ...Array.from({ length: 12 }, () => near(burstCenter, 0.01)),
        ...copies,
    );
    // Shuffle so a leading run of searched rows holds some of each kind.
    for (let i = vectors.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [vectors[i], vectors[j]] = [vectors[j]!, vectors[i]!];
    }
    return Float32Array.from(vectors.flat());
};

const rowIds = (packed: Float32Array): number[] =>
    Array.from({ length: packed.length / DIMS }, (_, row) => row);

/** Every pair scored straight from the definition, with no shortcuts. */
const bruteForcePairs = (packed: Float32Array, queryCount: number): string[] => {
    const rows = rowIds(packed).map((row) =>
        packed.subarray(row * DIMS, (row + 1) * DIMS));
    const distances = rows.map((left) =>
        rows.map((right) => embeddingCosineDistance(left, right)));
    const usual = distances.map((row, self) => {
        const ranks = row
            .filter((_, other) => other !== self)
            .sort((a, b) => a - b)
            .slice(1, 21);
        const sum = ranks.reduce((total, distance) => total + distance, 0);
        return ranks.length ? Math.max(0.1, sum / ranks.length) : 0.5;
    });
    const found: string[] = [];
    for (let i = 0; i < queryCount; i++) {
        for (let j = i + 1; j < rows.length; j++) {
            const ratio = distances[i]![j]! / Math.sqrt(usual[i]! * usual[j]!);
            const score = Math.max(0, Math.round(100 * ratio));
            if (score <= CLIP_SCORE_SLIDER_MAX) {
                found.push(`${i}-${j}:${score}`);
            }
        }
    }
    return found.sort();
};

describe("embeddingCosineDistance", () => {
    it("is 0 for identical vectors and 1 for orthogonal ones", () => {
        expect(embeddingCosineDistance([1, 0], [1, 0])).toBeCloseTo(0);
        expect(embeddingCosineDistance([1, 0], [0, 1])).toBeCloseTo(1);
    });

    it("is Infinity for mismatched lengths", () => {
        expect(embeddingCosineDistance([1, 0], [1])).toBe(
            Number.POSITIVE_INFINITY,
        );
    });
});

describe("clampClipScoreThreshold", () => {
    it("clamps into the Similar slider range", () => {
        expect(clampClipScoreThreshold(0)).toBe(CLIP_SCORE_SLIDER_MIN);
        expect(clampClipScoreThreshold(99)).toBe(CLIP_SCORE_SLIDER_MAX);
    });
});

describe("collectClipPairs", () => {
    it("keeps pairs within maxScore and drops the rest", () => {
        const vectors = [[1, 0], atDistance(0.05), [0, 1]];
        const packed = Float32Array.from(vectors.flat());
        const pairs = collectClipPairs([10, 20, 30], packed, 2, 25);
        expect(pairList(pairs)).toEqual(["10-20:6"]);
        expect(collectClipPairs([10, 20, 30], packed, 2, 5).scores).toHaveLength(0);
    });

    it("searches only the first queryCount rows against every later row", () => {
        // Rows 0 and 3 are identical; rows 1 and 2 are identical to each other.
        const packed = Float32Array.from([1, 0, 0, 1, 0, 1, 1, 0]);
        const pairs = collectClipPairs([10, 20, 30, 40], packed, 2, 25, undefined, 1);
        expect([...pairs.leftIds]).toEqual([10]);
        expect([...pairs.rightIds]).toEqual([40]);
        const both = collectClipPairs([10, 20, 30, 40], packed, 2, 25, undefined, 2);
        expect([...both.leftIds]).toEqual([10, 20]);
        expect([...both.rightIds]).toEqual([40, 30]);
    });

    it("matches a brute-force scan of the whole library", () => {
        const packed = randomLibrary();
        const expected = bruteForcePairs(packed, rowIds(packed).length);
        expect(expected.length).toBeGreaterThan(50);
        const pairs = collectClipPairs(rowIds(packed), packed, DIMS);
        expect(pairList(pairs)).toEqual(expected);
    });

    it("matches a brute-force scan when only some rows are searched", () => {
        const packed = randomLibrary();
        for (const queryCount of [1, 40, 150]) {
            const pairs = collectClipPairs(
                rowIds(packed),
                packed,
                DIMS,
                CLIP_SCORE_SLIDER_MAX,
                undefined,
                queryCount,
            );
            expect(pairList(pairs)).toEqual(bruteForcePairs(packed, queryCount));
        }
    });

    it("flags a distance in a sparse area but not in a crowded one", () => {
        const dims = 32;
        /** Unit vector at distance 0.05 from axis `from`, leaning to `toward`. */
        const lean = (from: number, toward: number): number[] => {
            const vector = new Array<number>(dims).fill(0);
            vector[from] = Math.sqrt(0.95);
            vector[toward] = Math.sqrt(0.05);
            return vector;
        };
        // 25 photos all 0.05 apart, and one lone pair also 0.05 apart.
        const crowd = Array.from({ length: 25 }, (_, i) => lean(0, i + 1));
        const vectors = [...crowd, lean(30, 29), lean(30, 31)];
        const pairs = collectClipPairs(
            vectors.map((_, i) => i),
            Float32Array.from(vectors.flat()),
            dims,
            25,
        );
        expect(pairList(pairs)).toEqual(["25-26:5"]);
    });

    it("handles libraries too small to have 21 neighbours", () => {
        const copies = Float32Array.from([1, 0, 1, 0]);
        expect(pairList(collectClipPairs([1, 2], copies, 2))).toEqual(["1-2:0"]);
        const apart = Float32Array.from([1, 0, ...atDistance(0.05)]);
        expect(pairList(collectClipPairs([1, 2], apart, 2))).toEqual(["1-2:10"]);
        const three = Float32Array.from([1, 0, 1, 0, 0, 1]);
        expect(pairList(collectClipPairs([1, 2, 3], three, 2))).toEqual(["1-2:0"]);
    });

    it("pairs up a burst of more than 21 identical vectors", () => {
        const ids = Array.from({ length: 25 }, (_, i) => i);
        const packed = Float32Array.from(ids.flatMap(() => [1, 0]));
        const pairs = collectClipPairs(ids, packed, 2);
        expect(pairs.scores.every((score) => score === 0)).toBe(true);
        expect(
            groupClipPairs(pairs, CLIP_SCORE_SLIDER_MIN, everyFile).length,
        ).toBeGreaterThanOrEqual(11);
    });

    it("reports each finished row", () => {
        const packed = Float32Array.from([1, 0, 1, 0, 1, 0]);
        const rows: number[] = [];
        collectClipPairs([1, 2, 3], packed, 2, 25, (completed) => rows.push(completed));
        expect(rows).toEqual([1, 2, 3]);
    });
});

describe("groupClipPairs", () => {
    it("skips exempt pairs so their files pair with the next closest", () => {
        const pairs = toPairs([
            [1, 2, 3],
            [1, 3, 4],
        ]);
        expect(
            groupClipPairs(pairs, 12, everyFile, new Set([exemptPairKey(2, 1)])),
        ).toEqual([[1, 3]]);
    });

    it("does not chain files that are not all within the threshold", () => {
        const pairs = toPairs([
            [1, 2, 5],
            [2, 3, 10],
            [3, 4, 5],
        ]);
        expect(groupClipPairs(pairs, 12, everyFile)).toEqual([
            [1, 2],
            [3, 4],
        ]);
    });

    it("gives each file at most one partner, closest first", () => {
        const pairs = toPairs([
            [1, 2, 3],
            [1, 3, 4],
            [2, 3, 5],
            [3, 4, 6],
            [1, 5, 2],
        ]);
        expect(groupClipPairs(pairs, 12, everyFile)).toEqual([
            [1, 5],
            [2, 3],
        ]);
    });

    it("ignores pairs above the threshold", () => {
        const pairs = toPairs([[1, 2, 13]]);
        expect(groupClipPairs(pairs, 12, everyFile)).toEqual([]);
    });

    it("drops files that are no longer live", () => {
        const pairs = toPairs([
            [1, 2, 3],
            [1, 3, 4],
            [2, 3, 4],
        ]);
        expect(groupClipPairs(pairs, 12, (fileId) => fileId !== 2)).toEqual([
            [1, 3],
        ]);
    });

    it("lists groups tightest pair first", () => {
        const pairs = toPairs([
            [1, 2, 9],
            [3, 4, 2],
        ]);
        expect(groupClipPairs(pairs, 12, everyFile)).toEqual([
            [3, 4],
            [1, 2],
        ]);
    });
});
