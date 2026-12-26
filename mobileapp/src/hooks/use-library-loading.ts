import { useLibraryStore } from "@/stores/library-store";

/**
 * True until the first cache load / sync is done and there is nothing to show
 * yet. Pass `fileCount` to also require an empty list.
 */
export function useLibraryLoading(
    initialLoadDone: boolean,
    fileCount?: number,
): boolean {
    const syncStatus = useLibraryStore((s) => s.syncStatus);
    return (
        !initialLoadDone &&
        (syncStatus === "idle" ||
            syncStatus === "loadingFromCache" ||
            syncStatus === "syncing") &&
        (fileCount === undefined || fileCount === 0)
    );
}
