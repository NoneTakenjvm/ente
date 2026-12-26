import {
    useEffect,
    useMemo,
    useRef,
    useState,
    type JSX,
} from "react";
import { toast } from "sonner";
import { DedupGroupReview } from "@/components/manage/DedupGroupReview";
import { Button } from "@/components/ui/button";
import { JobControls } from "@/components/manage/JobControls";
import { Field, FieldLabel } from "@/components/ui/field";
import { Progress } from "@/components/ui/progress";
import { Slider } from "@/components/ui/slider";
import { SimilarScopeControls } from "@/components/manage/SimilarScopeControls";
import { useJob } from "@/hooks/use-job";
import { errorMessage } from "@/lib/format";
import { countIndexedFiles, eligibleImageFiles, jobPercent } from "@/lib/job-utils";
import { packEmbeddings } from "@/lib/relative-sort";
import {
    defaultSimilarityThreshold,
    similarCandidateFiles,
    similarityGroupsFromIds,
    similarityGroupToSelection,
} from "@/lib/similarity-groups";
import {
    cancelSimilarPairsInWorker,
    findSimilarPairsInWorker,
    runThumbnailAnalysisJob,
    terminatePhashWorker,
} from "@/lib/similarity-job";
import {
    CLIP_SCORE_SLIDER_MAX,
    CLIP_SCORE_SLIDER_MIN,
    clampClipScoreThreshold,
    exemptPairKey,
    groupClipPairs,
    type ClipPairs,
} from "@/lib/similarity-clip";
import {
    recentScopeLabel,
    similarScopeFiles,
    type SimilarScope,
} from "@/lib/similarity-scope";
import type { DedupGroupItem, DedupGroupSelection } from "@/lib/dedup-prune";
import { persistSimilarExemptions } from "@/lib/similar-exemptions";
import { useEmbeddingIndexStore } from "@/stores/embedding-index-store";
import { useFavoritesStore } from "@/stores/favorites-store";
import { useLibraryStore } from "@/stores/library-store";
import { usePhashIndexStore } from "@/stores/phash-index-store";
import { useQualityIndexStore } from "@/stores/quality-index-store";
import { useSessionStore } from "@/stores/session-store";
import { useSimilarExemptionStore } from "@/stores/similar-exemption-store";

interface ManageSimilarPanelProps {
    showLoader: boolean;
}

type ScanProgress = {
    completed: number;
    total: number;
};

/**
 * CLIP similar-photo pairs: compare each searched photo (the whole library,
 * the latest uploads or a hand-picked set) with every CLIP vector once, then
 * pair each photo with its closest match at the slider threshold (no rescan
 * when it moves).
 */
