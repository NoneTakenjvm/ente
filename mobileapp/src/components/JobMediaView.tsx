import { useEffect, useMemo, type JSX } from "react";
import { ChevronRight, CopyCheck, X } from "lucide-react";
import { toast } from "sonner";
import { FilteredMediaView } from "@/components/FilteredMediaView";
import { GalleryToolsMenu } from "@/components/GalleryToolsMenu";
import { PageLoader } from "@/components/PageLoader";
import { Button } from "@/components/ui/button";
import {
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyTitle,
} from "@/components/ui/empty";
import { useLibraryBootstrap } from "@/hooks/use-library-bootstrap";
import { useLibraryFiles } from "@/hooks/use-library-files";
import {
    useChangedJobFileIds,
    useRemainingJobFiles,
} from "@/hooks/use-media-jobs";
import { useStampChangedIds } from "@/hooks/use-stamp-session";
import { plural } from "@/lib/format";
import type { MediaJob } from "@/lib/media-jobs";
import { confirmDiscardToolDrafts } from "@/lib/selection";
import { tagSetsEqual } from "@/lib/tag-presets";
import type { EnteFile } from "ente-media/file";
import { useMediaJobStore } from "@/stores/media-job-store";
import { useSelectionStore } from "@/stores/selection-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useTagSpeedStore } from "@/stores/tag-speed-store";
import { useUIStore } from "@/stores/ui-store";

/** Drop the active tool with its drafts; the stamp tool carries over to the next batch. */
const exitBatchTools = (): void => {
    const { mode, setMode } = useSelectionStore.getState();
    if (mode !== "none" && mode !== "stamp") {
        setMode("none");
    }
};

/** Turn the stamp tool on with `tags`, on the Kit tab when they form a kit. */
const enableStamp = (tags: string[]): void => {
    const isKit = useTagSpeedStore
        .getState()
        .presets.some((preset) => tagSetsEqual(tags, preset.tags));
    const { setStampPickMode, setStampTags, setMode } =
        useSelectionStore.getState();
    setStampPickMode(isKit ? "kit" : "tag");
    setStampTags(tags);
    setMode("stamp");
};

/**
 * Gallery body while a job is open: the current batch with the gallery tools,
 * edited files marked, and buttons above and below it that finish the batch and
 * bring up the next one.
 */
