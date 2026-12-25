import { useState, type JSX } from "react";
import { useRouter } from "next/router";
import { ListTodo, Pencil, Plus } from "lucide-react";
import { MediaJobEditor } from "@/components/manage/MediaJobEditor";
import { MediaListCard } from "@/components/MediaListCard";
import { Button } from "@/components/ui/button";
import {
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyTitle,
} from "@/components/ui/empty";
import { useLibraryFiles } from "@/hooks/use-library-files";
import { useMediaJobs, useRemainingJobFiles } from "@/hooks/use-media-jobs";
import { useMediaJobStore } from "@/stores/media-job-store";

/** List of tagging jobs: tap one to work on it in the gallery, or edit it. */
export function ManageJobsPanel(): JSX.Element {
    const router = useRouter();
    const openJob = useMediaJobStore((s) => s.openJob);
    const libraryFiles = useLibraryFiles();
    const jobs = useMediaJobs();
    const remainingByJobId = useRemainingJobFiles(jobs, libraryFiles);
    /** Job id being edited, or `"new"`. */
    const [editing, setEditing] = useState<string>();

    const editedJob = jobs.find((job) => job.id === editing);
    if (editing === "new" || editedJob) {
        return (
            <MediaJobEditor
                key={editing}
                job={editedJob}
                libraryFiles={libraryFiles}
                onClose={() => setEditing(undefined)}
            />
        );
    }

    const createButton = (
        <Button type="button" onClick={() => setEditing("new")}>
            <Plus />
            Create job
        </Button>
    );

    if (jobs.length === 0) {
        return (
            <Empty className="flex-1 border-0 px-4">
                <EmptyHeader>
                    <EmptyTitle>No jobs yet</EmptyTitle>
                    <EmptyDescription>
                        A job splits part of your library into small batches to
                        tag, and remembers what you have already been through.
                    </EmptyDescription>
                </EmptyHeader>
                {createButton}
            </Empty>
        );
    }

    return (
        <div className="flex flex-col gap-3 px-4 py-4">
            {jobs.map((job) => {
                const remainingCount = remainingByJobId.get(job.id)?.length ?? 0;
                return (
                    <MediaListCard
                        key={job.id}
                        className="cursor-pointer gap-0 py-0 transition-colors hover:bg-muted/40"
                        name={job.name}
                        badge={remainingCount}
                        subtitle={
                            <p className="text-xs text-muted-foreground">
                                {job.batchFileIds.length > 0 ?
                                    `Batch of ${job.batchFileIds.length} in progress` :
                                    remainingCount > 0 ?
                                        "Ready for the next batch" :
                                        "All caught up"}
                            </p>
                        }
                        leading={
                            <ListTodo className="size-5 shrink-0 text-muted-foreground" />
                        }
                        trailing={
                            <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                className="shrink-0"
                                aria-label={`Edit ${job.name}`}
                                onClick={(event) => {
                                    event.stopPropagation();
                                    setEditing(job.id);
                                }}
                            >
                                <Pencil className="size-4" />
                            </Button>
                        }
                        onClick={() => {
                            openJob(job.id);
                            void router.push("/gallery");
                        }}
                    />
                );
            })}
            {createButton}
        </div>
    );
}
