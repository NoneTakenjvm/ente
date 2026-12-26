import { useMemo, useState, type FormEvent, type JSX } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { TagFilterEditor } from "@/components/TagFilterEditor";
import { TagPickerSheet } from "@/components/TagPickerSheet";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { useScopeCounts } from "@/hooks/use-scope-counts";
import { useTagFilterDraft } from "@/hooks/use-tag-filter-draft";
import type { MediaJob } from "@/lib/media-jobs";
import { hydrateTagFilter } from "@/lib/query-albums";
import { emptyTagFilter, filterFilesByTags } from "@/lib/tag-filter";
import { useFavoritesStore } from "@/stores/favorites-store";
import { useMediaJobStore } from "@/stores/media-job-store";
import { useTagSpeedStore } from "@/stores/tag-speed-store";
import { useTagStore } from "@/stores/tag-store";
import type { EnteFile } from "ente-media/file";

interface MediaJobEditorProps {
    /** The job to edit; `undefined` creates one. */
    job: MediaJob | undefined;
    libraryFiles: EnteFile[];
    onClose: () => void;
}

/** Name, filter and default stamp form for creating, editing or deleting a job. */
export function MediaJobEditor({
    job,
    libraryFiles,
    onClose,
}: MediaJobEditorProps): JSX.Element {
    const createJob = useMediaJobStore((s) => s.createJob);
    const editJob = useMediaJobStore((s) => s.editJob);
    const deleteJob = useMediaJobStore((s) => s.deleteJob);
    const favoriteFileIds = useFavoritesStore((s) => s.favoriteFileIds);
    const fileIdsByTag = useTagStore((s) => s.fileIdsByTag);
    const includeInEffectsPresenceByName = useTagStore(
        (s) => s.typeConfig.includeInEffectsPresenceByName,
    );
    const tagTypeByName = useTagStore((s) => s.typeConfig.tagTypeByName);
    const knownTags = useTagStore((s) => s.tags);
    const presets = useTagSpeedStore((s) => s.presets);
    const pinnedTags = useTagSpeedStore((s) => s.pinnedTags);
    const togglePinnedTag = useTagSpeedStore((s) => s.togglePinnedTag);

    const [name, setName] = useState<string>(job?.name ?? "");
    const [initialFilter] = useState(() =>
        job ? hydrateTagFilter(job.query) : emptyTagFilter());
    const { filter, actions } = useTagFilterDraft(initialFilter);
    const [stampTags, setStampTags] = useState<string[]>(job?.stampTags ?? []);
    const [stampSheetOpen, setStampSheetOpen] = useState<boolean>(false);
    const [showDeleteConfirm, setShowDeleteConfirm] = useState<boolean>(false);

    const counts = useScopeCounts(libraryFiles);
    const matchCount = useMemo(
        () =>
            filterFilesByTags(libraryFiles, filter, fileIdsByTag, {
                favoriteFileIds,
                includeInEffectsPresenceByName,
                tagTypeByName,
            }).length,
        [
            favoriteFileIds,
            fileIdsByTag,
            filter,
            includeInEffectsPresenceByName,
            libraryFiles,
            tagTypeByName,
        ],
    );

    const handleSubmit = (event: FormEvent): void => {
        event.preventDefault();
        if (!name.trim()) {
            return;
        }
        if (job) {
            editJob(job.id, name, filter, stampTags);
        } else {
            createJob(name, filter, stampTags);
        }
        onClose();
    };

    return (
        <>
            <form
                className="flex min-h-0 flex-1 flex-col gap-4 px-4 py-4"
                onSubmit={handleSubmit}
            >
                <Field>
                    <FieldLabel htmlFor="job-name">Job name</FieldLabel>
                    <Input
                        id="job-name"
                        value={name}
                        placeholder="Tag my holiday photos"
                        onChange={(event) => setName(event.target.value)}
                        autoFocus={!job}
                    />
                </Field>

                <TagFilterEditor
                    filter={filter}
                    actions={actions}
                    counts={counts}
                    emptyDescription="All media in your library"
                    matchCount={matchCount}
                    className="gap-4"
                />

                <div className="flex flex-col gap-2">
                    <p className="text-sm font-medium">Default stamp (optional)</p>
                    <p className="text-xs text-muted-foreground">
                        {stampTags.length > 0 ?
                            stampTags.join(", ") :
                            "None. Pick tags to have the stamp tool on when you open this job."}
                    </p>
                    <div className="flex gap-2">
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => setStampSheetOpen(true)}
                        >
                            Choose tags
                        </Button>
                        {stampTags.length > 0 ? (
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => setStampTags([])}
                            >
                                Clear
                            </Button>
                        ) : null}
                    </div>
                </div>

                {job ? (
                    <p className="text-xs text-muted-foreground">
                        Changing the filters starts a new batch. Media from
                        finished batches stays done.
                    </p>
                ) : null}

                <div className="mt-auto flex flex-col gap-2 border-t border-border pt-4">
                    <Button type="submit" disabled={!name.trim()}>
                        {job ? "Save changes" : "Create job"}
                    </Button>
                    <Button type="button" variant="outline" onClick={onClose}>
                        Cancel
                    </Button>
                    {job ? (
                        <Button
                            type="button"
                            variant="destructive"
                            onClick={() => setShowDeleteConfirm(true)}
                        >
                            Delete job
                        </Button>
                    ) : null}
                </div>

                {job ? (
                    <ConfirmDialog
                        open={showDeleteConfirm}
                        title="Delete job?"
                        description={`"${job.name}" and its progress will be removed. Your media and tags are not affected.`}
                        confirmLabel="Delete"
                        destructive
                        onCancel={() => setShowDeleteConfirm(false)}
                        onConfirm={() => {
                            deleteJob(job.id);
                            onClose();
                        }}
                    />
                ) : null}
            </form>

            {/* Outside the form so the sheet's own submits don't reach it. */}
            <TagPickerSheet
                open={stampSheetOpen}
                appliedTags={stampTags}
                knownTags={knownTags}
                pinnedTags={pinnedTags}
                presets={presets}
                kitScoreFiles={libraryFiles}
                batchSelectionHint="Tags the stamp tool starts with in this job."
                onOpenChange={setStampSheetOpen}
                onAddTag={(tag) => setStampTags((tags) => [...tags, tag])}
                onRemoveTag={(tag) =>
                    setStampTags((tags) => tags.filter((entry) => entry !== tag))}
                onApplyPreset={setStampTags}
                onTogglePinTag={togglePinnedTag}
            />
        </>
    );
}
