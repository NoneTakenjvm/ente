/**
 * How well the app's tag detectors work, measured on public photo sets whose
 * labels stand in for the user's tags. Runs the app's own code. Research only;
 * not app code.
 *
 * Usage (from `mobileapp/`):
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/model-eval/score-detectors.ts [model] [datasets…]
 * Default model: `mobileclip2-s2`, the one in the app. Vectors come from
 * `embed.ts`; a dataset without vectors for the model is skipped. Datasets can
 * run side by side, one process each.
 *
 * Tags are the most common labels of a dataset's first 10,000 photos. Two seeds
 * each split these 60/40 into the user's library and test photos. Kits are the
 * library's 24 most common tag sets with at least 10 photos. Tag names are not
 * used, so tags on fewer than 64 photos do a little better in the app. Per
 * dataset it prints:
 * - tag AP: how well one detector ranks the test photos;
 * - kit 1st / top 3: test photos that have exactly a kit's tags, and how often
 *   that kit is the first, or among the first three, suggested (Tag Helper);
 * - kit order: average precision, and the share that is right among the first
 *   12, when the test photos are sorted for a kit of two or more tags;
 * - count: how far expected tag counts are off, over all tags;
 * - missing: 15% of the library's tags are removed; suggestions of 70% or more,
 *   and the share that are right;
 * - wrong: every tag is put on 5% wrong photos; average precision of finding
 *   them when the tag's photos are sorted worst first.
 */
import { kitChoiceLogOdds, kitMatchChances } from "@/lib/kit-choice";
import { createRng, shuffleInPlace } from "@/lib/shuffle-files";
import {
    buildWhitening,
    chanceOf,
    detectTags,
    logOddsOf,
    scoreForKit,
    trainTagDetector,
    type PackedVectors,
    type TagDetector,
} from "@/lib/tag-detectors";
import { readManifest } from "./manifest";
import { hasVectors, loadVectors } from "./vectors";

interface TagSet {
    vectors: PackedVectors;
    /** One byte per photo for each tag. */
    labelsByTag: Uint8Array[];
}

const DATASETS = [
    { name: "mirflickr25k", tagCount: 24 },
    { name: "coco-val2017", tagCount: 24 },
    { name: "coco-val2017", tagCount: 60 },
];
const MAX_PHOTOS = 10_000;
const SEEDS = [42, 99];
const LIBRARY_SHARE = 0.6;
const MAX_KITS = 24;
const MIN_KIT_PHOTOS = 10;
const MISSING_SHARE = 0.15;
const WRONG_SHARE = 0.05;
const SUGGESTION_LOG_ODDS = logOddsOf(0.7);

const main = (): void => {
    const [model = "mobileclip2-s2", ...chosen] = process.argv.slice(2);
    for (const { name, tagCount } of DATASETS) {
        if (chosen.length > 0 && !chosen.includes(name)) {
            continue;
        }
        if (!hasVectors(model, name)) {
            console.log(`${model} / ${name}: no vectors, skipped`);
            continue;
        }
        const photos = loadTagSet(model, name, tagCount);
        const results = SEEDS.map((seed) => evaluate(photos, seed));
        console.log(`${model} / ${name}, ${tagCount} tags`);
        for (const metric of Object.keys(results[0]!)) {
            const values = results.map((result) => result[metric]!);
            console.log(`  ${metric.padEnd(24)}${mean(values).toFixed(1)}`);
        }
    }
};

const loadTagSet = (model: string, dataset: string, tagCount: number): TagSet => {
    const { dims, packed, rowById } = loadVectors(model, dataset);
    const images = readManifest(dataset)
        .images.filter((image) => rowById.has(image.id))
        .slice(0, MAX_PHOTOS);
    const labels = new Map<string, number>();
    for (const label of images.flatMap((image) => image.labels ?? [])) {
        labels.set(label, (labels.get(label) ?? 0) + 1);
    }
    const tags = [...labels]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, tagCount)
        .map(([label]) => label);
    const vectors = new Float32Array(images.length * dims);
    images.forEach((image, index) => {
        const row = rowById.get(image.id)!;
        vectors.set(packed.subarray(row * dims, (row + 1) * dims), index * dims);
    });
    return {
        vectors: { dim: dims, vectors },
        labelsByTag: tags.map((tag) =>
            Uint8Array.from(images, (image) =>
                (image.labels?.includes(tag) ? 1 : 0))),
    };
};

