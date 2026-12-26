/** CLIP text helpers: prompt building and ranking photos by a text vector. */
import {
    KIT_EMBEDDING_DIMS,
    type ReadonlyEmbeddingMap,
} from "@/lib/kit-embedding";
import { isEnteVideoFile } from "@/lib/media-kind";
import type { EnteFile } from "ente-media/file";

/** "a photo of dog, cat and bird" for terms [dog, cat, bird]. */
export const photoTextPrompt = (terms: readonly string[]): string => {
    const last = terms[terms.length - 1] ?? "";
    return `a photo of ${
        terms.length > 1 ? `${terms.slice(0, -1).join(", ")} and ` : ""
    }${last}`;
};

/**
 * File ids ordered by descending cosine to `textVector`: embedded stills
 * first, then videos and unembedded files in their given order.
 */
export const rankFileIdsByText = (
    files: readonly EnteFile[],
    textVector: Float32Array,
    embeddings: ReadonlyEmbeddingMap,
): number[] => {
    const scored: { id: number; cosine: number }[] = [];
    const rest: number[] = [];
    for (const file of files) {
        const vector = embeddings.get(file.id);
        if (!isEnteVideoFile(file) && vector?.length === KIT_EMBEDDING_DIMS) {
            scored.push({ id: file.id, cosine: dot(textVector, vector) });
        } else {
            rest.push(file.id);
        }
    }
    scored.sort((a, b) => b.cosine - a.cosine);
    return [...scored.map((entry) => entry.id), ...rest];
};

const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
    let sum = 0;
    for (let i = 0; i < KIT_EMBEDDING_DIMS; i++) {
        sum += a[i]! * b[i]!;
    }
    return sum;
};
