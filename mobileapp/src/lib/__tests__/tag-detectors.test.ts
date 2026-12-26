import { describe, expect, it } from "vitest";
import { createRng } from "@/lib/shuffle-files";
import {
    buildWhitening,
    detectTags,
    scoreForKit,
    trainTagDetector,
    type PackedVectors,
    type TagDetector,
    type Whitening,
} from "@/lib/tag-detectors";

const DIM = 8;

const unit = (values: number[]): number[] => {
    const norm = Math.hypot(...values);
    return values.map((value) => value / norm);
};

/** Unit vector near the sum of `axes`, with seeded noise. */
const near = (axes: number[], rng: () => number): number[] =>
    unit(
        Array.from(
            { length: DIM },
            (_, d) => (axes.includes(d) ? 1 : 0) + (rng() - 0.5) * 0.3,
        ),
    );

const pack = (rows: number[][]): PackedVectors => ({
    dim: DIM,
    vectors: Float32Array.from(rows.flat()),
});

/** Photos in groups of `[count, axes]`, and labels for the tags on axes. */
const photosOf = (
    groups: [number, number[]][],
    seed = 1,
): { photos: PackedVectors; labelsFor: (axis: number) => Uint8Array } => {
    const rng = createRng(seed);
    const rows: number[][] = [];
    const axesByRow: number[][] = [];
    for (const [count, axes] of groups) {
        for (let i = 0; i < count; i += 1) {
            rows.push(near(axes, rng));
            axesByRow.push(axes);
        }
    }
    return {
        photos: pack(rows),
        labelsFor: (axis) =>
            Uint8Array.from(axesByRow, (axes) => (axes.includes(axis) ? 1 : 0)),
    };
};

const logOddsOf = (
    photos: PackedVectors,
    detector: TagDetector,
): number[] => Array.from(detectTags(photos, [detector]));

const orderOf = (scores: ArrayLike<number>): number[] =>
    Array.from(scores, (_, row) => row).sort((a, b) => scores[b]! - scores[a]!);

const meanChance = (logOdds: number[]): number =>
    logOdds.reduce((sum, value) => sum + 1 / (1 + Math.exp(-value)), 0) /
    logOdds.length;

describe("buildWhitening", () => {
    it("factorises the covariance with trace / dim added to the diagonal", () => {
        const { photos } = photosOf([
            [20, [0]],
            [20, [1, 2]],
        ]);
        const { mean, lower } = buildWhitening(photos);
        const rows = photos.vectors.length / DIM;
        const at = (row: number, d: number): number =>
            photos.vectors[row * DIM + d]!;

        const expectedMean = Array.from({ length: DIM }, (_, d) => {
            let sum = 0;
            for (let row = 0; row < rows; row += 1) {
                sum += at(row, d);
            }
            return sum / rows;
        });
        const covariance = (i: number, j: number): number => {
            let sum = 0;
            for (let row = 0; row < rows; row += 1) {
                sum +=
                    (at(row, i) - expectedMean[i]!) *
                    (at(row, j) - expectedMean[j]!);
            }
            return sum / rows;
        };
        let trace = 0;
        for (let i = 0; i < DIM; i += 1) {
            expect(mean[i]).toBeCloseTo(expectedMean[i]!, 6);
            trace += covariance(i, i);
        }
        for (let i = 0; i < DIM; i += 1) {
            for (let j = 0; j < DIM; j += 1) {
                let product = 0;
                for (let k = 0; k < DIM; k += 1) {
                    product += lower[i * DIM + k]! * lower[j * DIM + k]!;
                }
                expect(product).toBeCloseTo(
                    covariance(i, j) + (i === j ? trace / DIM : 0),
                    6,
                );
            }
        }
    });
});

describe("buildWhitening for many photos", () => {
    it("adds less to the diagonal the more photos there are", () => {
        const small = photosOf([
            [1500, [0]],
            [1500, [1, 2]],
        ]).photos;
        const large = {
            dim: DIM,
            vectors: Float32Array.from([...small.vectors, ...small.vectors]),
        };
        /** Sum of the diagonal of `L Lᵀ`: the trace, plus once the ridge. */
        const traceOf = ({ lower }: Whitening): number =>
            lower.reduce((sum, value) => sum + value ** 2, 0);
        const trace = traceOf(buildWhitening(small)) / 2;
        expect(traceOf(buildWhitening(large))).toBeCloseTo(1.5 * trace, 6);
    });
});

