/**
 * Tag detectors: one linear model per tag, learned from the user's own tagged
 * photos, that says how likely a photo is to carry the tag given its CLIP
 * vector.
 *
 * Worker-safe (no EnteFile / DOM). The main-thread side, with what is learned
 * from and what is saved, is `tag-detector-job.ts`. Measured gains:
 * `docs/research/kit-nearness-s2-research.md`, passes 7 and 8.
 *
 * [Note: Tag detector recipe]
 *
 * 1. The mean of two ways to tell photos with the tag from photos without it:
 *    - class-balanced L2 logistic regression, trained with Adam in whitened
 *      coordinates `z = L⁻¹(x − μ)`, where 50 steps are enough;
 *    - `S⁻¹(average with the tag − average without)`. It is steadier when few
 *      photos have the tag, or when some lack it by mistake. It is brought to
 *      the spread of the first: on its own scale it breaks kit suggestions,
 *      which compare tags with each other.
 * 2. A caller may pass the CLIP text vector of the tag's name, for tags with
 *    few photos. It is added at the same spread as the learned scores, unless
 *    the tag's own photos show that the name describes nothing visible ("Mum").
 * 3. The offset is set so that the chances over the learning photos add up to
 *    the number that really carry the tag. That makes the log-odds honest:
 *    they can be counted, compared between tags, and combined into the chance
 *    of a whole kit.
 */

/** `weights · vector + offset` is the log-odds that a photo carries the tag. */
export interface TagDetector {
    weights: Float32Array;
    offset: number;
    /** Share (0..1) of the learning photos that carry the tag. */
    prevalence: number;
}

/** L2-normalised CLIP vectors, one after the other. */
export interface PackedVectors {
    dim: number;
    vectors: Float32Array;
}

/**
 * What is known about photos from more than their pictures. Both lists are
 * row-major `photos × detectors`.
 */
export interface OutsideEvidence {
    /** Log-odds to add to a detector's own. */
    logOdds: Float32Array;
    /** Share (0..1) of a detector's own log-odds that still counts. */
    detectorWeights: Float32Array;
}

/** Photos to run detectors on. */
export interface ScorablePhotos extends PackedVectors {
    outsideEvidence?: OutsideEvidence;
}

/** Mean and shrunk covariance factor of the learning photos. */
export interface Whitening {
    mean: Float64Array;
    /** Cholesky factor `L`, row-major `dim × dim`. */
    lower: Float64Array;
}

/**
 * Up to this many photos the covariance gets its mean eigenvalue (`tr(S) / dim`)
 * added to the diagonal. With more photos it is more reliable by itself, and the
 * ridge shrinks in proportion.
 */
const FULL_RIDGE_PHOTOS = 3000;

/** L2 penalty on whitened logistic weights. */
const L2_PENALTY = 0.01;

const TRAINING_STEPS = 50;
const LEARNING_RATE = 0.1;

/** A name must rank its tag's photos this high (0.5 = chance) to be used. */
const NAME_MIN_PERCENTILE = 0.7;

/** Spread given to name scores when the photos alone taught next to nothing. */
const MIN_LOG_ODDS_SPREAD = 2;

/** Weights of the two kit ranking terms, each in units of its own spread. */
const KIT_TAGS_WEIGHT = 4;
const KIT_MARGIN_WEIGHT = 1;

/** Complete and partial kit photos needed for the margin between them. */
const KIT_MARGIN_MIN_PHOTOS = 8;

/** Measure the mean and shrunk covariance that training whitens with. */
export const buildWhitening = (photos: PackedVectors): Whitening => {
    const { dim, vectors } = photos;
    const rows = vectors.length / dim;
    const mean = sumRows(photos, new Float64Array(rows).fill(1 / rows));

    const covariance = new Float64Array(dim * dim);
    // Four rows per pass, as in projectRows. Rows past the end stay zero.
    const centred = new Float64Array(4 * dim);
    for (let block = 0; block < vectors.length; block += centred.length) {
        centred.fill(0);
        vectors
            .subarray(block, block + centred.length)
            .forEach((value, index) => {
                centred[index] = value - mean[index % dim]!;
            });
        for (let i = 0; i < dim; i += 1) {
            const scale0 = centred[i]! / rows;
            const scale1 = centred[dim + i]! / rows;
            const scale2 = centred[2 * dim + i]! / rows;
            const scale3 = centred[3 * dim + i]! / rows;
            for (let j = 0; j <= i; j += 1) {
                covariance[i * dim + j]! +=
                    scale0 * centred[j]! +
                    scale1 * centred[dim + j]! +
                    scale2 * centred[2 * dim + j]! +
                    scale3 * centred[3 * dim + j]!;
            }
        }
    }
    let trace = 0;
    for (let i = 0; i < dim; i += 1) {
        trace += covariance[i * dim + i]!;
    }
    const ridge = (Math.min(1, FULL_RIDGE_PHOTOS / rows) * trace) / dim;
    for (let i = 0; i < dim; i += 1) {
        covariance[i * dim + i]! += ridge;
    }
    return { mean, lower: cholesky(covariance, dim) };
};