export function JobMediaView({ job }: { job: MediaJob }): JSX.Element {
    const initialLoadDone = useLibraryBootstrap();
    const libraryFiles = useLibraryFiles();
    const batchSize = useSettingsStore((s) => s.jobBatchSize);
    const startNextBatch = useMediaJobStore((s) => s.startNextBatch);
    const restoreBatch = useMediaJobStore((s) => s.restoreBatch);
    const closeJob = useMediaJobStore((s) => s.closeJob);
    const selectAll = useSelectionStore((s) => s.selectAll);
    const requestGridFocus = useUIStore((s) => s.requestGridFocus);

    const { batchFileIds } = job;
    const batchFiles = useMemo((): EnteFile[] => {
        const batchIds = new Set(batchFileIds);
        const byId = new Map(
            libraryFiles
                .filter((file) => batchIds.has(file.id))
                .map((file) => [file.id, file]),
        );
        return batchFileIds
            .map((id) => byId.get(id))
            .filter((file) => file !== undefined);
    }, [batchFileIds, libraryFiles]);

    const changedIds = useChangedJobFileIds(job, batchFiles);
    const stampChanged = useStampChangedIds();
    const changedCount = batchFiles.filter(
        (file) => changedIds.has(file.id) || stampChanged.has(file.id),
    ).length;

    const jobs = useMemo(() => [job], [job]);
    const remaining = useRemainingJobFiles(jobs, libraryFiles).get(job.id) ?? [];
    const batchOpen = batchFileIds.length > 0;

    // Once per visit, when a batch is first on screen; closing the stamp tool
    // is not undone by the following batches. Keyed by content so a synced copy
    // of the job does not turn it back on.
    const stampKey = job.stampTags?.join("\n") ?? "";
    useEffect(() => {
        if (batchOpen && stampKey) {
            enableStamp(stampKey.split("\n"));
        }
    }, [batchOpen, stampKey]);

    const handleNextBatch = (): void => {
        if (!confirmDiscardToolDrafts()) {
            return;
        }
        exitBatchTools();
        const nextFileIds = remaining.slice(0, batchSize).map((file) => file.id);
        startNextBatch(job.id, nextFileIds);
        if (nextFileIds[0] !== undefined) {
            requestGridFocus(nextFileIds[0]);
        }
        if (batchOpen) {
            toast.success("Batch done", {
                action: {
                    label: "Undo",
                    onClick: () => {
                        if (confirmDiscardToolDrafts()) {
                            exitBatchTools();
                            restoreBatch(job.id, batchFileIds);
                        }
                    },
                },
            });
        }
    };

    const handleClose = (): void => {
        if (confirmDiscardToolDrafts()) {
            closeJob();
        }
    };

    const remainingLabel = initialLoadDone ?
        `${remaining.length.toLocaleString()} left` :
        "syncing…";

    return (
        <>
            <div className="flex items-center gap-2 border-b border-border/60 px-4 py-3">
                <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{job.name}</p>
                    <p className="truncate text-xs text-muted-foreground">
                        {[
                            batchOpen && `${batchFiles.length} in batch`,
                            changedCount > 0 && `${changedCount} changed`,
                            remainingLabel,
                        ]
                            .filter(Boolean)
                            .join(" · ")}
                    </p>
                </div>
                {batchOpen ? (
                    <Button
                        type="button"
                        variant="outline"
                        size="icon-sm"
                        aria-label="Select the whole batch"
                        title="Select all"
                        disabled={batchFiles.length === 0}
                        onClick={() => {
                            if (confirmDiscardToolDrafts()) {
                                selectAll(batchFiles.map((file) => file.id));
                            }
                        }}
                    >
                        <CopyCheck />
                    </Button>
                ) : null}
                <GalleryToolsMenu />
                {batchOpen ? (
                    <Button
                        type="button"
                        size="sm"
                        // Until the first sync, `remaining` can be out of date.
                        disabled={!initialLoadDone}
                        onClick={handleNextBatch}
                    >
                        {remaining.length > 0 ? "Next" : "Finish"}
                        <ChevronRight />
                    </Button>
                ) : null}
                <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Close job"
                    title="Close job"
                    onClick={handleClose}
                >
                    <X />
                </Button>
            </div>
            {batchOpen ? (
                <FilteredMediaView
                    files={batchFiles}
                    loading={!initialLoadDone}
                    changedIds={changedIds}
                    footer={
                        <Button
                            type="button"
                            // As above: wait for the first sync.
                            disabled={!initialLoadDone}
                            onClick={handleNextBatch}
                        >
                            {remaining.length > 0 ? "Next batch" : "Finish"}
                            <ChevronRight />
                        </Button>
                    }
                />
            ) : !initialLoadDone ? (
                <PageLoader message="Loading your library…" />
            ) : (
                <Empty className="flex-1 border-0">
                    <EmptyHeader>
                        <EmptyTitle>
                            {remaining.length > 0 ?
                                `${plural(remaining.length, "item")} to go through` :
                                "All caught up"}
                        </EmptyTitle>
                        <EmptyDescription>
                            {remaining.length > 0 ?
                                "Each batch stays here until you move on, so you can stop at any time." :
                                "New media that matches this job's filters will show up here."}
                        </EmptyDescription>
                    </EmptyHeader>
                    {remaining.length > 0 ? (
                        <Button type="button" onClick={handleNextBatch}>
                            Start batch of{" "}
                            {Math.min(batchSize, remaining.length)}
                        </Button>
                    ) : null}
                </Empty>
            )}
        </>
    );
}
