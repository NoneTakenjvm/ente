import { useEffect, useMemo, useState, type JSX } from "react";
import { Check } from "lucide-react";
import { toast } from "sonner";
import { ManageTagFilterToolbar } from "@/components/manage/ManageTagFilterToolbar";
import { ThumbnailImage } from "@/components/ThumbnailImage";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyTitle,
} from "@/components/ui/empty";
import { useScopeCounts } from "@/hooks/use-scope-counts";
import { useTagFilterDraft } from "@/hooks/use-tag-filter-draft";
import { errorMessage, plural } from "@/lib/format";
import {
    findMissingTags,
    limitMissingTagGroups,
    missingTagKey,
    persistMissingTagDismissals,
    type MissingTagGroup,
} from "@/lib/missing-tags";
import { bulkAddTags } from "@/lib/tag-bulk-actions";
import { currentDetectorLibrary } from "@/lib/tag-detector-job";
import { filterFilesByTags } from "@/lib/tag-filter";
import { cn } from "@/lib/utils";
import { useEmbeddingIndexStore } from "@/stores/embedding-index-store";
import { useFavoritesStore } from "@/stores/favorites-store";
import { useLibraryStore } from "@/stores/library-store";
import { useMissingTagDismissalStore } from "@/stores/missing-tag-dismissal-store";
import { useTagStore } from "@/stores/tag-store";
import type { EnteFile } from "ente-media/file";

/** Photos shown per tag; the next ones appear once these are handled. */
const photosPerGroup = 24;

/** Tag cards shown per page. */
const groupPageSize = 20;

const noGroups: MissingTagGroup[] = [];

type CheckState =
    { status: "checking" } |
    { status: "failed"; message: string } |
    { status: "no-tags" } |
    { status: "no-embeddings" } |
    { status: "done"; groups: MissingTagGroup[] };

const checkLibrary = async (): Promise<CheckState> => {
    await Promise.all([
        useEmbeddingIndexStore.getState().ensureHydrated(),
        useMissingTagDismissalStore.getState().ensureHydrated(),
    ]);
    const library = currentDetectorLibrary();
    if (library.learningTags.size === 0) {
        return { status: "no-tags" };
    }
    if (library.embeddings.size === 0) {
        return { status: "no-embeddings" };
    }
    return {
        status: "done",
        groups: await findMissingTags(
            library,
            useMissingTagDismissalStore.getState().entries,
        ),
    };
};

const saveDismissals = async (keys: string[]): Promise<void> => {
    if (keys.length === 0) {
        return;
    }
    try {
        // Load saved dismissals first so this write can't drop them.
        await useMissingTagDismissalStore.getState().ensureHydrated();
        const next = new Set(useMissingTagDismissalStore.getState().entries);
        for (const key of keys) {
            next.add(key);
        }
        useMissingTagDismissalStore.getState().setEntries(next);
        await persistMissingTagDismissals(next);
    } catch (error: unknown) {
        toast.error(errorMessage(error, "Could not save your choice"));
    }
};

/**
 * Tagged photos that probably lack a tag, grouped by tag, to confirm or
 * dismiss a group at a time. The filter only limits which photos are
 * suggested; tags are still learned from the whole library.
 */