/**
 * Learn one tag. See [Note: Tag detector recipe].
 *
 * @param labels one byte per learning photo, 1 when it carries the tag
 * @param nameVector CLIP text vector of the tag's name
 */
export const trainTagDetector = (
    photos: PackedVectors,
    whitening: Whitening,
    labels: Uint8Array,
    nameVector?: Float32Array,
): TagDetector => {
    let tagged = 0;
    for (const label of labels) {
        tagged += label;
    }
    const weights = tagged > 0 && tagged < labels.length ?
        learnWeights(photos, whitening, labels, tagged) :
        new Float64Array(photos.dim);
    const logOdds = projectRows(photos, weights);

    if (nameVector) {
        const nameScores = projectRows(photos, nameVector);
        if (tagged === 0 || nameFitsPhotos(nameScores, labels, tagged)) {
            const scale =
                Math.max(standardDeviation(logOdds), MIN_LOG_ODDS_SPREAD) /
                standardDeviation(nameScores);
            for (let d = 0; d < weights.length; d += 1) {
                weights[d]! += scale * nameVector[d]!;
            }
            for (let row = 0; row < logOdds.length; row += 1) {
                logOdds[row]! += scale * nameScores[row]!;
            }
        }
    }

    const prevalence =
        Math.min(Math.max(tagged, 0.5), labels.length - 0.5) / labels.length;
    return {
        weights: Float32Array.from(weights),
        offset: offsetForMeanChance(logOdds, prevalence),
        prevalence,
    };
};

/**
 * Log-odds that each photo carries each detector's tag, row-major
 * `photos × detectors`.
 */
export const detectTags = (
    photos: ScorablePhotos,
    detectors: readonly TagDetector[],
): Float32Array => {
    const { outsideEvidence } = photos;
    const rows = photos.vectors.length / photos.dim;
    const logOdds = new Float32Array(rows * detectors.length);
    detectors.forEach(({ weights, offset }, column) => {
        projectRows(photos, weights).forEach((score, row) => {
            const index = row * detectors.length + column;
            const own = score + offset;
            logOdds[index] = outsideEvidence ?
                own * outsideEvidence.detectorWeights[index]! +
                    outsideEvidence.logOdds[index]! :
                own;
        });
    });
    return logOdds;
};

/**
 * Score photos for one kit: higher means more likely to have all its tags.
 *
 * [Note: Kit ranking score]
 *
 * The main term is a smooth minimum of the kit tags' log-odds, so one missing
 * tag is enough to sink a photo. With enough examples it is joined by a margin
 * along `S⁻¹(complete − partial)`, the direction that separates photos with all
 * of the kit's tags from photos with only some of them.
 *
 * @param labelsByTag one byte per learning photo for each kit tag
 * @param detectors the kit tags' detectors, in the same order
 */
export const scoreForKit = (
    learningPhotos: ScorablePhotos,
    labelsByTag: readonly Uint8Array[],
    detectors: readonly TagDetector[],
    candidates: ScorablePhotos,
): Float64Array => {
    const scores = weakestTagLogOdds(candidates, detectors);
    const margin = kitMarginDirection(learningPhotos, labelsByTag);
    if (!margin) {
        return scores;
    }
    const tagScale =
        KIT_TAGS_WEIGHT /
        standardDeviation(weakestTagLogOdds(learningPhotos, detectors));
    const marginScale =
        KIT_MARGIN_WEIGHT /
        standardDeviation(projectRows(learningPhotos, margin));
    const margins = projectRows(candidates, margin);
    return scores.map(
        (score, row) => score * tagScale + margins[row]! * marginScale,
    );
};

