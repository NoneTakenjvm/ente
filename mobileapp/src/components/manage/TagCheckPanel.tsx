import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type JSX,
} from "react";
import { useRouter } from "next/router";
import { CopyCheck, Images } from "lucide-react";
import { toast } from "sonner";
import { ManageTagFilterToolbar } from "@/components/manage/ManageTagFilterToolbar";
import { TagCheckGallery } from "@/components/manage/TagCheckGallery";
import { SelectedTileOverlay } from "@/components/ThumbnailCell";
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
import { useMediaQuery } from "@/hooks/use-media-query";
import { useScopeCounts } from "@/hooks/use-scope-counts";
import { useTagFilterDraft } from "@/hooks/use-tag-filter-draft";
import { errorMessage, plural } from "@/lib/format";
import { computeMasonryLayout } from "@/lib/masonry-layout";
import { bulkAddTags, bulkRemoveTags } from "@/lib/tag-bulk-actions";
import {
    findIncorrectTags,
    findMissingTags,
    limitTagGroups,
    openTagGroups,
    tagCheckKey,
    type OpenTagGroup,
    type TagCheckGroup,
} from "@/lib/tag-check";
import {
    currentDetectorLibrary,
    type DetectorLibrary,
} from "@/lib/tag-detector-job";
import { filterFilesByTags } from "@/lib/tag-filter";
import { removableFileIdsByTag } from "@/lib/tag-rules";
import { useEmbeddingIndexStore } from "@/stores/embedding-index-store";
import { useFavoritesStore } from "@/stores/favorites-store";
import { useLibraryStore } from "@/stores/library-store";
import { useSettingsStore } from "@/stores/settings-store";
import {
    incorrectTagDismissals,
    missingTagDismissals,
    type TagCheckDismissals,
} from "@/stores/tag-check-dismissal-store";
import { useTagStore } from "@/stores/tag-store";
import type { EnteFile } from "ente-media/file";

/** Tag cards shown per page. */
const GROUP_PAGE_SIZE = 20;

/** A second tap within this time was meant for what the first one replaced. */
const DOUBLE_TAP_MS = 500;

/** Only the proportions matter: the batch stretches to the width of its card. */
const BATCH_LAYOUT_WIDTH = 360;

const noGroups: TagCheckGroup[] = [];

const percent = (share: number): string => `${100 * share}%`;

/** What sets the two tag checks apart. */
interface TagCheck {
    find: (library: DetectorLibrary) => Promise<TagCheckGroup[]>;
    /** Whether the listed photos have the tag; one is settled once that changes. */
    listsTagged: boolean;
    /** Change the tag on the ticked photos. */
    fix: (fileIds: number[], tags: string[]) => Promise<unknown>;
    dismissals: TagCheckDismissals;
    hint: string;
    describeGroup: (count: number) => string;
    describeFix: (count: number) => string;
    /** Title and description when there is nothing to list. */
    nothingFound: [string, string];
    nothingInFilter: [string, string];
}

type CheckState =
    { status: "checking" } |
    { status: "failed"; message: string } |
    { status: "no-tags" } |
    { status: "no-embeddings" } |
    { status: "done"; groups: TagCheckGroup[] };

const missingTagCheck: TagCheck = {
    find: findMissingTags,
    listsTagged: false,
    fix: bulkAddTags,
    dismissals: missingTagDismissals,
    hint: "Tap the photos that need the tag.",
    describeGroup: (count) =>
        `${plural(count, "photo probably needs", "photos probably need")} this tag`,
    describeFix: (count) => `Add to ${plural(count, "photo")}`,
    nothingFound: [
        "No missing tags found",
        "Your tagged photos look complete for now.",
    ],
    nothingInFilter: [
        "No missing tags here",
        "No photo in this filter seems to lack a tag.",
    ],
};

const incorrectTagCheck: TagCheck = {
    find: (library) => {
        const { explicitFileIdsByTag, typeConfig } = useTagStore.getState();
        return findIncorrectTags(
            library,
            removableFileIdsByTag(
                explicitFileIdsByTag,
                typeConfig.impliedTagsByName,
            ),
        );
    },
    listsTagged: true,
    fix: bulkRemoveTags,
    dismissals: incorrectTagDismissals,
    hint: "Tap the photos that should lose the tag.",
    describeGroup: (count) =>
        `${plural(count, "photo doesn't", "photos don't")} seem to fit this tag`,
    describeFix: (count) => `Remove from ${plural(count, "photo")}`,
    nothingFound: [
        "No incorrect tags found",
        "Your photos seem to fit their tags.",
    ],
    nothingInFilter: [
        "No incorrect tags here",
        "The photos in this filter seem to fit their tags.",
    ],
};