const evaluate = (photos: TagSet, seed: number): Record<string, number> => {
    const rng = createRng(seed);
    const rowCount = photos.labelsByTag[0]!.length;
    const rows = shuffleInPlace(
        Array.from({ length: rowCount }, (_, row) => row),
        rng,
    );
    const libraryRows = rows
        .slice(0, Math.round(rowCount * LIBRARY_SHARE))
        .filter((row) => photos.labelsByTag.some((labels) => labels[row]));
    const library = pickRows(photos, libraryRows);
    const test = pickRows(photos, rows.slice(Math.round(rowCount * LIBRARY_SHARE)));
    const detectors = learn(library);
    return {
        ...scoreTags(detectors, test),
        ...scoreKits(detectors, library, test),
        ...scoreMissingTags(library, rng),
        ...scoreWrongTags(library, rng),
    };
};

const learn = ({ vectors, labelsByTag }: TagSet): TagDetector[] => {
    const whitening = buildWhitening(vectors);
    return labelsByTag.map((labels) =>
        trainTagDetector(vectors, whitening, labels));
};

const scoreTags = (
    detectors: TagDetector[],
    test: TagSet,
): Record<string, number> => {
    let countError = 0;
    let countTotal = 0;
    const precisions = columnsOf(detectTags(test.vectors, detectors), detectors)
        .map((logOdds, tag) => {
            const labels = test.labelsByTag[tag]!;
            const expected = sum(logOdds.map(chanceOf));
            countError += Math.abs(expected - sum(labels));
            countTotal += sum(labels);
            return averagePrecision(logOdds, labels);
        });
    return {
        "tag AP": 100 * mean(precisions),
        "count, % off": (100 * countError) / countTotal,
    };
};

const scoreKits = (
    detectors: TagDetector[],
    library: TagSet,
    test: TagSet,
): Record<string, number> => {
    const librarySets = tagSetsOf(library);
    const counts = new Map<string, number>();
    for (const tagSet of librarySets) {
        counts.set(tagSet, (counts.get(tagSet) ?? 0) + 1);
    }
    const kits = [...counts]
        .filter(([, count]) => count >= MIN_KIT_PHOTOS)
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_KITS)
        .map(([id]) => ({ id, tags: id.split(",") }));

    const logOdds = detectTags(test.vectors, detectors);
    const testSets = tagSetsOf(test);
    const ranks: number[] = [];
    testSets.forEach((tagSet, row) => {
        if (!kits.some((kit) => kit.id === tagSet)) {
            return;
        }
        const chances = kitMatchChances(
            kits,
            new Map(detectors.map((detector, tag) => [
                String(tag),
                kitChoiceLogOdds(
                    logOdds[row * detectors.length + tag]!,
                    detector,
                ),
            ])),
        );
        const right = chances.get(tagSet)!;
        ranks.push([...chances.values()].filter((chance) => chance > right).length);
    });

    const orders = kits
        .filter((kit) => kit.tags.length > 1)
        .flatMap((kit) => {
            const tags = kit.tags.map(Number);
            const isComplete = Uint8Array.from(testSets, (_, row) =>
                (tags.every((tag) => test.labelsByTag[tag]![row]) ? 1 : 0));
            const complete = sum(isComplete);
            if (complete < 5) {
                return [];
            }
            const scores = scoreForKit(
                library.vectors,
                tags.map((tag) => library.labelsByTag[tag]!),
                tags.map((tag) => detectors[tag]!),
                test.vectors,
            );
            const first = rankRows(scores).slice(0, Math.min(12, complete));
            return [{
                precision: averagePrecision(scores, isComplete),
                first12: mean(first.map((row) => isComplete[row]!)),
            }];
        });
    return {
        "kit 1st, %": 100 * mean(ranks.map((rank) => (rank < 1 ? 1 : 0))),
        "kit top 3, %": 100 * mean(ranks.map((rank) => (rank < 3 ? 1 : 0))),
        "kit order AP": 100 * mean(orders.map((order) => order.precision)),
        "kit order first 12, %": 100 * mean(orders.map((order) => order.first12)),
    };
};