export function ManageSimilarPanel({
    showLoader,
}: ManageSimilarPanelProps): JSX.Element {
    const userId = useSessionStore((s) => s.userID) ?? 0;
    const allFiles = useLibraryStore((s) => s.allFiles);
    const collections = useLibraryStore((s) => s.collections);

    const phashEntries = usePhashIndexStore((s) => s.entries);
    const phashHydrated = usePhashIndexStore((s) => s.isHydrated);
    const setPhashEntries = usePhashIndexStore((s) => s.setEntries);
    const embeddingEntries = useEmbeddingIndexStore((s) => s.entries);
    const qualityById = useQualityIndexStore((s) => s.entries);
    const qualityHydrated = useQualityIndexStore((s) => s.isHydrated);
    const setQualityEntries = useQualityIndexStore((s) => s.setEntries);
    const favoriteFileIds = useFavoritesStore((s) => s.favoriteFileIds);

    const exemptions = useSimilarExemptionStore((s) => s.entries);
    const hydrateExemptions = useSimilarExemptionStore((s) => s.ensureHydrated);
    const setExemptions = useSimilarExemptionStore((s) => s.setEntries);

    const phashJob = useJob();

    const [threshold, setThreshold] = useState(
        () => clampClipScoreThreshold(defaultSimilarityThreshold),
    );
    // The slider updates live while dragging; grouping only recomputes after
    // the user pauses, not on every tick.
    const [debouncedThreshold, setDebouncedThreshold] = useState(
        () => clampClipScoreThreshold(defaultSimilarityThreshold),
    );
    const thresholdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const [scanError, setScanError] = useState<string | undefined>();
    /** Every pair within the slider ceiling from the last finished scan. */
    const [pairs, setPairs] = useState<ClipPairs | undefined>();
    const [scope, setScope] = useState<SimilarScope>({ kind: "library" });
    const [pickedIds, setPickedIds] = useState<Set<number>>(new Set());
    const [similarBusy, setSimilarBusy] = useState<boolean>(false);
    const [similarProgress, setSimilarProgress] = useState<
        ScanProgress | undefined
    >(undefined);
    /** Bumped per scan and on cancel, so a superseded scan's replies are ignored. */
    const scanRun = useRef(0);

    useEffect(() => {
        return (): void => {
            if (thresholdTimer.current) {
                clearTimeout(thresholdTimer.current);
            }
            scanRun.current += 1;
            cancelSimilarPairsInWorker();
            terminatePhashWorker();
        };
    }, []);

    useEffect(() => {
        void hydrateExemptions();
    }, [hydrateExemptions]);

    const candidateFiles = useMemo(
        () =>
            similarCandidateFiles(
                allFiles,
                embeddingEntries,
                collections,
                userId,
            ),
        [allFiles, embeddingEntries, collections, userId],
    );

    const scopeFiles = useMemo(
        () => similarScopeFiles(scope, candidateFiles, pickedIds),
        [scope, candidateFiles, pickedIds],
    );

    // Files deleted or archived since the scan drop out of their pairs.
    const similarGroups = useMemo(() => {
        if (!pairs) {
            return [];
        }
        const filesById = new Map(
            candidateFiles.map((file) => [file.id, file]),
        );
        return similarityGroupsFromIds(
            groupClipPairs(
                pairs,
                debouncedThreshold,
                (fileId) => filesById.has(fileId),
                exemptions,
            ),
            filesById,
            collections,
            userId,
        );
    }, [
        pairs,
        candidateFiles,
        debouncedThreshold,
        exemptions,
        collections,
        userId,
    ]);

    /** Each scanned pair's score, by {@link exemptPairKey}. */
    const pairScores = useMemo(() => {
        const scores = new Map<string, number>();
        pairs?.scores.forEach((score, i) => {
            scores.set(
                exemptPairKey(pairs.leftIds[i]!, pairs.rightIds[i]!),
                score,
            );
        });
        return scores;
    }, [pairs]);

    const handleFindSimilar = (): void => {
        scanRun.current += 1;
        const run = scanRun.current;
        // Searched photos come first; the worker compares each with every row.
        const searchedIds = new Set(scopeFiles.map((file) => file.id));
        const fileIds = [
            ...searchedIds,
            ...candidateFiles
                .map((file) => file.id)
                .filter((fileId) => !searchedIds.has(fileId)),
        ];
        setScanError(undefined);
        setPairs(undefined);
        setSimilarBusy(true);
        setSimilarProgress({ completed: 0, total: searchedIds.size });
        findSimilarPairsInWorker(
            fileIds,
            packEmbeddings(fileIds, embeddingEntries),
            searchedIds.size,
            (completed, total) => {
                if (scanRun.current === run) {
                    setSimilarProgress({ completed, total });
                }
            },
        )
            .then((found) => {
                if (scanRun.current === run) {
                    setPairs(found);
                }
            })
            .catch((scanFailure: unknown) => {
                if (scanRun.current === run) {
                    setScanError(
                        errorMessage(scanFailure, "Similar-photo scan failed"),
                    );
                }
            })
            .finally(() => {
                if (scanRun.current === run) {
                    setSimilarBusy(false);
                    setSimilarProgress(undefined);
                }
            });
    };

    /** Stop flagging this pair, saving the exemption so it holds across scans. */
    const handleExemptPair = async (
        group: DedupGroupSelection,
    ): Promise<void> => {
        const [first, second] = group.items;
        if (!first || !second) {
            return;
        }
        try {
            // Load saved exemptions first so this write can't drop them.
            await hydrateExemptions();
            const next = new Set(useSimilarExemptionStore.getState().entries);
            next.add(exemptPairKey(first.file.id, second.file.id));
            setExemptions(next);
            await persistSimilarExemptions(next);
        } catch (error: unknown) {
            toast.error(errorMessage(error, "Could not save the exemption"));
        }
    };

    const handleCancelFind = (): void => {
        scanRun.current += 1;
        cancelSimilarPairsInWorker();
        setSimilarBusy(false);
        setSimilarProgress(undefined);
    };

    const groups = useMemo(
        () =>
            similarGroups.map((group) =>
                similarityGroupToSelection(group, false, {
                    favoriteFileIds,
                    qualityById,
                })),
        [similarGroups, favoriteFileIds, qualityById],
    );

    const eligibleFiles = useMemo(
        () => eligibleImageFiles(allFiles, userId),
        [allFiles, userId],
    );
    const eligibleCount = eligibleFiles.length;
    const phashIndexedCount = useMemo(
        () => countIndexedFiles(eligibleFiles, phashEntries),
        [eligibleFiles, phashEntries],
    );
    const clipCount = candidateFiles.length;

    const handleStartPhashJob = (): void => {
        phashJob.start(
            (signal, onProgress) =>
                runThumbnailAnalysisJob({
                    files: allFiles,
                    userId,
                    phashEntries: new Map(phashEntries),
                    qualityEntries: qualityById,
                    signal,
                    onProgress: (current, total) => {
                        onProgress({ current, total });
                    },
                }),
            {
                onFinish: (result) => {
                    setPhashEntries(result.phashEntries);
                    setQualityEntries(result.qualityEntries);
                },
            },
        );
    };

    const similarProgressPercent = similarProgress ?
        jobPercent(similarProgress.completed, similarProgress.total) :
        0;

    const emptyTitle =
        similarBusy ?
            "Finding similar photos…" :
            clipCount < 2 ?
                "Scan CLIP embeddings" :
                !pairs ?
                    "Ready when you are" :
                    "No similar pairs";

    const emptyDescription =
        similarBusy ?
            "Comparing CLIP embeddings." :
            clipCount < 2 ?
                "Run the CLIP scan in Settings, then tap Find similar." :
                scopeFiles.length === 0 ?
                    "No photos in this scope. Widen it under Scope." :
                    !pairs ?
                        "Tap Find similar to compare CLIP embeddings." :
                        "No similar pairs at this distance. Drag the slider right to loosen it.";

    return (
        <DedupGroupReview
            groups={groups}
            setupLabel={`Scope · ${scopeSummary(scope, pickedIds.size)}`}
            groupNoun="similar pair"
            toolbar={
                <>
                    <div className="flex gap-2">
                        <Button
                            type="button"
                            className="flex-1"
                            variant="default"
                            onClick={handleFindSimilar}
                            disabled={similarBusy || clipCount < 2 || scopeFiles.length === 0}
                        >
                            {pairs && !similarBusy ?
                                `Find again (${scopeFiles.length})` :
                                `Find similar (${scopeFiles.length})`}
                        </Button>
                        {similarBusy ? (
                            <Button
                                type="button"
                                variant="outline"
                                onClick={handleCancelFind}
                            >
                                Cancel
                            </Button>
                        ) : null}
                    </div>
                    <Field>
                        <FieldLabel htmlFor="similarity-threshold">
                            Max distance {threshold}%
                        </FieldLabel>
                        <Slider
                            id="similarity-threshold"
                            min={CLIP_SCORE_SLIDER_MIN}
                            max={CLIP_SCORE_SLIDER_MAX}
                            step={1}
                            value={[threshold]}
                            onValueChange={(value) => {
                                const next = Array.isArray(value) ? value[0] : value;
                                if (next !== undefined) {
                                    const clamped =
                                        clampClipScoreThreshold(next);
                                    setThreshold(clamped);
                                    if (thresholdTimer.current) {
                                        clearTimeout(thresholdTimer.current);
                                    }
                                    thresholdTimer.current = setTimeout(() => {
                                        setDebouncedThreshold(clamped);
                                    }, 300);
                                }
                            }}
                        />
                        <div className="flex justify-between text-xs text-muted-foreground">
                            <span>Near-identical</span>
                            <span>Loosely similar</span>
                        </div>
                    </Field>
                    {similarBusy && similarProgress ? (
                        <div className="flex flex-col gap-1">
                            <Progress
                                value={similarProgressPercent}
                                className="h-1"
                            />
                            <span className="text-xs text-muted-foreground">
                                Comparing photos {similarProgress.completed} /{" "}
                                {similarProgress.total}
                            </span>
                        </div>
                    ) : null}
                </>
            }
            scanError={scanError}
            showLoader={showLoader}
            emptyTitle={emptyTitle}
            emptyDescription={emptyDescription}
            onExemptGroup={(group) => {
                void handleExemptPair(group);
            }}
            groupSubtitle={(group) =>
                pairDistanceLabel(group.items, pairScores)}
        >
            {() => (
                <>
                    <JobControls
                        status={phashJob.status}
                        progress={phashJob.progress}
                        startLabel="Scan library"
                        resumeLabel="Resume scan"
                        complete={
                            phashIndexedCount >= eligibleCount &&
                            eligibleCount > 0
                        }
                        disabled={
                            !phashHydrated ||
                            !qualityHydrated ||
                            phashIndexedCount >= eligibleCount
                        }
                        size="sm"
                        variant="default"
                        onStart={handleStartPhashJob}
                        onPause={phashJob.pause}
                    />
                    <SimilarScopeControls
                        scope={scope}
                        onScopeChange={setScope}
                        pickedIds={pickedIds}
                        onPickedIdsChange={setPickedIds}
                        candidates={candidateFiles}
                        scopeSize={scopeFiles.length}
                        disabled={similarBusy}
                    />
                    <p className="text-xs text-muted-foreground">
                        CLIP {clipCount} / {eligibleCount} images · quality{" "}
                        {phashIndexedCount} / {eligibleCount}. Similar pairs
                        each photo with its closest CLIP match; Scan library
                        scores quality so the best copy is kept. A distance of
                        100% is how far a photo usually is from its 20 closest
                        photos.
                    </p>
                </>
            )}
        </DedupGroupReview>
    );
}

/** What the scope searches, for the folded setup header. */
const scopeSummary = (scope: SimilarScope, pickedCount: number): string => {
    switch (scope.kind) {
        case "library":
            return "Whole library";
        case "uploadedWithin":
        case "latest":
            return recentScopeLabel(scope);
        case "picked":
            return `${pickedCount} picked`;
    }
};

/** The pair's score on the slider's scale, e.g. "Distance 12%". */
const pairDistanceLabel = (
    items: readonly DedupGroupItem[],
    pairScores: ReadonlyMap<string, number>,
): string => {
    const [first, second] = items;
    const score = pairScores.get(
        exemptPairKey(first!.file.id, second!.file.id),
    );
    return `Distance ${score}%`;
};
