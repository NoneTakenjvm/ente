import { extractTags } from "@/lib/tags";
import { tagsEqual } from "@/lib/tag-writes";
import type { EnteFile } from "ente-media/file";

/**
 * [Note: stamp session] While the stamp tool is on, the tags each tapped file
 * had before its first tap are kept. They drive the "changed" outline, make a
 * second tap an exact undo, and keep tapped files on screen even when they stop
 * matching the filter. Turning the tool off forgets them.
 */
export type StampOriginals = ReadonlyMap<number, string[]>;

/** Ids of tapped files whose tags now differ from before the session. */
export const stampChangedIds = (
    originals: StampOriginals,
    libraryFiles: EnteFile[],
): Set<number> => {
    const changed = new Set<number>();
    if (originals.size === 0) {
        return changed;
    }
    for (const file of libraryFiles) {
        const original = originals.get(file.id);
        if (original && !tagsEqual(extractTags(file), original)) {
            changed.add(file.id);
        }
    }
    return changed;
};

/**
 * `next` with every tapped file of `previous` still at its old place, i.e.
 * after the same neighbour, whether or not `next` still lists it.
 */
export const holdStampedFiles = (
    previous: EnteFile[],
    next: EnteFile[],
    originals: StampOriginals,
    libraryFiles: EnteFile[],
): EnteFile[] => {
    if (originals.size === 0) {
        return next;
    }
    const latest = new Map(
        libraryFiles
            .filter((file) => originals.has(file.id))
            .map((file) => [file.id, file]),
    );
    const held = new Set(
        previous.map((file) => file.id).filter((id) => latest.has(id)),
    );
    const rest = next.filter((file) => !held.has(file.id));
    const restIds = new Set(rest.map((file) => file.id));
    /** Held files by the id they follow; `undefined` leads the list. */
    const following = new Map<number | undefined, EnteFile[]>();
    let anchor: number | undefined;
    for (const { id } of previous) {
        if (held.has(id)) {
            const group = following.get(anchor) ?? [];
            group.push(latest.get(id)!);
            following.set(anchor, group);
        } else if (restIds.has(id)) {
            anchor = id;
        }
    }
    return [
        ...(following.get(undefined) ?? []),
        ...rest.flatMap((file) => [file, ...(following.get(file.id) ?? [])]),
    ];
};