/** Chance (0..1) for the given log-odds. */
export const chanceOf = (logOdds: number): number =>
    1 / (1 + Math.exp(-logOdds));

/** Log-odds for the given chance (0..1). */
export const logOddsOf = (chance: number): number =>
    Math.log(chance / (1 - chance));

/** Raw-space weights, step 1 of [Note: Tag detector recipe]. */
const learnWeights = (
    photos: PackedVectors,
    whitening: Whitening,
    labels: Uint8Array,
    tagged: number,
): Float64Array => {
    const fitted = fitBalancedLogistic(photos, whitening, labels, tagged);
    const averages = solveCovariance(
        whitening,
        sumRows(
            photos,
            Float64Array.from(labels, (label) =>
                (label ? 1 / tagged : -1 / (labels.length - tagged))),
        ),
    );
    const scale =
        standardDeviation(projectRows(photos, fitted)) /
        standardDeviation(projectRows(photos, averages));
    return fitted.map((weight, d) => (weight + scale * averages[d]!) / 2);
};

/**
 * Raw-space weights of a logistic regression that gives tagged and untagged
 * photos the same total weight.
 *
 * The whitened weights `w` are what is trained and penalised. Photos stay in
 * raw space: `w · L⁻¹(x − μ) = (L⁻ᵀw) · (x − μ)`, and the gradient is `L⁻¹`
 * times the raw one, so no whitened copy of the library is needed.
 */
const fitBalancedLogistic = (
    photos: PackedVectors,
    { mean, lower }: Whitening,
    labels: Uint8Array,
    tagged: number,
): Float64Array => {
    const { dim } = photos;
    const taggedWeight = 1 / (2 * tagged);
    const untaggedWeight = 1 / (2 * (labels.length - tagged));

    // Index `dim` holds the bias, which is not penalised.
    const weights = new Float64Array(dim + 1);
    const gradient = new Float64Array(dim + 1);
    const firstMoment = new Float64Array(dim + 1);
    const secondMoment = new Float64Array(dim + 1);
    const rawWeights = new Float64Array(dim);
    const beta1 = 0.9;
    const beta2 = 0.999;

    for (let step = 1; step <= TRAINING_STEPS; step += 1) {
        backwardSolve(lower, weights, rawWeights);
        let offset = weights[dim]!;
        for (let d = 0; d < dim; d += 1) {
            offset -= rawWeights[d]! * mean[d]!;
        }
        const residuals = projectRows(photos, rawWeights);
        let residualSum = 0;
        for (let row = 0; row < residuals.length; row += 1) {
            const label = labels[row]!;
            const residual =
                (label ? taggedWeight : untaggedWeight) *
                (chanceOf(residuals[row]! + offset) - label);
            residuals[row] = residual;
            residualSum += residual;
        }
        const rawGradient = sumRows(photos, residuals);
        for (let d = 0; d < dim; d += 1) {
            rawGradient[d]! -= residualSum * mean[d]!;
        }
        forwardSolve(lower, rawGradient, gradient);
        for (let d = 0; d < dim; d += 1) {
            gradient[d]! += L2_PENALTY * weights[d]!;
        }
        gradient[dim] = residualSum;

        const correction1 = 1 - beta1 ** step;
        const correction2 = 1 - beta2 ** step;
        for (let d = 0; d <= dim; d += 1) {
            const slope = gradient[d]!;
            firstMoment[d] = beta1 * firstMoment[d]! + (1 - beta1) * slope;
            secondMoment[d] =
                beta2 * secondMoment[d]! + (1 - beta2) * slope * slope;
            weights[d]! -=
                (LEARNING_RATE * (firstMoment[d]! / correction1)) /
                (Math.sqrt(secondMoment[d]! / correction2) + 1e-8);
        }
    }
    backwardSolve(lower, weights, rawWeights);
    return rawWeights;
};

/** Whether the tag's photos rank high among all photos for the tag's name. */
const nameFitsPhotos = (
    nameScores: Float64Array,
    labels: Uint8Array,
    tagged: number,
): boolean => {
    let below = 0;
    for (let row = 0; row < labels.length; row += 1) {
        if (!labels[row]) {
            continue;
        }
        for (const score of nameScores) {
            if (score < nameScores[row]!) {
                below += 1;
            }
        }
    }
    return below / (tagged * nameScores.length) >= NAME_MIN_PERCENTILE;
};

