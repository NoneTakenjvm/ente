import { startTransition, useEffect, useState } from "react";
import { toast } from "sonner";
import { errorMessage, plural } from "@/lib/format";
import { eligibleImageFiles } from "@/lib/job-utils";
import { runKitEmbeddingJob } from "@/lib/kit-embedding";
import { isEnteVideoFile } from "@/lib/media-kind";
import { withUnrankedFiles } from "@/lib/sort-files";
import {
    currentDetectorLibrary,
    rankFilesByAnyTag,
    rankFilesByExamples,
    rankFilesForKit,
} from "@/lib/tag-detector-job";
import { filterFilesByTags, type TagFilterSelection } from "@/lib/tag-filter";
import { requiredTagsOfFilter } from "@/lib/tag-presets";
import { tagsInCategory } from "@/lib/tag-types";
import { useEmbeddingIndexStore } from "@/stores/embedding-index-store";
import { useFavoritesStore } from "@/stores/favorites-store";
import { useSessionStore } from "@/stores/session-store";
import { useTagStore } from "@/stores/tag-store";
import { useUIStore, type GalleryOrdering } from "@/stores/ui-store";
import type { EnteFile } from "ente-media/file";

interface DetectorOrderOptions {
    /** Undefined turns the hook off. */
    ordering:
        | Extract<
            GalleryOrdering,
            { kind: "nearness" | "tagCategoryNearness" | "tagFilterFit" }
        > |
        undefined;
    /** Photos to order: the library, or the open album. */
    files: readonly EnteFile[];
    /** Photos that a nearness filter takes its examples from. */
    seedFiles: readonly EnteFile[];
    /** The filter whose fit `tagFilterFit` sorts by, and the photos it shows. */
    fitFilter: TagFilterSelection;
    getFilteredFiles: () => EnteFile[];
    /** Whether the library and the embedding index are loaded. */
    isReady: boolean;
}

/** Example photos that may be scanned on the spot when nearness is applied. */
const MAX_SCANNED_EXAMPLES = 150;

const NO_ORDER: number[] = [];

/**
 * File ids in the order of a sort that scores photos with tag detectors. Empty
 * until the order is ready.
 *
 * The order is a snapshot. Photos would jump around while they are being tagged
 * if it followed every edit, so only picking or reapplying a sort, or changing
 * the filter it fits, computes it again.
 */
export const useDetectorOrder = ({
    ordering,
    files,
    seedFiles,
    fitFilter,
    getFilteredFiles,
    isReady,
}: DetectorOrderOptions): number[] => {
    const nearnessEpoch = useUIStore((s) => s.nearnessEpoch);
    const [order, setOrder] = useState<
        { ordering: GalleryOrdering; fileIds: number[] } | undefined
    >(undefined);
    const appliedFitFilter =
        ordering?.kind === "tagFilterFit" ? fitFilter : undefined;

    useEffect(() => {
        if (!ordering || !isReady) {
            return;
        }
        const abort = new AbortController();
        const toastId = toast.loading("Sorting photos…");

        const rank = (): Promise<number[] | undefined> => {
            switch (ordering.kind) {
                case "nearness":
                    return rankByNearness(
                        ordering.filter,
                        files,
                        seedFiles,
                        abort.signal,
                    );
                case "tagCategoryNearness":
                    return rankByCategory(ordering.category, files);
                case "tagFilterFit":
                    return rankByFilter(fitFilter, files, getFilteredFiles());
            }
        };
        rank()
            .then((rankedIds) => {
                if (abort.signal.aborted) {
                    return;
                }
                if (!rankedIds) {
                    toast.message(
                        "Not enough tagged and scanned photos to sort with. Adjust the tags, or run Manage → Settings → Scan CLIP embeddings.",
                    );
                    return;
                }
                const worstFirst =
                    ordering.kind === "tagFilterFit" &&
                    ordering.direction === "worst";
                const fileIds = withUnrankedFiles(rankedIds, files, worstFirst);
                startTransition(() => setOrder({ ordering, fileIds }));
            })
            .catch((error: unknown) => {
                if (!abort.signal.aborted) {
                    toast.error(errorMessage(error, "Could not sort photos"));
                }
            })
            .finally(() => toast.dismiss(toastId));

        return (): void => {
            abort.abort();
            toast.dismiss(toastId);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- the order is a snapshot, see above
    }, [ordering, appliedFitFilter, isReady, nearnessEpoch]);

    return order && order.ordering === ordering ? order.fileIds : NO_ORDER;
};

/** By the filter's tags, or by its matches when it is more than a tag list. */
const rankByNearness = async (
    filter: TagFilterSelection,
    files: readonly EnteFile[],
    seedFiles: readonly EnteFile[],
    signal: AbortSignal,
): Promise<number[] | undefined> => {
    const { fileIdsByTag, typeConfig } = useTagStore.getState();
    const examples = filterFilesByTags([...seedFiles], filter, fileIdsByTag, {
        favoriteFileIds: useFavoritesStore.getState().favoriteFileIds,
        includeInEffectsPresenceByName:
            typeConfig.includeInEffectsPresenceByName,
        tagTypeByName: typeConfig.tagTypeByName,
    });
    try {
        await scanExamples(examples, signal);
    } catch (error: unknown) {
        // The photos scanned before may be enough.
        console.warn("Example photos not scanned", error);
    }
    signal.throwIfAborted();
    return rankByFilter(filter, files, examples);
};

const rankByCategory = (
    category: string,
    files: readonly EnteFile[],
): Promise<number[] | undefined> => {
    const { tags, typeConfig } = useTagStore.getState();
    return rankFilesByAnyTag(
        tagsInCategory(tags, category, typeConfig.tagTypeByName),
        files,
        currentDetectorLibrary(),
    );
};

const rankByFilter = async (
    filter: TagFilterSelection,
    files: readonly EnteFile[],
    matches: readonly EnteFile[],
): Promise<number[] | undefined> => {
    const library = currentDetectorLibrary();
    const tags = requiredTagsOfFilter(filter);
    return (
        (tags && (await rankFilesForKit(tags, files, library))) ??
        rankFilesByExamples(
            matches.filter((file) => !isEnteVideoFile(file)).map(({ id }) => id),
            files,
            library,
        )
    );
};

/** Scan the first examples that have no vector yet. */
const scanExamples = async (
    examples: readonly EnteFile[],
    signal: AbortSignal,
): Promise<void> => {
    const userId = useSessionStore.getState().userID ?? 0;
    const { entries } = useEmbeddingIndexStore.getState();
    const unscanned = eligibleImageFiles(examples, userId)
        .sort((a, b) => a.id - b.id)
        .slice(0, MAX_SCANNED_EXAMPLES)
        .filter((file) => !entries.has(file.id));
    if (unscanned.length === 0) {
        return;
    }
    const toastId = toast.loading(
        `Scanning ${plural(unscanned.length, "photo")}…`,
    );
    try {
        const scanned = await runKitEmbeddingJob({
            files: unscanned,
            userId,
            existing: new Map(entries),
            signal,
        });
        // Other scans may have added photos meanwhile.
        const store = useEmbeddingIndexStore.getState();
        store.setEntries(new Map([...scanned, ...store.entries]));
    } finally {
        toast.dismiss(toastId);
    }
};
