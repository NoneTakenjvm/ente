/**
 * Gallery reorder by how likely each photo is to be sideways or upside down,
 * and the direction check behind the Rotate tool's suggestions.
 *
 * [Note: Rotation probe] A 4-way linear classifier (upright, 90°, 180°, 270°
 * clockwise) over the stored CLIP vector, trained offline on public COCO
 * thumbnails turned four ways (`scripts/model-eval/score-rotation.ts`). On the
 * one stored vector it spots turned photos well but often confuses 90° with
 * 270°, so the sort only ranks. Scoring the photo turned all four ways and
 * combining the four answers picks the direction reliably (98% on COCO), at
 * the cost of three extra embeddings, so that runs only for top candidates.
 */
import type { EnteFile } from "ente-media/file";
import { KIT_EMBEDDING_DIMS, type ReadonlyEmbeddingMap } from "@/lib/kit-embedding";
import { isEnteVideoFile } from "@/lib/media-kind";
import type { RotationDegrees } from "@/lib/rotate";
import rotationProbe from "@/lib/rotation-probe-weights.json";
import { sortFilesByScore } from "@/lib/sort-files";

/** Gallery reorder by likelihood of needing rotation. */
export type RotationSort = "none" | "likely";

/** Clockwise fix for a photo the probe says is turned q quarter turns. */
const FIX_BY_QUARTER_TURNS: readonly (RotationDegrees | undefined)[] = [
    undefined,
    270,
    180,
    90,
];

/**
 * Order files most-likely-turned first. Videos and photos without a CLIP
 * vector trail in their given order.
 *
 * @param embeddings CLIP index (Ente file id → L2-normalized vector)
 */
export const sortFilesByRotationLikelihood = (
    files: EnteFile[],
    embeddings: ReadonlyEmbeddingMap,
): EnteFile[] =>
    sortFilesByScore(
        files,
        (file) => {
            const vector = embeddings.get(file.id);
            return !isEnteVideoFile(file) && vector?.length === KIT_EMBEDDING_DIMS ?
                turnedLogOdds(vector) :
                undefined;
        },
        false,
        true,
    );

/**
 * log P(turned) − log P(upright) from one vector: above 0 means the probe
 * thinks the photo is more likely turned than upright.
 */
export const turnedLogOdds = (vector: ArrayLike<number>): number => {
    const logits = rotationLogits(vector);
    return logSumExp(logits.slice(1)) - logits[0]!;
};

/**
 * The clockwise rotation that makes a photo upright, from the vectors of the
 * photo turned 0°, 90°, 180° and 270° clockwise; `undefined` when it already
 * is. If the photo is q quarter turns from upright, the copy turned t more is
 * at q + t, so each q scores the sum of log P(q + t) over the four copies.
 */
export const pickRotationFix = (
    turnedCopies: readonly ArrayLike<number>[],
): RotationDegrees | undefined => {
    const logProbabilities = turnedCopies.map((vector) => {
        const logits = rotationLogits(vector);
        const total = logSumExp(logits);
        return logits.map((logit) => logit - total);
    });
    const scores = FIX_BY_QUARTER_TURNS.map((_, quarterTurns) =>
        logProbabilities.reduce(
            (sum, copy, t) => sum + copy[(quarterTurns + t) % 4]!,
            0,
        ));
    return FIX_BY_QUARTER_TURNS[scores.indexOf(Math.max(...scores))];
};

/** Probe logits for upright, 90°, 180° and 270° clockwise. */
const rotationLogits = (vector: ArrayLike<number>): number[] => {
    const { weights, bias } = rotationProbe;
    return bias.map((value, rotation) => {
        let sum = value;
        const offset = rotation * KIT_EMBEDDING_DIMS;
        for (let d = 0; d < KIT_EMBEDDING_DIMS; d++) {
            sum += weights[offset + d]! * vector[d]!;
        }
        return sum;
    });
};

const logSumExp = (values: readonly number[]): number => {
    const max = Math.max(...values);
    return max + Math.log(values.reduce((sum, value) => sum + Math.exp(value - max), 0));
};
