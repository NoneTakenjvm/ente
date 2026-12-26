import { useMemo, useState } from "react";
import { holdStampedFiles, stampChangedIds } from "@/lib/stamp-session";
import { useLibraryStore } from "@/stores/library-store";
import { useSelectionStore } from "@/stores/selection-store";
import type { TagFilterSelection } from "@/lib/tag-filter";
import { useUIStore } from "@/stores/ui-store";
import type { EnteFile } from "ente-media/file";

/** Files whose tags the current stamp session has changed. */
export const useStampChangedIds = (): ReadonlySet<number> => {
    const originals = useSelectionStore((s) => s.stampOriginals);
    const allFiles = useLibraryStore((s) => s.allFiles);

    return useMemo(
        () => stampChangedIds(originals, allFiles),
        [allFiles, originals],
    );
};

/**
 * `files` plus the stamped files it has dropped, see [Note: stamp session]. A
 * new filter or ordering starts over from `files`.
 */
export const useStampHeldFiles = (
    files: EnteFile[],
    libraryFiles: EnteFile[],
    tagFilter: TagFilterSelection,
): EnteFile[] => {
    const originals = useSelectionStore((s) => s.stampOriginals);
    // A shuffle rewrites its ordering as files come and go; only the seed counts.
    const orderingKey = useUIStore((s) =>
        s.ordering?.kind === "shuffled" ? s.ordering.seed : s.ordering);

    const inputs = [files, libraryFiles, originals, tagFilter, orderingKey];
    const [cache, setCache] = useState(() => ({ inputs, shown: files }));
    if (cache.inputs.every((input, index) => input === inputs[index])) {
        return cache.shown;
    }
    const sameView =
        cache.inputs[3] === tagFilter && cache.inputs[4] === orderingKey;
    const shown = sameView ?
        holdStampedFiles(cache.shown, files, originals, libraryFiles) :
        files;
    setCache({ inputs, shown });
    return shown;
};