export function ManageMissingTagsPanel(): JSX.Element {
    const allFiles = useLibraryStore((s) => s.allFiles);
    const fileIndexById = useLibraryStore((s) => s.fileIndexById);
    const favoriteFileIds = useFavoritesStore((s) => s.favoriteFileIds);
    const fileIdsByTag = useTagStore((s) => s.fileIdsByTag);
    const includeInEffectsPresenceByName = useTagStore(
        (s) => s.typeConfig.includeInEffectsPresenceByName,
    );
    const tagTypeByName = useTagStore((s) => s.typeConfig.tagTypeByName);
    const { filter, actions } = useTagFilterDraft();

    const [run, setRun] = useState<number>(0);
    const [check, setCheck] = useState<CheckState>({ status: "checking" });
    const [deselectedKeys, setDeselectedKeys] = useState<ReadonlySet<string>>(
        new Set(),
    );
    const [busyTags, setBusyTags] = useState<ReadonlySet<string>>(new Set());
    const [shownGroupCount, setShownGroupCount] =
        useState<number>(groupPageSize);

    useEffect(() => {
        let superseded = false;
        checkLibrary()
            .then((result) => {
                if (!superseded) {
                    setCheck(result);
                }
            })
            .catch((error: unknown) => {
                if (!superseded) {
                    setCheck({
                        status: "failed",
                        message: errorMessage(error, "Could not check tags"),
                    });
                }
            });
        return (): void => {
            superseded = true;
        };
    }, [run]);

    const foundGroups = check.status === "done" ? check.groups : noGroups;
    const suggestedFiles = useMemo((): EnteFile[] => {
        const suggestedIds = new Set(
            foundGroups.flatMap(({ fileIds }) => fileIds),
        );
        return allFiles.filter((file) => suggestedIds.has(file.id));
    }, [allFiles, foundGroups]);
    const scopeCounts = useScopeCounts(suggestedFiles);
    const groups = useMemo((): MissingTagGroup[] => {
        const matchingFiles = filterFilesByTags(
            suggestedFiles,
            filter,
            fileIdsByTag,
            { favoriteFileIds, includeInEffectsPresenceByName, tagTypeByName },
        );
        return limitMissingTagGroups(
            foundGroups,
            new Set(matchingFiles.map((file) => file.id)),
        );
    }, [
        favoriteFileIds,
        fileIdsByTag,
        filter,
        foundGroups,
        includeInEffectsPresenceByName,
        suggestedFiles,
        tagTypeByName,
    ]);

    const handleCheckAgain = (): void => {
        setCheck({ status: "checking" });
        setDeselectedKeys(new Set());
        setShownGroupCount(groupPageSize);
        setRun((current) => current + 1);
    };

    const toggleKey = (key: string): void => {
        setDeselectedKeys((current) => {
            const next = new Set(current);
            if (!next.delete(key)) {
                next.add(key);
            }
            return next;
        });
    };

    const removeFromGroup = (tag: string, fileIds: number[]): void => {
        const handled = new Set(fileIds);
        setCheck((current) =>
            current.status === "done" ?
                {
                    status: "done",
                    groups: current.groups
                        .map((group) =>
                            group.tag === tag ?
                                {
                                    tag,
                                    fileIds: group.fileIds.filter(
                                        (fileId) => !handled.has(fileId),
                                    ),
                                } :
                                group)
                        .filter((group) => group.fileIds.length > 0),
                } :
                current);
    };

    /** Tag the selected photos and dismiss the other shown ones. */
    const handleConfirm = async (
        tag: string,
        selectedIds: number[],
        dismissedIds: number[],
    ): Promise<void> => {
        removeFromGroup(tag, [...selectedIds, ...dismissedIds]);
        // Holds the buttons so a double tap can't act on the next photos.
        setBusyTags((current) => new Set(current).add(tag));
        try {
            await Promise.all([
                bulkAddTags(selectedIds, [tag]),
                saveDismissals(
                    dismissedIds.map((fileId) => missingTagKey(fileId, tag)),
                ),
            ]);
        } catch (error: unknown) {
            toast.error(errorMessage(error, "Could not update tags"));
        } finally {
            setBusyTags((current) => {
                const next = new Set(current);
                next.delete(tag);
                return next;
            });
        }
    };

    if (check.status === "checking") {
        return (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                Checking your tags…
            </p>
        );
    }

    if (check.status === "failed") {
        return (
            <div className="flex flex-col gap-3 px-4 py-3">
                <Alert variant="destructive">
                    <AlertDescription>{check.message}</AlertDescription>
                </Alert>
                <Button type="button" onClick={handleCheckAgain}>
                    Try again
                </Button>
            </div>
        );
    }

    const [emptyTitle, emptyDescription] =
        check.status === "no-tags" ?
            [
                "No tags to learn from",
                "Include tags in kit nearness, or create a kit, in Manage → Tags.",
            ] :
            check.status === "no-embeddings" ?
                [
                    "Photos not scanned yet",
                    "Run Scan CLIP embeddings in Manage → Settings.",
                ] :
                foundGroups.length > 0 ?
                    [
                        "No missing tags here",
                        "No photo in this filter seems to lack a tag.",
                    ] :
                    [
                        "No missing tags found",
                        "Your tagged photos look complete for now.",
                    ];

    return (
        <div className="flex flex-col gap-3 px-4 py-3">
            {foundGroups.length > 0 ? (
                <ManageTagFilterToolbar
                    filter={filter}
                    actions={actions}
                    counts={scopeCounts}
                />
            ) : null}
            <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-muted-foreground">
                    {groups.length > 0 ?
                        "Tap a photo to leave it out. It won't be suggested for that tag again." :
                        null}
                </p>
                <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleCheckAgain}
                >
                    Check again
                </Button>
            </div>
            {groups.length === 0 ? (
                <Empty className="border-0">
                    <EmptyHeader>
                        <EmptyTitle>{emptyTitle}</EmptyTitle>
                        <EmptyDescription>{emptyDescription}</EmptyDescription>
                    </EmptyHeader>
                </Empty>
            ) : null}
            {groups.slice(0, shownGroupCount).map(({ tag, fileIds }) => {
                const shownFiles: EnteFile[] = [];
                for (const fileId of fileIds) {
                    const index = fileIndexById.get(fileId);
                    if (index !== undefined) {
                        shownFiles.push(allFiles[index]!);
                        if (shownFiles.length === photosPerGroup) {
                            break;
                        }
                    }
                }
                const selectedIds: number[] = [];
                const dismissedIds: number[] = [];
                for (const file of shownFiles) {
                    (deselectedKeys.has(missingTagKey(file.id, tag)) ?
                        dismissedIds :
                        selectedIds
                    ).push(file.id);
                }
                const busy = busyTags.has(tag);
                return (
                    <Card key={tag} size="sm" className="gap-2 px-3">
                        <div>
                            <h2 className="truncate font-medium">{tag}</h2>
                            <p className="text-xs text-muted-foreground">
                                {plural(
                                    fileIds.length,
                                    "photo probably needs",
                                    "photos probably need",
                                )}{" "}
                                this tag
                            </p>
                        </div>
                        <div className="grid grid-cols-3 gap-1 sm:grid-cols-4">
                            {shownFiles.map((file) => {
                                const key = missingTagKey(file.id, tag);
                                const selected = !deselectedKeys.has(key);
                                return (
                                    <button
                                        key={file.id}
                                        type="button"
                                        className={cn(
                                            "relative aspect-square overflow-hidden rounded-md bg-muted",
                                            selected && "ring-2 ring-primary ring-inset",
                                        )}
                                        aria-label={`Add ${tag} to this photo`}
                                        aria-pressed={selected}
                                        onClick={() => toggleKey(key)}
                                    >
                                        <span
                                            className={cn(
                                                "block size-full",
                                                !selected && "opacity-40",
                                            )}
                                        >
                                            <ThumbnailImage file={file} />
                                        </span>
                                        {selected ? (
                                            <span className="absolute top-1 right-1 rounded-full bg-primary p-0.5 text-primary-foreground">
                                                <Check className="size-3.5" />
                                            </span>
                                        ) : null}
                                    </button>
                                );
                            })}
                        </div>
                        <div className="flex gap-2">
                            <Button
                                type="button"
                                className="flex-1"
                                disabled={busy || selectedIds.length === 0}
                                onClick={() => {
                                    void handleConfirm(
                                        tag,
                                        selectedIds,
                                        dismissedIds,
                                    );
                                }}
                            >
                                Add to {plural(selectedIds.length, "photo")}
                            </Button>
                            <Button
                                type="button"
                                variant="outline"
                                disabled={busy}
                                onClick={() => {
                                    void handleConfirm(tag, [], [
                                        ...selectedIds,
                                        ...dismissedIds,
                                    ]);
                                }}
                            >
                                None of these
                            </Button>
                        </div>
                    </Card>
                );
            })}
            {groups.length > shownGroupCount ? (
                <Button
                    type="button"
                    variant="outline"
                    onClick={() =>
                        setShownGroupCount((count) => count + groupPageSize)
                    }
                >
                    Show more
                </Button>
            ) : null}
        </div>
    );
}
