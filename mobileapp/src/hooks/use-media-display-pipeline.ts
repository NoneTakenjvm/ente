import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { fileUploadSortTime } from "@/core/metadata";
import { filePixelArea } from "@/lib/file-aspect-ratio";
import { sortFilesByScore } from "@/lib/sort-files";
import {
    sortFilesByViewportFit,
    viewportTargetAspectRatio,
} from "@/lib/viewport-fit";
import { sortFilesByImageQuality } from "@/lib/image-quality";
import {
    packEmbeddings,
    sortFilesByRelative,
} from "@/lib/relative-sort";
import {
    cancelRelativeSortInWorker,
    sortRelativeIdsInWorker,
} from "@/lib/relative-sort-job";
import { useDetectorOrder } from "@/hooks/use-detector-order";
import { KIT_EMBEDDING_DIMS, embedTextInWorker } from "@/lib/kit-embedding";
import { photoTextPrompt, rankFileIdsByText } from "@/lib/clip-text";
import { sortFilesByRotationLikelihood } from "@/lib/rotation-sort";
import { isEnteVideoFile } from "@/lib/media-kind";
import { tagsUpdatedTime } from "@/lib/tags";
import { reconcileShuffledIds } from "@/lib/shuffle-files";
import {
    countTagFilterClauses,
    filterFilesByTags,
    isTagFilterActive,
    patchFilteredFilesForTagTouch,
    type TagFilterSelection,
} from "@/lib/tag-filter";
import { useEmbeddingIndexStore } from "@/stores/embedding-index-store";
import { useQualityIndexStore } from "@/stores/quality-index-store";
import { useSelectionStore } from "@/stores/selection-store";
import { useTagStore } from "@/stores/tag-store";
import { useUIStore } from "@/stores/ui-store";
import type { EnteFile } from "ente-media/file";
import { toast } from "sonner";

/** Keep a frozen id order; drop gone ids; append newcomers at the end. */
const reconcileFrozenFileOrder = (
    files: EnteFile[],
    orderIds: readonly number[],
): EnteFile[] => {
    if (!orderIds.length) {
        return files;
    }
    const byId = new Map(files.map((file) => [file.id, file]));
    const ordered: EnteFile[] = [];
    const seen = new Set<number>();
    for (const id of orderIds) {
        const file = byId.get(id);
        if (!file) {
            continue;
        }
        ordered.push(file);
        seen.add(id);
    }
    for (const file of files) {
        if (!seen.has(file.id)) {
            ordered.push(file);
        }
    }
    return ordered;
};

export interface MediaDisplayPipelineOptions {
    libraryFiles: EnteFile[];
    tagFilter: TagFilterSelection;
    /** Filter used by tag-fit sort and nearness context. */
    tagFilterForFitSort?: TagFilterSelection;
    /** When set, tagFilter narrows this set instead of the full library. */
    filterWithinFiles?: EnteFile[];
    /** Universe for nearness seed lookup. */
    seedWithinFiles?: EnteFile[];
    favoriteFileIds: Set<number>;
    initialLoadDone?: boolean;
    /** Clear nearness when the view unmounts (gallery / album view). */
    clearNearnessOnUnmount?: boolean;
}

export interface MediaDisplayPipelineResult {
    filteredFiles: EnteFile[];
    displayFiles: EnteFile[];
    matchCount: number;
}

/**
 * Shared filter cache, session sorts, and shuffle pipeline for gallery and albums.
 */
