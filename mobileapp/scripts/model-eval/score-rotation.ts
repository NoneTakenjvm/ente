/**
 * Can a linear probe on the stored image vectors tell a sideways or upside-down
 * photo from an upright one? Research only; not app code.
 *
 * Usage (from `mobileapp/`):
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/model-eval/score-rotation.ts [model] [dataset] [--limit N] [--device cpu|dml]
 * Defaults: `mobileclip2-s2` (the app's model) on `coco-val2017-sample`.
 *
 * Each image's Ente-style thumbnail is rotated 0°, 90° clockwise, 180° and 90°
 * anticlockwise (re-encoded as JPEG quality 0.7) and embedded, giving four
 * labelled vectors per image. This assumes the dataset's own images are
 * upright; the few that are not add label noise.
 *
 * A 4-way softmax probe (per-dimension standardised inputs, L2-regularised,
 * Adam) is scored with 5-fold cross-validation split by image, so no image's
 * rotations sit in both train and test.
 *
 * Metrics:
 * - 4-way accuracy and confusion matrix (rows = truth, columns = predicted).
 * - "needs rotating" score = 1 − P(upright). ROC AUC of rotated vs upright.
 * - At thresholds where 2% / 1% / 0.5% / 0.1% of upright photos are flagged:
 *   recall of rotated photos, how often a flagged rotated photo also gets the
 *   right angle, and the precision a library would see if 1% or 3% of its
 *   photos were really rotated.
 *
 * Caches the four vectors per image in
 * `<root>/vectors/<model>/<dataset>.rot4.{f32,ids.json}` and writes the probe
 * trained on every image to `<root>/results/rotation-probe-<model>.json`
 * (standardisation folded into the weights: logits = W·v + b on the raw
 * L2-normalised vector), plus `<root>/results/rotation-<YYYYMMDD-HHmm>.md`.
 */
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRng, shuffleInPlace } from "@/lib/shuffle-files";
import {
    loadEmbedder,
    makeThumbnail,
    modelNames,
    type Transformers,
} from "./embed";
import { modelEvalDataRoot, readManifest } from "./manifest";

type Probe = { weights: Float32Array; bias: Float32Array };

type Standardised = { features: Float32Array; mean: Float32Array; scale: Float32Array };

/** Clockwise degrees; the class index is the position in this list. */
const rotations = [0, 90, 180, 270] as const;
const classCount = rotations.length;
const folds = 5;
const epochs = 300;
const learningRate = 0.01;
const l2Penalty = 1e-3;
const embedBatchSize = 8;
const uprightFlagRates = [0.02, 0.01, 0.005, 0.001];
const libraryPrevalences = [0.01, 0.03];

