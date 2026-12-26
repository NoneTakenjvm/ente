import { describe, expect, it } from "vitest";
import {
    applyEmbeddingChunk,
    encodeEmbeddingChunk,
} from "@/db/embedding-chunk-codec";

describe("embedding chunk codec", () => {
    const encoded = encodeEmbeddingChunk(
        new Map<number, ArrayLike<number> | null>([
            [1, [1, 2]],
            [2, null],
            [3, [1, 2, 3]],
        ]),
        2,
    );

    it("decodes from an unaligned view and skips wrong-length vectors", () => {
        const shifted = new Uint8Array(encoded.length + 1);
        shifted.set(encoded, 1);
        const vectors = new Map([[2, new Float32Array([9, 9])]]);
        applyEmbeddingChunk(shifted.subarray(1), 2, vectors);
        expect(vectors).toEqual(new Map([[1, new Float32Array([1, 2])]]));
        expect(vectors.get(1)?.buffer.byteLength).toBe(8);
    });

    it("throws when the length does not match the counts", () => {
        const truncated = encoded.slice(0, -4);
        expect(() => applyEmbeddingChunk(truncated, 2, new Map())).toThrow(
            "Malformed embedding chunk",
        );
    });
});