export function useMediaDisplayPipeline({
    libraryFiles,
    tagFilter,
    tagFilterForFitSort,
    filterWithinFiles,
    seedWithinFiles,
    favoriteFileIds,
    initialLoadDone = true,
    clearNearnessOnUnmount = false,
}: MediaDisplayPipelineOptions): MediaDisplayPipelineResult {
    const fitSortFilter = tagFilterForFitSort ?? tagFilter;
    const fileIdsByTag = useTagStore((s) => s.fileIdsByTag);
    const includeInEffectsPresenceByName = useTagStore(
        (s) => s.typeConfig.includeInEffectsPresenceByName,
    );
    const tagTypeByName = useTagStore((s) => s.typeConfig.tagTypeByName);
    const lastTagTouchFileIds = useTagStore((s) => s.lastTagTouchFileIds);

    const reconcileMediaShuffle = useUIStore((s) => s.reconcileMediaShuffle);
    const ordering = useUIStore((s) => s.ordering);
    const setOrdering = useUIStore((s) => s.setOrdering);
    const viewportTargetWidth = useUIStore((s) => s.viewportTargetWidth);
    const viewportTargetHeight = useUIStore((s) => s.viewportTargetHeight);

    const embeddingHydrated = useEmbeddingIndexStore((s) => s.isHydrated);
    const embeddingCount = useEmbeddingIndexStore((s) => s.entries.size);
    const hydrateEmbeddings = useEmbeddingIndexStore((s) => s.ensureHydrated);
    const qualityEntries = useQualityIndexStore((s) => s.entries);
    const qualityHydrated = useQualityIndexStore((s) => s.isHydrated);
    const hydrateQuality = useQualityIndexStore((s) => s.ensureHydrated);

    const nearnessFilter =
        ordering?.kind === "nearness" ? ordering.filter : undefined;
    const nearnessActive =
        nearnessFilter !== undefined && isTagFilterActive(nearnessFilter);
    const imageQualityActive = ordering?.kind === "imageQuality";
    const relativeDirection =
        ordering?.kind === "relative" ? ordering.direction : undefined;
    const relativeSeed =
        ordering?.kind === "relative" ? ordering.seed : undefined;
    const relativeStartFileId =
        ordering?.kind === "relative" ? ordering.startFileId : undefined;
    const textMatchQuery =
        ordering?.kind === "textMatch" ? ordering.query : undefined;
    const tagCategory =
        ordering?.kind === "tagCategoryNearness" ?
            ordering.category :
            undefined;

    const baseFiles = filterWithinFiles ?? libraryFiles;
    const seedFiles = seedWithinFiles ?? filterWithinFiles ?? libraryFiles;

    const filterOptions = useMemo(
        () => ({
            favoriteFileIds,
            includeInEffectsPresenceByName,
            tagTypeByName,
        }),
        [favoriteFileIds, includeInEffectsPresenceByName, tagTypeByName],
    );

    useEffect(() => {
        if (!imageQualityActive || qualityHydrated) {
            return;
        }
        void hydrateQuality();
    }, [hydrateQuality, imageQualityActive, qualityHydrated]);

    useEffect(() => {
        if (
            !imageQualityActive ||
            !qualityHydrated ||
            qualityEntries.size > 0
        ) {
            return;
        }
        toast.message(
            "Run Manage → Settings → Scan image quality to score the library.",
        );
    }, [imageQualityActive, qualityEntries.size, qualityHydrated]);

    const needsEmbeddings =
        ordering?.kind === "tagFilterFit" ||
        (ordering?.kind === "relative" && initialLoadDone) ||
        ordering?.kind === "textMatch" ||
        ordering?.kind === "rotation" ||
        tagCategory !== undefined ||
        nearnessActive;

    useEffect(() => {
        if (!needsEmbeddings || embeddingHydrated) {
            return;
        }
        void hydrateEmbeddings();
    }, [embeddingHydrated, hydrateEmbeddings, needsEmbeddings]);

    const viewerAspect = viewportTargetAspectRatio(
        viewportTargetWidth,
        viewportTargetHeight,
    );

    useEffect(() => {
        if (!nearnessFilter || isTagFilterActive(nearnessFilter)) {
            return;
        }
        setOrdering(undefined);
    }, [nearnessFilter, setOrdering]);

    useEffect(() => {
        if (!clearNearnessOnUnmount) {
            return;
        }
        return (): void => {
            const { ordering: current, setOrdering: clearOrdering } =
                useUIStore.getState();
            if (current?.kind === "nearness") {
                clearOrdering(undefined);
            }
        };
    }, [clearNearnessOnUnmount]);

    const computeVisibleFiles = useCallback((): EnteFile[] => {
        if (!isTagFilterActive(tagFilter)) {
            return baseFiles;
        }
        return filterFilesByTags(
            baseFiles,
            tagFilter,
            useTagStore.getState().fileIdsByTag,
            {
                favoriteFileIds,
                includeInEffectsPresenceByName:
                    useTagStore.getState().typeConfig.includeInEffectsPresenceByName,
                tagTypeByName: useTagStore.getState().typeConfig.tagTypeByName,
            },
        );
    }, [baseFiles, favoriteFileIds, tagFilter]);

    const tagFilterFitActive =
        ordering?.kind === "tagFilterFit" &&
        countTagFilterClauses(fitSortFilter.root) > 0;
    const detectorOrderIds = useDetectorOrder({
        ordering:
            (ordering?.kind === "nearness" && nearnessActive) ||
            ordering?.kind === "tagCategoryNearness" ||
            (ordering?.kind === "tagFilterFit" && tagFilterFitActive) ?
                ordering :
                undefined,
        files: baseFiles,
        seedFiles,
        fitFilter: fitSortFilter,
        getFilteredFiles: computeVisibleFiles,
        isReady: embeddingHydrated && initialLoadDone,
    });

    const [frozenRelativeOrderIds, setFrozenRelativeOrderIds] = useState<
        number[]
    >([]);
    const relativeJobRef = useRef(0);
    const relativeInsufficientToastKeyRef = useRef("");

    useEffect(() => {
        if (
            relativeDirection === undefined ||
            relativeSeed === undefined ||
            !embeddingHydrated
        ) {
            relativeJobRef.current += 1;
            relativeInsufficientToastKeyRef.current = "";
            setFrozenRelativeOrderIds([]);
            return;
        }
        const jobId = relativeJobRef.current + 1;
        relativeJobRef.current = jobId;

        const embeddings = useEmbeddingIndexStore.getState().entries;
        const filtered = computeVisibleFiles();
        const withEmbeddingIds: number[] = [];
        for (const file of filtered) {
            const vector = embeddings.get(file.id);
            if (
                !isEnteVideoFile(file) &&
                vector?.length === KIT_EMBEDDING_DIMS
            ) {
                withEmbeddingIds.push(file.id);
            }
        }

        const applyOrder = (embeddedOrder: number[]): void => {
            if (jobId !== relativeJobRef.current) {
                return;
            }
            const embedded = new Set(embeddedOrder);
            const skipped: number[] = [];
            for (const file of filtered) {
                if (!embedded.has(file.id)) {
                    skipped.push(file.id);
                }
            }
            setFrozenRelativeOrderIds([...embeddedOrder, ...skipped]);
        };

        if (withEmbeddingIds.length < 2) {
            const toastKey = `${relativeDirection}:${withEmbeddingIds.length}:${embeddingCount}`;
            if (relativeInsufficientToastKeyRef.current !== toastKey) {
                relativeInsufficientToastKeyRef.current = toastKey;
                toast.message(
                    "Need at least 2 CLIP-embedded photos in this view. Run Manage → Settings → Scan CLIP embeddings.",
                );
            }
            applyOrder(filtered.map((file) => file.id));
            return;
        }
        relativeInsufficientToastKeyRef.current = "";

        const sortOnMainThread = (): void => {
            if (jobId !== relativeJobRef.current) {
                return;
            }
            applyOrder(
                sortFilesByRelative(
                    filtered,
                    relativeDirection,
                    embeddings,
                    relativeSeed,
                    relativeStartFileId,
                ).map((file) => file.id),
            );
        };

        // The snake is O(n² · dims): large views sort only in the worker so the
        // gallery does not freeze; the main thread is the fallback.
        if (withEmbeddingIds.length < 400) {
            sortOnMainThread();
            return;
        }
        // Large views take seconds to minutes: show the head of the chain as
        // it grows, with a toast until the full order lands.
        const toastId = toast.loading("Sorting by similarity…");
        const packed = packEmbeddings(withEmbeddingIds, embeddings);
        void sortRelativeIdsInWorker(
            withEmbeddingIds,
            packed,
            relativeDirection,
            relativeSeed,
            relativeStartFileId,
            applyOrder,
        )
            .then(applyOrder)
            .catch(sortOnMainThread)
            .finally(() => toast.dismiss(toastId));
        return (): void => {
            // Invalidate first so the cancelled job's rejection is ignored.
            relativeJobRef.current += 1;
            cancelRelativeSortInWorker();
            toast.dismiss(toastId);
        };
        // Omit computeVisibleFiles: stamp/library patches must not rebuild the
        // snake; New start / mode / tip / embedding hydrate are the triggers.
        // eslint-disable-next-line react-hooks/exhaustive-deps -- snapshot on apply
    }, [
        embeddingCount,
        embeddingHydrated,
        relativeDirection,
        relativeSeed,
        relativeStartFileId,
    ]);

    const [frozenTextMatchOrderIds, setFrozenTextMatchOrderIds] = useState<
        number[]
    >([]);
    const textMatchJobRef = useRef(0);
    const textMatchVectorRef = useRef<
        { query: string; vector: Float32Array } | undefined
    >(undefined);

    useEffect(() => {
        if (textMatchQuery === undefined || !embeddingHydrated) {
            textMatchJobRef.current += 1;
            textMatchVectorRef.current = undefined;
            setFrozenTextMatchOrderIds([]);
            return;
        }
        const jobId = textMatchJobRef.current + 1;
        textMatchJobRef.current = jobId;
        // Re-rank with the same vector when only the embedding count changed
        // (a scan is running); embed the query only when it is new.
        const cached = textMatchVectorRef.current?.query === textMatchQuery ?
            textMatchVectorRef.current.vector :
            undefined;
        const toastId = cached ?
            undefined :
            toast.loading("Matching description…");
        const dismissToast = (): void => {
            if (toastId !== undefined) {
                toast.dismiss(toastId);
            }
        };
        (cached ?
            Promise.resolve(cached) :
            embedTextInWorker(photoTextPrompt([textMatchQuery])))
            .then((vector) => {
                textMatchVectorRef.current = { query: textMatchQuery, vector };
                if (jobId === textMatchJobRef.current) {
                    setFrozenTextMatchOrderIds(
                        rankFileIdsByText(
                            computeVisibleFiles(),
                            vector,
                            useEmbeddingIndexStore.getState().entries,
                        ),
                    );
                }
            })
            .catch((error: unknown) => {
                if (jobId === textMatchJobRef.current) {
                    console.warn("Text search unavailable", error);
                    toast.error("Could not run text search");
                }
            })
            .finally(dismissToast);
        return (): void => {
            textMatchJobRef.current += 1;
            dismissToast();
        };
        // Omit computeVisibleFiles: stamp/library patches must not reorder;
        // a new query / embedding hydrate are the triggers.
        // eslint-disable-next-line react-hooks/exhaustive-deps -- snapshot on apply
    }, [embeddingCount, embeddingHydrated, textMatchQuery]);

    const filteredFilesCacheRef = useRef<EnteFile[]>([]);
    const filterBasisRef = useRef<{
        tagFilter: TagFilterSelection;
        favoriteFileIds: Set<number>;
        includeInEffectsPresenceByName: ReadonlyMap<string, boolean> | undefined;
        tagTypeByName: ReadonlyMap<string, string> | undefined;
        baseFilesKey: string;
    } | undefined>(undefined);
    const baseFilesKey = useMemo(
        () => baseFiles.map((file) => file.id).join(","),
        [baseFiles],
    );

    const filteredFiles = useMemo(() => {
        if (!isTagFilterActive(tagFilter)) {
            filteredFilesCacheRef.current = baseFiles;
            filterBasisRef.current = {
                tagFilter,
                favoriteFileIds,
                includeInEffectsPresenceByName,
                tagTypeByName,
                baseFilesKey,
            };
            return baseFiles;
        }
        const basis = filterBasisRef.current;
        const filterUnchanged =
            basis?.tagFilter === tagFilter &&
            basis.favoriteFileIds === favoriteFileIds &&
            basis.includeInEffectsPresenceByName ===
                includeInEffectsPresenceByName &&
            basis.tagTypeByName === tagTypeByName &&
            basis.baseFilesKey === baseFilesKey;
        const touchIds = lastTagTouchFileIds;
        if (
            filterUnchanged &&
            touchIds?.length === 1 &&
            filteredFilesCacheRef.current.length
        ) {
            const patched = patchFilteredFilesForTagTouch(
                filteredFilesCacheRef.current,
                baseFiles,
                touchIds[0]!,
                tagFilter,
                fileIdsByTag,
                filterOptions,
            );
            if (patched) {
                filteredFilesCacheRef.current = patched;
                return patched;
            }
        }
        const next = filterFilesByTags(
            baseFiles,
            tagFilter,
            fileIdsByTag,
            filterOptions,
        );
        filteredFilesCacheRef.current = next;
        filterBasisRef.current = {
            tagFilter,
            favoriteFileIds,
            includeInEffectsPresenceByName,
            tagTypeByName,
            baseFilesKey,
        };
        return next;
    }, [
        baseFiles,
        baseFilesKey,
        favoriteFileIds,
        fileIdsByTag,
        filterOptions,
        includeInEffectsPresenceByName,
        tagTypeByName,
        lastTagTouchFileIds,
        tagFilter,
    ]);

    const isShuffled = ordering?.kind === "shuffled";

    useEffect(() => {
        if (!isShuffled) {
            return;
        }
        reconcileMediaShuffle(filteredFiles.map((file) => file.id));
    }, [filteredFiles, isShuffled, reconcileMediaShuffle]);

    // Kept while the same sort and filter stay applied; picking a sort again
    // recomputes it.
    const computedOrderCacheRef = useRef<{
        kind: string;
        ordering: typeof ordering;
        tagFilter: TagFilterSelection;
        ids: number[];
    }>({ kind: "", ordering, tagFilter, ids: [] });

    const displayFiles = useMemo(() => {
        const reuseComputedOrder = (
            kind: string,
            compute: () => EnteFile[],
        ): EnteFile[] => {
            const cache = computedOrderCacheRef.current;
            if (
                cache.kind === kind &&
                cache.ordering === ordering &&
                cache.tagFilter === tagFilter &&
                cache.ids.length > 0
            ) {
                return reconcileFrozenFileOrder(filteredFiles, cache.ids);
            }
            const sorted = compute();
            computedOrderCacheRef.current = {
                kind,
                ordering,
                tagFilter,
                ids: sorted.map((file) => file.id),
            };
            return sorted;
        };

        switch (ordering?.kind) {
            case "nearness":
            case "tagCategoryNearness":
            case "tagFilterFit":
                return reconcileFrozenFileOrder(filteredFiles, detectorOrderIds);
            case "relative":
                return reconcileFrozenFileOrder(
                    filteredFiles,
                    frozenRelativeOrderIds,
                );
            case "textMatch":
                return reconcileFrozenFileOrder(
                    filteredFiles,
                    frozenTextMatchOrderIds,
                );
            case "imageSize": {
                const { direction } = ordering;
                return reuseComputedOrder(`size:${direction}`, () =>
                    sortFilesByScore(
                        filteredFiles,
                        filePixelArea,
                        direction === "smallest",
                        false,
                    ));
            }
            case "imageQuality": {
                const { direction } = ordering;
                return reuseComputedOrder(
                    `quality:${direction}:${qualityHydrated ? "1" : "0"}:${qualityEntries.size}`,
                    () =>
                        sortFilesByImageQuality(
                            filteredFiles,
                            direction,
                            qualityEntries,
                        ),
                );
            }
            case "rotation":
                return reuseComputedOrder(
                    `rotation:${embeddingHydrated ? "1" : "0"}:${embeddingCount}`,
                    () =>
                        sortFilesByRotationLikelihood(
                            filteredFiles,
                            useEmbeddingIndexStore.getState().entries,
                        ),
                );
            case "uploadedAt": {
                const { direction } = ordering;
                return reuseComputedOrder(`uploaded:${direction}`, () =>
                    sortFilesByScore(
                        filteredFiles,
                        fileUploadSortTime,
                        direction === "oldest",
                        false,
                    ));
            }
            case "tagsUpdated": {
                const { direction } = ordering;
                return reuseComputedOrder(`tagsUpdated:${direction}`, () =>
                    sortFilesByScore(
                        filteredFiles,
                        tagsUpdatedTime,
                        direction === "oldest",
                        true,
                    ));
            }
            case "viewportFit": {
                const { direction } = ordering;
                return reuseComputedOrder(
                    `viewport:${direction}:${viewportTargetWidth}x${viewportTargetHeight}`,
                    () =>
                        sortFilesByViewportFit(
                            filteredFiles,
                            direction,
                            viewerAspect,
                        ),
                );
            }
            case "shuffled": {
                const orderedIds = reconcileShuffledIds(
                    filteredFiles.map((file) => file.id),
                    ordering.seed,
                    ordering.fileIds.length > 0 ? ordering.fileIds : undefined,
                );
                const byId = new Map(
                    filteredFiles.map((file) => [file.id, file]),
                );
                const ordered: EnteFile[] = [];
                for (const id of orderedIds) {
                    const file = byId.get(id);
                    if (file) {
                        ordered.push(file);
                    }
                }
                return ordered;
            }
            default:
                return filteredFiles;
        }
    }, [
        detectorOrderIds,
        embeddingCount,
        embeddingHydrated,
        filteredFiles,
        frozenRelativeOrderIds,
        frozenTextMatchOrderIds,
        ordering,
        qualityEntries,
        qualityHydrated,
        tagFilter,
        viewportTargetHeight,
        viewportTargetWidth,
        viewerAspect,
    ]);

    // A new filter drops active batch tools; stamp mode survives it.
    const selectionFilterRef = useRef(tagFilter);
    useEffect(() => {
        if (selectionFilterRef.current === tagFilter) {
            return;
        }
        selectionFilterRef.current = tagFilter;
        const { mode, setMode } = useSelectionStore.getState();
        if (mode !== "none" && mode !== "stamp") {
            setMode("none");
        }
    }, [tagFilter]);

    return {
        filteredFiles,
        displayFiles,
        matchCount: filteredFiles.length,
    };
}
