/**
 * Suggested Rotate tool drafts for the photos the "Needs rotating" sort puts
 * first (see [Note: Rotation probe] in `rotation-sort.ts`).
 */
import type { EnteFile } from "ente-media/file";
import { embedImagesInWorker, KIT_EMBEDDING_DIMS, type ReadonlyEmbeddingMap } from "@/lib/kit-embedding";
import { isEnteVideoFile } from "@/lib/media-kind";
import { rotateImageBytes, type RotationDegrees } from "@/lib/rotate";
import { pickRotationFix, turnedLogOdds } from "@/lib/rotation-sort";
import { getDecryptedThumbnailBytes } from "@/lib/thumbnail-bytes";

/** Each check costs three embeddings; keep the wait short on a phone. */
const MAX_CANDIDATES = 40;

const EXTRA_TURNS: readonly RotationDegrees[] = [90, 180, 270];

/** One checked photo; `fix` is the clockwise rotation it needs, if any. */
export interface RotationCheck {
    fileId: number;
    fix: RotationDegrees | undefined;
    checked: number;
    total: number;
}

/**
 * Check the first photos of `files` (already in "Needs rotating" order) that
 * the one-vector probe calls turned: embed each thumbnail turned 90°, 180° and
 * 270° and pick the fix from all four vectors. Reports each photo as it is
 * checked; stops early on abort.
 */
export const suggestRotationFixes = async (
    files: readonly EnteFile[],
    embeddings: ReadonlyEmbeddingMap,
    signal: AbortSignal,
    onChecked: (check: RotationCheck) => void,
): Promise<void> => {
    const candidates: { file: EnteFile; vector: Float32Array }[] = [];
    for (const file of files) {
        const vector = embeddings.get(file.id);
        if (isEnteVideoFile(file) || vector?.length !== KIT_EMBEDDING_DIMS) {
            continue;
        }
        if (turnedLogOdds(vector) <= 0 || candidates.length >= MAX_CANDIDATES) {
            break;
        }
        candidates.push({ file, vector });
    }

    for (const [index, { file, vector }] of candidates.entries()) {
        if (signal.aborted) {
            return;
        }
        onChecked({
            fileId: file.id,
            fix: await checkOne(file, vector),
            checked: index + 1,
            total: candidates.length,
        });
    }
};

const checkOne = async (
    file: EnteFile,
    vector: Float32Array,
): Promise<RotationDegrees | undefined> => {
    const thumbnail = await getDecryptedThumbnailBytes(file);
    if (!thumbnail) {
        return undefined;
    }
    const turned = await Promise.all(
        EXTRA_TURNS.map(async (degrees) => ({
            fileId: file.id,
            bytes: (await rotateImageBytes(thumbnail, "image/jpeg", degrees)).bytes,
        })),
    );
    const vectors = (await embedImagesInWorker(turned)).map((result) => result.vector);
    return vectors.every((turnedVector) => turnedVector !== undefined) ?
        pickRotationFix([vector, ...vectors]) :
        undefined;
};
