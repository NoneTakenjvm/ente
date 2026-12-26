import type { ThumbnailGridSelection } from "@/components/ThumbnailGrid";
import { getEnteCore } from "@/core";
import { canCrop } from "@/lib/crop";
import {
    confirmDiscardPendingCrops,
    defaultNormalizedCrop,
    type PendingCrop,
} from "@/lib/crop-draft";
import { fileAspectRatio } from "@/lib/file-aspect-ratio";
import { confirmDiscardPendingRotations } from "@/lib/rotate-draft";
import { bulkAddTags, bulkRemoveTags } from "@/lib/tag-bulk-actions";
import { tagSetsEqual } from "@/lib/tag-presets";
import { extractTags } from "@/lib/tags";
import { viewportTargetAspectRatio } from "@/lib/viewport-fit";
import { isBatchApplying } from "@/stores/batch-apply-store";
import { useLibraryStore } from "@/stores/library-store";
import {
    useSelectionStore,
    type SelectionMode,
} from "@/stores/selection-store";
import { useTagSpeedStore } from "@/stores/tag-speed-store";
import { useUIStore } from "@/stores/ui-store";
import type { EnteFile } from "ente-media/file";
import { toast } from "sonner";

/**
 * Bottom pad for select/stamp/rotate/crop footers while the AppShell nav is hidden.
 * (~footer chrome; nav is off so no +64 tab bar).
 */
export const SELECTION_FOOTER_INSET_PX = 104;

/** Shared empty set for stamp/rotate — avoids reallocating on every grid rebuild. */
const EMPTY_SELECTED_IDS: ReadonlySet<number> = new Set();

/** Shown when a draft targets a photo whose last batch edit is still applying. */
export const APPLYING_MESSAGE = "Still applying the last edit to this photo";

/** Ask before losing rotate or crop drafts; true when there are none or the user agrees. */
export const confirmDiscardToolDrafts = (): boolean => {
    const { pendingRotations, pendingCrops } = useSelectionStore.getState();
    return (
        confirmDiscardPendingRotations(pendingRotations) &&
        confirmDiscardPendingCrops(pendingCrops)
    );
};

/** Turn the stamp tool on with `tags`, on the Kit tab when they form a kit. */
export const enableStamp = (tags: string[]): void => {
    const isKit = useTagSpeedStore
        .getState()
        .presets.some((preset) => tagSetsEqual(tags, preset.tags));
    const { setStampPickMode, setStampTags, setMode } =
        useSelectionStore.getState();
    setStampPickMode(isKit ? "kit" : "tag");
    setStampTags(tags);
    setMode("stamp");
};

interface BuildMediaGridSelectionArgs {
    mode: SelectionMode;
    /** Prefer a memoized Set from the caller so grid `itemData` stays stable across taps. */
    selectedIds: ReadonlySet<number> | readonly number[];
    stampTags: string[];
    bumpRotate?: (fileId: number) => void;
    addPendingCrop?: (fileId: number, crop: PendingCrop) => void;
    toggleSelection: (fileId: number) => void;
    selectMany: (fileIds: number[], mode: "add" | "toggle" | "set") => void;
}

/**
 * Grid tap/drag behaviour for selection, stamp, quick-rotate, or quick-crop tools.
 * Stamp toggles its tags on the file (no checkmarks); rotate drafts +90° and crop drafts a
 * viewport-aspect box (tap only).
 */
export function buildMediaGridSelection(
    args: BuildMediaGridSelectionArgs,
): ThumbnailGridSelection | undefined {
    if (args.mode === "rotate") {
        const bump = args.bumpRotate;
        return {
            selectedIds: EMPTY_SELECTED_IDS as Set<number>,
            onToggle: (file: EnteFile): void => {
                if (!canCrop(file)) {
                    toast.message("Rotate works on photos only");
                    return;
                }
                if (isBatchApplying(file.id)) {
                    toast.message(APPLYING_MESSAGE);
                    return;
                }
                bump?.(file.id);
            },
            // Tap-only: marquee must not bulk-bump rotations.
            onSelectMany: undefined,
        };
    }
    if (args.mode === "crop") {
        const addPendingCrop = args.addPendingCrop;
        return {
            selectedIds: EMPTY_SELECTED_IDS as Set<number>,
            cropMode: true,
            onToggle: (file: EnteFile, imageAspect?: number): void => {
                if (!canCrop(file)) {
                    toast.message("Crop works on photos only");
                    return;
                }
                if (file.ownerID !== getEnteCore().getUserID()) {
                    toast.message("Can only crop photos you own");
                    return;
                }
                if (isBatchApplying(file.id)) {
                    toast.message(APPLYING_MESSAGE);
                    return;
                }
                const { viewportTargetWidth, viewportTargetHeight } =
                    useUIStore.getState();
                const aspect = imageAspect ?? fileAspectRatio(file);
                addPendingCrop?.(file.id, {
                    rect: defaultNormalizedCrop(
                        aspect,
                        viewportTargetAspectRatio(
                            viewportTargetWidth,
                            viewportTargetHeight,
                        ),
                    ),
                    imageAspect: aspect,
                });
            },
            // Tap-only: marquee must not bulk-add crop boxes.
            onSelectMany: undefined,
        };
    }
    if (args.mode === "stamp") {
        const tags = args.stampTags;
        return {
            selectedIds: EMPTY_SELECTED_IDS as Set<number>,
            onToggle: (file: EnteFile): void => {
                if (tags.length === 0) {
                    toast.message("Pick tags or a kit first");
                    return;
                }
                // The cell can hand over an older copy of the file.
                const latest =
                    useLibraryStore.getState().getFileById(file.id) ?? file;
                const current = extractTags(latest);
                const session = useSelectionStore.getState();
                session.recordStampOriginal(file.id, current);
                // Remove only when the whole stamp is on; else complete it.
                if (!tags.every((tag) => current.includes(tag))) {
                    void bulkAddTags([file.id], tags);
                    return;
                }
                // Undoing this session's stamp leaves tags it already had.
                const original = useSelectionStore
                    .getState()
                    .stampOriginals.get(file.id);
                const added = tags.filter((tag) => !original?.includes(tag));
                void bulkRemoveTags([file.id], added.length ? added : tags);
            },
            // Tap-only: marquee must not bulk-stamp tags.
            onSelectMany: undefined,
        };
    }
    if (args.mode !== "select") {
        return undefined;
    }
    const selectedIds =
        args.selectedIds instanceof Set ?
            (args.selectedIds as Set<number>) :
            new Set(args.selectedIds);
    return {
        selectedIds,
        onToggle: (file: EnteFile): void => {
            args.toggleSelection(file.id);
        },
        onSelectMany: args.selectMany,
        onSetSelection: (fileIds: number[]): void => {
            args.selectMany(fileIds, "set");
        },
    };
}