describe("trainTagDetector", () => {
    const { photos, labelsFor } = photosOf([
        [30, [0]],
        [90, [1]],
    ]);
    const whitening = buildWhitening(photos);
    const labels = labelsFor(0);

    it("gives every tagged photo higher log-odds than any untagged one", () => {
        const logOdds = logOddsOf(
            photos,
            trainTagDetector(photos, whitening, labels),
        );
        const tagged = logOdds.filter((_, row) => labels[row]);
        const untagged = logOdds.filter((_, row) => !labels[row]);
        expect(Math.min(...tagged)).toBeGreaterThan(Math.max(...untagged));
    });

    it("gives identical output for the same input", () => {
        const first = trainTagDetector(photos, whitening, labels);
        const second = trainTagDetector(photos, whitening, labels);
        expect(second).toEqual(first);
    });

    it("sets chances to average the tagged share", () => {
        const detector = trainTagDetector(photos, whitening, labels);
        expect(detector.prevalence).toBe(0.25);
        expect(meanChance(logOddsOf(photos, detector))).toBeCloseTo(0.25, 3);
    });

    it("does so for a rare tag too", () => {
        const rare = photosOf([
            [3, [0]],
            [297, [1]],
        ]);
        const detector = trainTagDetector(
            rare.photos,
            buildWhitening(rare.photos),
            rare.labelsFor(0),
        );
        expect(detector.prevalence).toBe(0.01);
        expect(
            Math.abs(meanChance(logOddsOf(rare.photos, detector)) - 0.01),
        ).toBeLessThan(0.001);
    });
});

describe("trainTagDetector with a name vector", () => {
    const { photos, labelsFor } = photosOf([
        [20, [0]],
        [40, [1]],
        [40, [2]],
    ]);
    const whitening = buildWhitening(photos);
    const axisVector = (axis: number): Float32Array =>
        Float32Array.from({ length: DIM }, (_, d) => (d === axis ? 1 : 0));

    it("ranks by cosine to the name for a tag on no photo", () => {
        const name = axisVector(2);
        const detector = trainTagDetector(
            photos,
            whitening,
            new Uint8Array(100),
            name,
        );
        const cosines = Array.from(
            { length: 100 },
            (_, row) => photos.vectors[row * DIM + 2]!,
        );
        expect(orderOf(logOddsOf(photos, detector))).toEqual(orderOf(cosines));
    });

    it("ignores a name that ranks the tag's photos low", () => {
        const labels = labelsFor(0);
        expect(
            trainTagDetector(photos, whitening, labels, axisVector(1)),
        ).toEqual(trainTagDetector(photos, whitening, labels));
    });

    it("adds a name that ranks the tag's photos high", () => {
        const labels = labelsFor(0);
        const plain = trainTagDetector(photos, whitening, labels);
        const named = trainTagDetector(
            photos,
            whitening,
            labels,
            axisVector(0),
        );
        expect(named.weights[0]!).toBeGreaterThan(plain.weights[0]! + 1);
        expect(named.weights[1]).toBeCloseTo(plain.weights[1]!, 5);
    });
});

describe("detectTags", () => {
    it("returns weights · vector + offset, row-major photos × detectors", () => {
        const logOdds = detectTags(
            { dim: 2, vectors: Float32Array.from([1, 0, 0, 1, 1, 1]) },
            [
                {
                    weights: Float32Array.from([2, 3]),
                    offset: 1,
                    prevalence: 0.5,
                },
                {
                    weights: Float32Array.from([-1, 4]),
                    offset: 0,
                    prevalence: 0.5,
                },
            ],
        );
        expect(Array.from(logOdds)).toEqual([3, -1, 4, 4, 6, 3]);
    });

    it("weighs in what is known from outside the pictures", () => {
        const logOdds = detectTags(
            {
                dim: 1,
                vectors: Float32Array.from([1, 2]),
                outsideEvidence: {
                    logOdds: Float32Array.from([0, 5, -3, 0]),
                    detectorWeights: Float32Array.from([1, 0.5, 0.5, 1]),
                },
            },
            [
                {
                    weights: Float32Array.from([1]),
                    offset: 0,
                    prevalence: 0.5,
                },
                {
                    weights: Float32Array.from([2]),
                    offset: 1,
                    prevalence: 0.5,
                },
            ],
        );
        expect(Array.from(logOdds)).toEqual([1, 6.5, -2, 5]);
    });
});