/** Tagged photos that probably lack a tag. */
export function ManageMissingTagsPanel(): JSX.Element {
    return <TagCheckPanel check={missingTagCheck} />;
}

/** Tagged photos that do not seem to fit a tag they have. */
export function ManageIncorrectTagsPanel(): JSX.Element {
    return <TagCheckPanel check={incorrectTagCheck} />;
}

const showSaveError = (error: unknown): void => {
    toast.error(errorMessage(error, "Could not save your choice"));
};

const runCheck = async (check: TagCheck): Promise<CheckState> => {
    await Promise.all([
        useEmbeddingIndexStore.getState().ensureHydrated(),
        check.dismissals.useStore.getState().ensureHydrated(),
    ]);
    const library = currentDetectorLibrary();
    if (library.learningTags.size === 0) {
        return { status: "no-tags" };
    }
    if (library.embeddings.size === 0) {
        return { status: "no-embeddings" };
    }
    return { status: "done", groups: await check.find(library) };
};

/**
 * What a check found, grouped by tag, to fix or dismiss a batch at a time. The
 * filter only limits which photos are listed; tags are still learned from the
 * whole library.
 */
function TagCheckPanel({ check }: { check: TagCheck }): JSX.Element {
    const router = useRouter();
    const allFiles = useLibraryStore((s) => s.allFiles);
    const fileIdsByTag = useTagStore((s) => s.fileIdsByTag);
    const dismissedKeys = check.dismissals.useStore((s) => s.entries);
    const { filter, actions } = useTagFilterDraft();

    const [run, setRun] = useState<number>(0);
    const [result, setResult] = useState<CheckState>({ status: "checking" });
    const [tickedKeys, setTickedKeys] = useState<ReadonlySet<string>>(
        new Set(),
    );
    const lastChoiceAt = useRef<number>(-DOUBLE_TAP_MS);
    const [shownGroupCount, setShownGroupCount] =
        useState<number>(GROUP_PAGE_SIZE);
    /** Shown over the list while the URL has a `view`, so going back closes it. */
    const [galleryGroup, setGalleryGroup] = useState<TagCheckGroup>();

    useEffect(() => {
        let superseded = false;
        runCheck(check)
            .then((next) => {
                if (!superseded) {
                    setResult(next);
                }
            })
            .catch((error: unknown) => {
                if (!superseded) {
                    setResult({
                        status: "failed",
                        message: errorMessage(error, "Could not check tags"),
                    });
                }
            });
        return (): void => {
            superseded = true;
        };
    }, [check, run]);

    const foundGroups = result.status === "done" ? result.groups : noGroups;
    const foundFiles = useMemo((): EnteFile[] => {
        const foundIds = new Set(foundGroups.flatMap(({ fileIds }) => fileIds));
        return allFiles.filter((file) => foundIds.has(file.id));
    }, [allFiles, foundGroups]);
    const fileById = useMemo(
        () => new Map(foundFiles.map((file) => [file.id, file])),
        [foundFiles],
    );
    const scopeCounts = useScopeCounts(foundFiles);
    // Reads the tags without following them. A photo whose tags change would
    // leave the list otherwise, and others would move up into its batch.
    const filteredGroups = useMemo((): TagCheckGroup[] => {
        const { fileIdsByTag: idsByTag, typeConfig } = useTagStore.getState();
        const matchingFiles = filterFilesByTags(
            useLibraryStore.getState().allFiles,
            filter,
            idsByTag,
            {
                favoriteFileIds: useFavoritesStore.getState().favoriteFileIds,
                includeInEffectsPresenceByName:
                    typeConfig.includeInEffectsPresenceByName,
                tagTypeByName: typeConfig.tagTypeByName,
            },
        );
        return limitTagGroups(
            foundGroups,
            new Set(matchingFiles.map((file) => file.id)),
        );
    }, [filter, foundGroups]);
    const isOpen = useCallback(
        (tag: string, fileId: number): boolean =>
            (fileIdsByTag.get(tag)?.has(fileId) ?? false) ===
                check.listsTagged &&
                !dismissedKeys.has(tagCheckKey(fileId, tag)),
        [check, dismissedKeys, fileIdsByTag],
    );
    const groups = useMemo(
        (): OpenTagGroup[] =>
            openTagGroups(
                filteredGroups,
                (tag, fileId) => fileById.has(fileId) && isOpen(tag, fileId),
            ),
        [fileById, filteredGroups, isOpen],
    );

    const handleCheckAgain = (): void => {
        setResult({ status: "checking" });
        setTickedKeys(new Set());
        setShownGroupCount(GROUP_PAGE_SIZE);
        setRun((current) => current + 1);
    };

    const setTicked = (keys: string[], ticked: boolean): void => {
        setTickedKeys((current) => {
            const next = new Set(current);
            for (const key of keys) {
                if (ticked) {
                    next.add(key);
                } else {
                    next.delete(key);
                }
            }
            return next;
        });
    };

    const closeGallery = (): void => {
        // The list is under the finger again, see DOUBLE_TAP_MS.
        lastChoiceAt.current = performance.now();
        setGalleryGroup(undefined);
        router.back();
    };

    /** Run what a card's button does, unless it is hit by a double tap. */
    const choose = (action: () => Promise<unknown>): void => {
        const now = performance.now();
        if (now - lastChoiceAt.current < DOUBLE_TAP_MS) {
            return;
        }
        lastChoiceAt.current = now;
        action().catch(showSaveError);
    };

    const dismiss = async (tag: string, fileIds: number[]): Promise<void> => {
        if (fileIds.length === 0) {
            return;
        }
        const keys = fileIds.map((fileId) => tagCheckKey(fileId, tag));
        const { setDismissed } = check.dismissals;
        await setDismissed(keys, true);
        toast.success(`Dismissed ${plural(keys.length, "photo")}`, {
            action: {
                label: "Undo",
                onClick: () => {
                    setDismissed(keys, false).catch(showSaveError);
                },
            },
        });
    };

    const handleOpenGallery = (group: TagCheckGroup): void => {
        setGalleryGroup(group);
        // A page reload in the gallery leaves the list with a `view` in its URL.
        void router[router.query.view === undefined ? "push" : "replace"](
            { pathname: "/manage", query: { ...router.query, view: "photos" } },
            undefined,
            { shallow: true },
        );
    };

    if (result.status === "checking") {
        return (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                Checking your tags…
            </p>
        );
    }

    if (result.status === "failed") {
        return (
            <div className="flex flex-col gap-3 px-4 py-3">
                <Alert variant="destructive">
                    <AlertDescription>{result.message}</AlertDescription>
                </Alert>
                <Button type="button" onClick={handleCheckAgain}>
                    Try again
                </Button>
            </div>
        );
    }

    const [emptyTitle, emptyDescription] =
        result.status === "no-tags" ?
            [
                "No tags to learn from",
                "Include tags in kit nearness, or create a kit, in Manage → Tags.",
            ] :
            result.status === "no-embeddings" ?
                [
                    "Photos not scanned yet",
                    "Run Scan CLIP embeddings in Manage → Settings.",
                ] :
                foundGroups.length > 0 ?
                    check.nothingInFilter :
                    check.nothingFound;

    const galleryOpen =
        galleryGroup !== undefined && router.query.view !== undefined;

    return (
        <>
            <div
                className="flex flex-col gap-3 px-4 py-3"
                inert={galleryOpen}
            >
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
                            `${check.hint} Dismissed photos aren't listed for it again.` :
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
                {groups.slice(0, shownGroupCount).map((group) => {
                    const { tag, fileIds, batchIds } = group;
                    const isTicked = (fileId: number): boolean =>
                        tickedKeys.has(tagCheckKey(fileId, tag));
                    const tickedIds = batchIds.filter(isTicked);
                    const allTicked = tickedIds.length === batchIds.length;
                    return (
                        <Card key={tag} size="sm" className="gap-2 px-3">
                            <div className="flex items-center gap-2">
                                <div className="min-w-0 flex-1">
                                    <h2 className="truncate font-medium">{tag}</h2>
                                    <p className="text-xs text-muted-foreground">
                                        {check.describeGroup(fileIds.length)}
                                    </p>
                                </div>
                                <Button
                                    type="button"
                                    variant="outline"
                                    size="icon-sm"
                                    aria-label={
                                        allTicked ?
                                            `Untick these photos of ${tag}` :
                                            `Tick these photos of ${tag}`
                                    }
                                    title={allTicked ? "Untick all" : "Tick all"}
                                    onClick={() =>
                                        setTicked(
                                            batchIds.map((fileId) =>
                                                tagCheckKey(fileId, tag)),
                                            !allTicked,
                                        )
                                    }
                                >
                                    <CopyCheck />
                                </Button>
                                <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    aria-label={`Open the photos of ${tag} in the gallery`}
                                    onClick={() => handleOpenGallery(group)}
                                >
                                    <Images />
                                    Open all
                                </Button>
                            </div>
                            <BatchPhotos
                                files={batchIds.map((fileId) => fileById.get(fileId)!)}
                                isTicked={isTicked}
                                onToggle={(fileId) =>
                                    setTicked(
                                        [tagCheckKey(fileId, tag)],
                                        !isTicked(fileId),
                                    )
                                }
                            />
                            <div className="flex gap-2">
                                <Button
                                    type="button"
                                    className="flex-1"
                                    disabled={tickedIds.length === 0}
                                    onClick={() =>
                                        choose(() => check.fix(tickedIds, [tag]))
                                    }
                                >
                                    {check.describeFix(tickedIds.length)}
                                </Button>
                                <Button
                                    type="button"
                                    variant="outline"
                                    disabled={allTicked}
                                    onClick={() =>
                                        choose(() =>
                                            dismiss(
                                                tag,
                                                batchIds.filter(
                                                    (id) => !isTicked(id),
                                                ),
                                            ))
                                    }
                                >
                                    {tickedIds.length > 0 ?
                                        "Dismiss the rest" :
                                        "Dismiss these"}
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
                            setShownGroupCount((count) => count + GROUP_PAGE_SIZE)
                        }
                    >
                        Show more
                    </Button>
                ) : null}
            </div>
            {galleryOpen ? (
                <TagCheckGallery
                    tag={galleryGroup.tag}
                    fileIds={galleryGroup.fileIds}
                    hint={check.hint}
                    isOpen={(fileId) => isOpen(galleryGroup.tag, fileId)}
                    onClose={closeGallery}
                    onDismiss={(fileIds) => {
                        dismiss(galleryGroup.tag, fileIds).catch(showSaveError);
                    }}
                />
            ) : null}
        </>
    );
}

/**
 * A batch to tick, laid out like the gallery's Grid or Fit thumbnails. These
 * load newest first, so a batch only asks for its own once it is on screen;
 * otherwise the top of the list would load last.
 */
function BatchPhotos({
    files,
    isTicked,
    onToggle,
}: {
    files: EnteFile[];
    isTicked: (fileId: number) => boolean;
    onToggle: (fileId: number) => void;
}): JSX.Element {
    const squareTiles = useSettingsStore(
        (s) => s.galleryThumbnailMode === "grid",
    );
    const columnCount = useMediaQuery("(min-width: 40rem)", false) ? 4 : 3;
    const { items, totalHeight, paddingInline } = computeMasonryLayout(
        files,
        BATCH_LAYOUT_WIDTH,
        columnCount,
        { squareTiles },
    );
    const totalWidth = BATCH_LAYOUT_WIDTH - 2 * paddingInline;

    const batchRef = useRef<HTMLDivElement>(null);
    const [wasOnScreen, setWasOnScreen] = useState(false);
    useEffect(() => {
        const observer = new IntersectionObserver((entries) => {
            if (entries.some((entry) => entry.isIntersecting)) {
                setWasOnScreen(true);
                observer.disconnect();
            }
        });
        observer.observe(batchRef.current!);
        return (): void => observer.disconnect();
    }, []);

    return (
        <div
            ref={batchRef}
            className="relative"
            style={{ aspectRatio: totalWidth / totalHeight }}
        >
            {items.map(({ file, x, y, width, height }) => (
                <button
                    key={file.id}
                    type="button"
                    className="absolute overflow-hidden rounded-md bg-muted"
                    style={{
                        left: percent((x - paddingInline) / totalWidth),
                        top: percent(y / totalHeight),
                        width: percent(width / totalWidth),
                        height: percent(height / totalHeight),
                    }}
                    aria-label={`Media ${file.id}`}
                    aria-pressed={isTicked(file.id)}
                    onClick={() => onToggle(file.id)}
                >
                    {wasOnScreen ? (
                        <ThumbnailImage file={file} contain={!squareTiles} />
                    ) : null}
                    {isTicked(file.id) ? <SelectedTileOverlay /> : null}
                </button>
            ))}
        </div>
    );
}