/** Offset that makes the mean chance over `scores` equal `meanChance` (Newton). */
const offsetForMeanChance = (
    scores: Float64Array,
    meanChance: number,
): number => {
    let offset = 0;
    for (let step = 0; step < 50; step += 1) {
        let chanceSum = 0;
        let slopeSum = 0;
        for (const score of scores) {
            const chance = chanceOf(score + offset);
            chanceSum += chance;
            slopeSum += chance * (1 - chance);
        }
        const change =
            (chanceSum - meanChance * scores.length) /
            Math.max(slopeSum, 1e-9 * scores.length);
        // Newton overshoots where the curve is flat, so steps are capped.
        offset -= Math.min(2, Math.max(-2, change));
        if (Math.abs(change) < 1e-6) {
            break;
        }
    }
    return offset;
};

/** Smooth minimum over the detectors' log-odds, one value per photo. */
const weakestTagLogOdds = (
    photos: ScorablePhotos,
    detectors: readonly TagDetector[],
): Float64Array => {
    const logOdds = detectTags(photos, detectors);
    const weakest = new Float64Array(photos.vectors.length / photos.dim);
    for (let row = 0; row < weakest.length; row += 1) {
        const start = row * detectors.length;
        let lowest = Number.POSITIVE_INFINITY;
        for (let column = 0; column < detectors.length; column += 1) {
            lowest = Math.min(lowest, logOdds[start + column]!);
        }
        let sum = 0;
        for (let column = 0; column < detectors.length; column += 1) {
            sum += Math.exp(lowest - logOdds[start + column]!);
        }
        weakest[row] = lowest - Math.log(sum);
    }
    return weakest;
};

/**
 * `S⁻¹(complete − partial)` over the learning photos, or `undefined` with too
 * few photos that carry all, or only some, of the kit's tags.
 */
const kitMarginDirection = (
    photos: PackedVectors,
    labelsByTag: readonly Uint8Array[],
): Float64Array | undefined => {
    const rows = photos.vectors.length / photos.dim;
    const isComplete = new Float64Array(rows);
    const isPartial = new Float64Array(rows);
    let complete = 0;
    let partial = 0;
    for (let row = 0; row < rows; row += 1) {
        let carried = 0;
        for (const labels of labelsByTag) {
            carried += labels[row]!;
        }
        if (carried === labelsByTag.length) {
            isComplete[row] = 1;
            complete += 1;
        } else if (carried > 0) {
            isPartial[row] = 1;
            partial += 1;
        }
    }
    if (complete < KIT_MARGIN_MIN_PHOTOS || partial < KIT_MARGIN_MIN_PHOTOS) {
        return undefined;
    }
    const completeCentre = l2Normalise(sumRows(photos, isComplete));
    const partialCentre = l2Normalise(sumRows(photos, isPartial));
    return solveCovariance(
        buildWhitening(photos),
        completeCentre.map((value, d) => value - partialCentre[d]!),
    );
};

/**
 * Dot product of every row with `direction`.
 *
 * Most of the learning time is spent here and in {@link sumRows}. Taking four
 * rows per pass makes both about 1.5 times faster than one at a time.
 */
const projectRows = (
    { dim, vectors }: PackedVectors,
    direction: Float32Array | Float64Array,
): Float64Array => {
    // One array type keeps the loop fast.
    const weights = Float64Array.from(direction);
    const out = new Float64Array(vectors.length / dim);
    const blockEnd = out.length - (out.length % 4);
    for (let row = 0; row < blockEnd; row += 4) {
        const start0 = row * dim;
        const start1 = start0 + dim;
        const start2 = start1 + dim;
        const start3 = start2 + dim;
        let sum0 = 0;
        let sum1 = 0;
        let sum2 = 0;
        let sum3 = 0;
        for (let d = 0; d < dim; d += 1) {
            const weight = weights[d]!;
            sum0 += vectors[start0 + d]! * weight;
            sum1 += vectors[start1 + d]! * weight;
            sum2 += vectors[start2 + d]! * weight;
            sum3 += vectors[start3 + d]! * weight;
        }
        out[row] = sum0;
        out[row + 1] = sum1;
        out[row + 2] = sum2;
        out[row + 3] = sum3;
    }
    for (let row = blockEnd; row < out.length; row += 1) {
        for (let d = 0; d < dim; d += 1) {
            out[row]! += vectors[row * dim + d]! * weights[d]!;
        }
    }
    return out;
};

