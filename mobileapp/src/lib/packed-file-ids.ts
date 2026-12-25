/**
 * Compact text form of a set of file ids, for sets that sync with the
 * organizer config.
 *
 * [Note: packed file ids] Ids are sorted and stored as the gaps between them,
 * each gap as 7-bit groups (low group first, high bit set when more follow),
 * then base64. Neighbouring ids in one library sit close together, so most
 * take one to three bytes instead of about ten characters of JSON.
 */
export const packFileIds = (fileIds: Iterable<number>): string => {
    let binary = "";
    let previous = 0;
    for (const id of [...new Set(fileIds)].sort((a, b) => a - b)) {
        let gap = id - previous;
        previous = id;
        // Arithmetic, not bit shifts: ids may outgrow 32 bits.
        while (gap >= 128) {
            binary += String.fromCharCode((gap % 128) + 128);
            gap = Math.floor(gap / 128);
        }
        binary += String.fromCharCode(gap);
    }
    return btoa(binary);
};

/** Read back the ids written by {@link packFileIds}. */
export const unpackFileIds = (packed: string): Set<number> => {
    const binary = atob(packed);
    const fileIds = new Set<number>();
    let id = 0;
    let gap = 0;
    let scale = 1;
    for (let index = 0; index < binary.length; index += 1) {
        const byte = binary.charCodeAt(index);
        gap += (byte % 128) * scale;
        if (byte >= 128) {
            scale *= 128;
            continue;
        }
        id += gap;
        fileIds.add(id);
        gap = 0;
        scale = 1;
    }
    return fileIds;
};