const main = async (): Promise<void> => {
    const args = process.argv.slice(2);
    const option = (name: string): string | undefined => {
        const index = args.indexOf(name);
        return index >= 0 ? args[index + 1] : undefined;
    };
    const positional = args.filter(
        (arg, index) => !arg.startsWith("--") && !args[index - 1]?.startsWith("--"),
    );
    const model = modelNames.find((name) => name === (positional[0] ?? "mobileclip2-s2"));
    const dataset = positional[1] ?? "coco-val2017-sample";
    const limit = Number(option("--limit") ?? Infinity);
    const device = option("--device") ?? "cpu";
    if (!model || !(limit > 0) || (device !== "cpu" && device !== "dml")) {
        throw new Error(
            `Usage: score-rotation.ts [${modelNames.join("|")}] [dataset] [--limit N] [--device cpu|dml]`,
        );
    }

    const { ids, packed, dims } = await rotatedVectors(model, dataset, limit, device);
    console.log(`${ids.length} images × ${classCount} rotations, ${dims} dims`);

    const rng = createRng(1);
    const imageOrder = shuffleInPlace(
        Array.from({ length: ids.length }, (_, image) => image),
        rng,
    );
    const foldOf = new Int32Array(ids.length);
    imageOrder.forEach((image, position) => {
        foldOf[image] = position % folds;
    });

    // Out-of-fold class probabilities for every row (image × rotation).
    const probabilities = new Float32Array(ids.length * classCount * classCount);
    for (let fold = 0; fold < folds; fold++) {
        const trainRows = rowsWhere(ids.length, (image) => foldOf[image] !== fold);
        const testRows = rowsWhere(ids.length, (image) => foldOf[image] === fold);
        const probe = trainProbe(packed, dims, trainRows);
        for (const row of testRows) {
            probabilities.set(predict(probe, packed, dims, row), row * classCount);
        }
        console.log(`fold ${fold + 1}/${folds} done`);
    }

    const report = [
        scoreReport(`${model} on ${dataset}, one vector per photo`, ids.length, probabilities),
        scoreReport(
            `${model} on ${dataset}, four rotated copies per photo`,
            ids.length,
            combineRotatedCopies(ids.length, probabilities),
        ),
    ].join("\n");
    console.log(report);

    const resultsDir = join(modelEvalDataRoot(), "results");
    mkdirSync(resultsDir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
    writeFileSync(join(resultsDir, `rotation-${stamp}.md`), report);

    const finalProbe = trainProbe(
        packed,
        dims,
        rowsWhere(ids.length, () => true),
    );
    writeFileSync(
        join(resultsDir, `rotation-probe-${model}.json`),
        JSON.stringify({
            model,
            dataset,
            images: ids.length,
            rotationsClockwise: rotations,
            dims,
            weights: Array.from(finalProbe.weights),
            bias: Array.from(finalProbe.bias),
        }),
    );
};

/**
 * Embed each image's thumbnail at the four rotations, or read the cache.
 * Row `image * 4 + k` is the image rotated `rotations[k]` degrees clockwise.
 */
const rotatedVectors = async (
    model: string,
    dataset: string,
    limit: number,
    device: "cpu" | "dml",
): Promise<{ ids: string[]; packed: Float32Array; dims: number }> => {
    const root = modelEvalDataRoot();
    const base = join(root, "vectors", model, `${dataset}.rot4`);
    const images = readManifest(dataset).images.slice(0, limit);
    if (existsSync(`${base}.f32`)) {
        const ids = JSON.parse(readFileSync(`${base}.ids.json`, "utf8")) as string[];
        if (ids.length === images.length) {
            const bytes = readFileSync(`${base}.f32`);
            const packed = new Float32Array(
                bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
            );
            return { ids, packed, dims: packed.length / (ids.length * classCount) };
        }
    }

    const lib: Transformers = await import("transformers-eval");
    const embedder = await loadEmbedder(model as (typeof modelNames)[number], lib, device);
    const thumbDir = join(root, dataset, "thumbs720");
    mkdirSync(thumbDir, { recursive: true });
    let packed = new Float32Array(0);
    let dims = 0;
    const start = performance.now();
    for (let first = 0; first < images.length; first += embedBatchSize) {
        const batch = images.slice(first, first + embedBatchSize);
        const jpegs: Uint8Array[] = [];
        for (const image of batch) {
            const thumbPath = join(thumbDir, `${image.id}.jpg`);
            if (!existsSync(thumbPath)) {
                writeFileSync(
                    thumbPath,
                    await makeThumbnail(readFileSync(join(root, dataset, image.file))),
                );
            }
            const thumbnail = readFileSync(thumbPath);
            for (const degrees of rotations) {
                jpegs.push(degrees === 0 ? thumbnail : await rotateJpeg(thumbnail, degrees));
            }
        }
        const vectors = await embedder.embed(jpegs);
        if (dims === 0) {
            dims = vectors[0]!.length;
            packed = new Float32Array(images.length * classCount * dims);
        }
        vectors.forEach((vector, offset) => {
            packed.set(vector, (first * classCount + offset) * dims);
        });
        const done = first + batch.length;
        if (Math.floor(first / 200) !== Math.floor(done / 200)) {
            console.log(
                `embedded ${done}/${images.length} images (${((performance.now() - start) / done).toFixed(0)} ms/image, 4 rotations)`,
            );
        }
    }
    mkdirSync(join(root, "vectors", model), { recursive: true });
    writeFileSync(`${base}.f32`, new Uint8Array(packed.buffer));
    const ids = images.map((image) => image.id);
    writeFileSync(`${base}.ids.json`, JSON.stringify(ids));
    return { ids, packed, dims };
};

/** Rotate a JPEG clockwise and re-encode it at the thumbnail's first quality. */
const rotateJpeg = async (jpeg: Uint8Array, degrees: number): Promise<Buffer> => {
    const image = await loadImage(Buffer.from(jpeg));
    const sideways = degrees % 180 !== 0;
    const canvas = createCanvas(
        sideways ? image.height : image.width,
        sideways ? image.width : image.height,
    );
    const context = canvas.getContext("2d");
    context.translate(canvas.width / 2, canvas.height / 2);
    context.rotate((degrees * Math.PI) / 180);
    context.drawImage(image, -image.width / 2, -image.height / 2);
    return canvas.toBuffer("image/jpeg", 70);
};

/** Rows (image × rotation) of the images that pass `keep`. */
const rowsWhere = (imageCount: number, keep: (image: number) => boolean): number[] => {
    const rows: number[] = [];
    for (let image = 0; image < imageCount; image++) {
        if (keep(image)) {
            for (let k = 0; k < classCount; k++) {
                rows.push(image * classCount + k);
            }
        }
    }
    return rows;
};

/**
 * Full-batch softmax regression with Adam on standardised inputs; the
 * returned probe applies to raw vectors (standardisation folded in).
 */
const trainProbe = (packed: Float32Array, dims: number, rows: number[]): Probe => {
    const { features, mean, scale } = standardise(packed, dims, rows);
    const stride = dims + 1; // weights then bias, per class
    const parameters = new Float32Array(classCount * stride);
    const firstMoment = new Float32Array(parameters.length);
    const secondMoment = new Float32Array(parameters.length);
    const gradient = new Float32Array(parameters.length);
    const logits = new Float32Array(classCount);

    for (let epoch = 1; epoch <= epochs; epoch++) {
        gradient.fill(0);
        rows.forEach((row, index) => {
            const offset = index * dims;
            for (let k = 0; k < classCount; k++) {
                let sum = parameters[k * stride + dims]!;
                for (let d = 0; d < dims; d++) {
                    sum += parameters[k * stride + d]! * features[offset + d]!;
                }
                logits[k] = sum;
            }
            softmaxInPlace(logits);
            const truth = row % classCount;
            for (let k = 0; k < classCount; k++) {
                const error = (logits[k]! - (k === truth ? 1 : 0)) / rows.length;
                for (let d = 0; d < dims; d++) {
                    gradient[k * stride + d]! += error * features[offset + d]!;
                }
                gradient[k * stride + dims]! += error;
            }
        });
        for (let i = 0; i < parameters.length; i++) {
            const isBias = i % stride === dims;
            const g = gradient[i]! + (isBias ? 0 : l2Penalty * parameters[i]!);
            firstMoment[i] = 0.9 * firstMoment[i]! + 0.1 * g;
            secondMoment[i] = 0.999 * secondMoment[i]! + 0.001 * g * g;
            const corrected = firstMoment[i]! / (1 - 0.9 ** epoch);
            const correctedSquare = secondMoment[i]! / (1 - 0.999 ** epoch);
            parameters[i]! -= (learningRate * corrected) / (Math.sqrt(correctedSquare) + 1e-8);
        }
    }

    const weights = new Float32Array(classCount * dims);
    const bias = new Float32Array(classCount);
    for (let k = 0; k < classCount; k++) {
        let shift = parameters[k * stride + dims]!;
        for (let d = 0; d < dims; d++) {
            const weight = parameters[k * stride + d]! / scale[d]!;
            weights[k * dims + d] = weight;
            shift -= weight * mean[d]!;
        }
        bias[k] = shift;
    }
    return { weights, bias };
};

/** Copy the chosen rows and scale each dimension to zero mean, unit variance. */
const standardise = (packed: Float32Array, dims: number, rows: number[]): Standardised => {
    const features = new Float32Array(rows.length * dims);
    const mean = new Float32Array(dims);
    const scale = new Float32Array(dims);
    rows.forEach((row, index) => {
        features.set(packed.subarray(row * dims, (row + 1) * dims), index * dims);
    });
    for (let i = 0; i < features.length; i++) {
        mean[i % dims]! += features[i]! / rows.length;
    }
    for (let i = 0; i < features.length; i++) {
        scale[i % dims]! += (features[i]! - mean[i % dims]!) ** 2 / rows.length;
    }
    for (let d = 0; d < dims; d++) {
        scale[d] = Math.sqrt(scale[d]!) || 1;
    }
    for (let i = 0; i < features.length; i++) {
        features[i] = (features[i]! - mean[i % dims]!) / scale[i % dims]!;
    }
    return { features, mean, scale };
};

/** Class probabilities for one raw vector row. */
const predict = (probe: Probe, packed: Float32Array, dims: number, row: number): Float32Array => {
    const logits = new Float32Array(classCount);
    for (let k = 0; k < classCount; k++) {
        let sum = probe.bias[k]!;
        for (let d = 0; d < dims; d++) {
            sum += probe.weights[k * dims + d]! * packed[row * dims + d]!;
        }
        logits[k] = sum;
    }
    return softmaxInPlace(logits);
};

const softmaxInPlace = (logits: Float32Array): Float32Array => {
    const max = Math.max(...logits);
    let total = 0;
    for (let k = 0; k < logits.length; k++) {
        logits[k] = Math.exp(logits[k]! - max);
        total += logits[k]!;
    }
    for (let k = 0; k < logits.length; k++) {
        logits[k]! /= total;
    }
    return logits;
};

/**
 * Test-time rotation: score each observed photo by also embedding it turned
 * 90°, 180° and 270°. If the photo's rotation is q, the copy turned t more is
 * at q + t, so log P(q) sums the probe's log-probability of q + t over the four
 * copies. The copies are the image's other rows, which share its fold.
 */
const combineRotatedCopies = (imageCount: number, probabilities: Float32Array): Float32Array => {
    const combined = new Float32Array(probabilities.length);
    for (let image = 0; image < imageCount; image++) {
        for (let observed = 0; observed < classCount; observed++) {
            const row = image * classCount + observed;
            const logits = new Float32Array(classCount);
            for (let q = 0; q < classCount; q++) {
                for (let t = 0; t < classCount; t++) {
                    const copy = image * classCount + ((observed + t) % classCount);
                    logits[q]! += Math.log(
                        Math.max(1e-12, probabilities[copy * classCount + ((q + t) % classCount)]!),
                    );
                }
            }
            combined.set(softmaxInPlace(logits), row * classCount);
        }
    }
    return combined;
};

/** Markdown report of the out-of-fold predictions. */
const scoreReport = (
    title: string,
    imageCount: number,
    probabilities: Float32Array,
): string => {
    const rowCount = imageCount * classCount;
    const predicted = (row: number): number => {
        const slice = probabilities.subarray(row * classCount, (row + 1) * classCount);
        return slice.indexOf(Math.max(...slice));
    };
    const needsRotating = (row: number): number => 1 - probabilities[row * classCount]!;

    const confusion = Array.from({ length: classCount }, () => new Array<number>(classCount).fill(0));
    let correct = 0;
    for (let row = 0; row < rowCount; row++) {
        const guess = predicted(row);
        confusion[row % classCount]![guess]!++;
        correct += guess === row % classCount ? 1 : 0;
    }

    const uprightScores: number[] = [];
    const rotatedRows: number[] = [];
    for (let row = 0; row < rowCount; row++) {
        if (row % classCount === 0) {
            uprightScores.push(needsRotating(row));
        } else {
            rotatedRows.push(row);
        }
    }
    uprightScores.sort((a, b) => b - a);
    const auc = rocAuc(uprightScores, rotatedRows.map(needsRotating));

    const lines = [
        `# Rotation probe: ${title}`,
        "",
        `${imageCount} images × 4 rotations, ${folds}-fold cross-validation split by image.`,
        "",
        `4-way accuracy: **${percent(correct / rowCount)}**. Rotated-vs-upright ROC AUC: **${auc.toFixed(4)}**.`,
        "",
        "Confusion (rows = truth, columns = predicted; clockwise degrees):",
        "",
        `| truth \\ predicted | ${rotations.join(" | ")} |`,
        `|---|${rotations.map(() => "---").join("|")}|`,
        ...confusion.map(
            (counts, truth) =>
                `| ${rotations[truth]} | ${counts.map((count) => percent(count / imageCount)).join(" | ")} |`,
        ),
        "",
        `"Needs rotating" = 1 − P(upright). Precision columns assume that share of a library is really rotated.`,
        "",
        `| upright flagged | threshold | rotated recall | right angle when flagged | ${libraryPrevalences.map((p) => `precision @ ${percent(p)}`).join(" | ")} |`,
        `|---|---|---|---|${libraryPrevalences.map(() => "---").join("|")}|`,
    ];
    for (const flagRate of uprightFlagRates) {
        const threshold = uprightScores[Math.max(0, Math.ceil(flagRate * uprightScores.length) - 1)]!;
        const flagged = rotatedRows.filter((row) => needsRotating(row) > threshold);
        const recall = flagged.length / rotatedRows.length;
        const rightAngle =
            flagged.filter((row) => predicted(row) === row % classCount).length /
            Math.max(1, flagged.length);
        const falseRate =
            uprightScores.filter((score) => score > threshold).length / uprightScores.length;
        const precisions = libraryPrevalences.map((prevalence) => {
            const truePositives = recall * prevalence;
            return percent(truePositives / Math.max(1e-12, truePositives + falseRate * (1 - prevalence)));
        });
        lines.push(
            `| ${percent(falseRate)} | ${threshold.toFixed(3)} | ${percent(recall)} | ${percent(rightAngle)} | ${precisions.join(" | ")} |`,
        );
    }
    return `${lines.join("\n")}\n`;
};

/** Chance a random rotated row scores above a random upright row (ties count half). */
const rocAuc = (uprightScores: number[], rotatedScores: number[]): number => {
    const upright = [...uprightScores].sort((a, b) => a - b);
    let below = 0;
    let wins = 0;
    for (const score of [...rotatedScores].sort((a, b) => a - b)) {
        while (below < upright.length && upright[below]! < score) {
            below++;
        }
        let ties = 0;
        while (below + ties < upright.length && upright[below + ties] === score) {
            ties++;
        }
        wins += below + ties / 2;
    }
    return wins / (upright.length * rotatedScores.length);
};

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;

main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
});