/** Sum of the rows, each times its entry in `scales`. */
const sumRows = (
    { dim, vectors }: PackedVectors,
    scales: Float64Array,
): Float64Array => {
    const sum = new Float64Array(dim);
    const blockEnd = scales.length - (scales.length % 4);
    for (let row = 0; row < blockEnd; row += 4) {
        const start0 = row * dim;
        const start1 = start0 + dim;
        const start2 = start1 + dim;
        const start3 = start2 + dim;
        const scale0 = scales[row]!;
        const scale1 = scales[row + 1]!;
        const scale2 = scales[row + 2]!;
        const scale3 = scales[row + 3]!;
        for (let d = 0; d < dim; d += 1) {
            sum[d]! +=
                scale0 * vectors[start0 + d]! +
                scale1 * vectors[start1 + d]! +
                scale2 * vectors[start2 + d]! +
                scale3 * vectors[start3 + d]!;
        }
    }
    for (let row = blockEnd; row < scales.length; row += 1) {
        for (let d = 0; d < dim; d += 1) {
            sum[d]! += scales[row]! * vectors[row * dim + d]!;
        }
    }
    return sum;
};

const l2Normalise = (vector: Float64Array): Float64Array => {
    const length = Math.hypot(...vector) || 1;
    return vector.map((value) => value / length);
};

/**
 * Lower Cholesky factor of a symmetric positive-definite row-major matrix, of
 * which only the lower triangle is read.
 */
const cholesky = (matrix: Float64Array, dim: number): Float64Array => {
    const lower = new Float64Array(dim * dim);
    for (let i = 0; i < dim; i += 1) {
        for (let j = 0; j <= i; j += 1) {
            let sum = matrix[i * dim + j]!;
            for (let k = 0; k < j; k += 1) {
                sum -= lower[i * dim + k]! * lower[j * dim + k]!;
            }
            lower[i * dim + j] =
                i === j ?
                    Math.sqrt(Math.max(sum, 1e-12)) :
                    sum / lower[j * dim + j]!;
        }
    }
    return lower;
};

/** `S⁻¹ rhs` for the covariance that `lower` factorises. */
const solveCovariance = (
    { lower }: Whitening,
    rhs: Float64Array,
): Float64Array => {
    const half = new Float64Array(rhs.length);
    const solution = new Float64Array(rhs.length);
    forwardSolve(lower, rhs, half);
    backwardSolve(lower, half, solution);
    return solution;
};

/** Solve `L y = rhs` into the first entries of `out`. */
const forwardSolve = (
    lower: Float64Array,
    rhs: Float64Array,
    out: Float64Array,
): void => {
    const dim = rhs.length;
    for (let i = 0; i < dim; i += 1) {
        let sum = rhs[i]!;
        for (let k = 0; k < i; k += 1) {
            sum -= lower[i * dim + k]! * out[k]!;
        }
        out[i] = sum / lower[i * dim + i]!;
    }
};

/** Solve `Lᵀ x = rhs` into `out`, using the first entries of `rhs`. */
const backwardSolve = (
    lower: Float64Array,
    rhs: Float64Array,
    out: Float64Array,
): void => {
    const dim = out.length;
    out.set(rhs.subarray(0, dim));
    for (let i = dim - 1; i >= 0; i -= 1) {
        const value = out[i]! / lower[i * dim + i]!;
        out[i] = value;
        for (let k = 0; k < i; k += 1) {
            out[k]! -= lower[i * dim + k]! * value;
        }
    }
};

/** Population standard deviation; zero spread reports 1 so scaling is a no-op. */
export const standardDeviation = (values: Float64Array): number => {
    let mean = 0;
    for (const value of values) {
        mean += value / values.length;
    }
    let variance = 0;
    for (const value of values) {
        variance += (value - mean) ** 2 / values.length;
    }
    return variance > 0 ? Math.sqrt(variance) : 1;
};
