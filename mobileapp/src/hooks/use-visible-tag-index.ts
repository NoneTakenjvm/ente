import { useMemo } from "react";
import { withoutFileIds } from "@/lib/tags";
import { isFileArchivedLocally } from "@/lib/visibility-outbox";
import { useLibraryStore } from "@/stores/library-store";
import { useTagStore } from "@/stores/tag-store";

/** The tag index without archived files, for the counts shown beside tags. */
export const useVisibleFileIdsByTag = (): Map<string, Set<number>> => {
    const fileIdsByTag = useTagStore((s) => s.fileIdsByTag);
    const allFiles = useLibraryStore((s) => s.allFiles);
    const archivedIds = useMemo(
        () =>
            new Set(
                allFiles.filter(isFileArchivedLocally).map((file) => file.id),
            ),
        [allFiles],
    );
    return useMemo(
        () => withoutFileIds(fileIdsByTag, archivedIds),
        [archivedIds, fileIdsByTag],
    );
};