const scoreMissingTags = (
    library: TagSet,
    rng: () => number,
): Record<string, number> => {
    const incomplete = library.labelsByTag.map((labels) =>
        labels.map((label) => (rng() < MISSING_SHARE ? 0 : label)));
    const detectors = learn({ ...library, labelsByTag: incomplete });
    let suggested = 0;
    let right = 0;
    columnsOf(detectTags(library.vectors, detectors), detectors)
        .forEach((logOdds, tag) => {
            logOdds.forEach((value, row) => {
                if (value >= SUGGESTION_LOG_ODDS && !incomplete[tag]![row]) {
                    suggested += 1;
                    right += library.labelsByTag[tag]![row]!;
                }
            });
        });
    return {
        "missing, suggested": suggested,
        "missing, % right": (100 * right) / suggested,
    };
};

const scoreWrongTags = (
    library: TagSet,
    rng: () => number,
): Record<string, number> => {
    const mistaken = library.labelsByTag.map((labels) => {
        const untagged = shuffleInPlace(
            [...labels.keys()].filter((row) => !labels[row]),
            rng,
        );
        const result = Uint8Array.from(labels);
        for (const row of untagged.slice(0, Math.floor(WRONG_SHARE * sum(labels)))) {
            result[row] = 1;
        }
        return result;
    });
    const detectors = learn({ ...library, labelsByTag: mistaken });
    const precisions = columnsOf(detectTags(library.vectors, detectors), detectors)
        .map((logOdds, tag) => {
            const taggedRows = [...logOdds.keys()].filter((row) => mistaken[tag]![row]);
            return averagePrecision(
                taggedRows.map((row) => -logOdds[row]!),
                taggedRows.map((row) => 1 - library.labelsByTag[tag]![row]!),
            );
        });
    return { "wrong, AP": 100 * mean(precisions) };
};

const pickRows = (
    { vectors: { dim, vectors }, labelsByTag }: TagSet,
    rows: number[],
): TagSet => {
    const picked = new Float32Array(rows.length * dim);
    rows.forEach((row, index) => {
        picked.set(vectors.subarray(row * dim, (row + 1) * dim), index * dim);
    });
    return {
        vectors: { dim, vectors: picked },
        labelsByTag: labelsByTag.map((labels) =>
            Uint8Array.from(rows, (row) => labels[row]!)),
    };
};

/** Each photo's tags as a comma-separated list of tag indexes; "" without any. */
const tagSetsOf = ({ labelsByTag }: TagSet): string[] =>
    Array.from(labelsByTag[0]!, (_, row) =>
        [...labelsByTag.keys()].filter((tag) => labelsByTag[tag]![row]).join(","));

/** Split row-major `photos × detectors` values into one array per detector. */
const columnsOf = (values: Float32Array, detectors: TagDetector[]): Float32Array[] =>
    detectors.map((_, column) =>
        values.filter((__, index) => index % detectors.length === column));

const averagePrecision = (
    scores: ArrayLike<number>,
    isRight: ArrayLike<number>,
): number => {
    let hits = 0;
    let total = 0;
    rankRows(scores).forEach((row, position) => {
        if (isRight[row]) {
            hits += 1;
            total += hits / (position + 1);
        }
    });
    return hits ? total / hits : 0;
};

const rankRows = (scores: ArrayLike<number>): number[] =>
    Array.from({ length: scores.length }, (_, row) => row).sort(
        (a, b) => scores[b]! - scores[a]! || a - b,
    );

const sum = (values: ArrayLike<number>): number =>
    Array.from(values).reduce((total, value) => total + value, 0);

const mean = (values: number[]): number => sum(values) / values.length;

main();
