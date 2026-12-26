/**
 * Plaintext byte layout of one CLIP embedding chunk, before encryption:
 *
 * 1. two Uint32 counts: stored vectors, removed files;
 * 2. all file ids as Float64 (Ente ids exceed Int32), stored ones first;
 * 3. the stored vectors as Float32, `dims` values each.
 *
 * Every section starts aligned for its element type.
 */

const HEADER_BYTES = 2 * Uint32Array.BYTES_PER_ELEMENT;

/**
 * Encode chunk entries as bytes. A `null` entry marks a removed file; a vector
 * whose length is not `dims` is left out.
 */
export const encodeEmbeddingChunk = (
    entries: ReadonlyMap<number, ArrayLike<number> | null>,
    dims: number,
): Uint8Array => {
    const storedIds: number[] = [];
    const storedVectors: ArrayLike<number>[] = [];
    const removedIds: number[] = [];
    for (const [fileId, vector] of entries) {
        if (vector === null) {
            removedIds.push(fileId);
        } else if (vector.length === dims) {
            storedIds.push(fileId);
            storedVectors.push(vector);
        }
    }

    const idCount = storedIds.length + removedIds.length;
    const vectorsOffset =
        HEADER_BYTES + idCount * Float64Array.BYTES_PER_ELEMENT;
    const buffer = new ArrayBuffer(
        vectorsOffset +
        storedIds.length * dims * Float32Array.BYTES_PER_ELEMENT,
    );
    new Uint32Array(buffer, 0, 2).set([storedIds.length, removedIds.length]);
    new Float64Array(buffer, HEADER_BYTES, idCount).set(
        storedIds.concat(removedIds),
    );
    const floats = new Float32Array(buffer, vectorsOffset);
    storedVectors.forEach((vector, index) => floats.set(vector, index * dims));
    return new Uint8Array(buffer);
};

/**
 * Apply an encoded chunk to `vectors`: set its stored vectors (each as its own
 * {@link Float32Array}, safe to post to a worker) and delete its removed files.
 *
 * @throws when the byte length does not match the chunk's counts.
 */
export const applyEmbeddingChunk = (
    bytes: Uint8Array,
    dims: number,
    vectors: Map<number, Float32Array>,
): void => {
    // Copy: `bytes` may sit at an unaligned offset in its buffer.
    const { buffer } = new Uint8Array(bytes);
    const counts = new Uint32Array(buffer, 0, 2);
    const storedCount = counts[0]!;
    const idCount = storedCount + counts[1]!;
    const vectorsOffset =
        HEADER_BYTES + idCount * Float64Array.BYTES_PER_ELEMENT;
    const byteLength =
        vectorsOffset + storedCount * dims * Float32Array.BYTES_PER_ELEMENT;
    if (buffer.byteLength !== byteLength) {
        throw new Error("Malformed embedding chunk");
    }

    const fileIds = new Float64Array(buffer, HEADER_BYTES, idCount);
    const floats = new Float32Array(buffer, vectorsOffset);
    fileIds.forEach((fileId, index) => {
        if (index < storedCount) {
            vectors.set(
                fileId,
                floats.slice(index * dims, (index + 1) * dims),
            );
        } else {
            vectors.delete(fileId);
        }
    });
};