describe("scoreForKit", () => {
    const candidates = photosOf(
        [
            [1, [0, 1]],
            [1, [0]],
            [1, [1]],
            [1, [3]],
        ],
        99,
    ).photos;

    const trained = (
        groups: [number, number[]][],
    ): {
        photos: PackedVectors;
        labels: Uint8Array[];
        detectors: TagDetector[];
    } => {
        const { photos, labelsFor } = photosOf(groups);
        const whitening = buildWhitening(photos);
        const labels = [labelsFor(0), labelsFor(1)];
        return {
            photos,
            labels,
            detectors: labels.map((tagLabels) =>
                trainTagDetector(photos, whitening, tagLabels)),
        };
    };

    /** The smooth minimum of the two tags' log-odds, without a margin. */
    const smoothMinimum = (
        photos: PackedVectors,
        detectors: TagDetector[],
    ): number[] => {
        const logOdds = detectTags(photos, detectors);
        return Array.from({ length: logOdds.length / 2 }, (_, row) =>
            -Math.log(
                Math.exp(-logOdds[row * 2]!) +
                Math.exp(-logOdds[row * 2 + 1]!),
            ));
    };

    it("ranks all tags above one above none", () => {
        const { photos, labels, detectors } = trained([
            [20, [0, 1]],
            [20, [0]],
            [20, [1]],
            [20, [3]],
        ]);
        const [all, onlyFirst, onlySecond, none] = scoreForKit(
            photos,
            labels,
            detectors,
            candidates,
        );
        expect(all!).toBeGreaterThan(Math.max(onlyFirst!, onlySecond!));
        expect(Math.min(onlyFirst!, onlySecond!)).toBeGreaterThan(none!);
    });

    it("ranks a photo that looks like the partial ones lower", () => {
        // Photos with only one of the tags have axis 5 in common.
        const { photos, labels, detectors } = trained([
            [20, [0, 1]],
            [20, [0, 5]],
            [20, [1, 5]],
            [20, [3]],
        ]);
        const pair = pack([
            unit([1, 1, 0, 0.5, 0, 0, 0, 0]),
            unit([1, 1, 0, 0, 0, 0.7, 0, 0]),
        ]);
        // The two tags alone prefer the second photo.
        expect(orderOf(smoothMinimum(pair, detectors))).toEqual([1, 0]);
        expect(orderOf(scoreForKit(photos, labels, detectors, pair))).toEqual([
            0, 1,
        ]);
    });

    it("orders by the tag's log-odds for a single tag", () => {
        const { photos, labels, detectors } = trained([
            [20, [0]],
            [20, [3]],
        ]);
        const scores = scoreForKit(
            photos,
            [labels[0]!],
            [detectors[0]!],
            candidates,
        );
        expect(Array.from(scores)).toEqual(
            logOddsOf(candidates, detectors[0]!).map((value) =>
                expect.closeTo(value, 5)),
        );
    });

    it("skips the margin below eight partial photos", () => {
        const { photos, labels, detectors } = trained([
            [20, [0, 1]],
            [4, [0]],
            [3, [1]],
            [20, [3]],
        ]);
        const scores = scoreForKit(photos, labels, detectors, candidates);
        expect(Array.from(scores)).toEqual(
            smoothMinimum(candidates, detectors).map((value) =>
                expect.closeTo(value, 5)),
        );
        expect(orderOf(scores)[0]).toBe(0);
        expect(orderOf(scores)[3]).toBe(3);
    });
});
