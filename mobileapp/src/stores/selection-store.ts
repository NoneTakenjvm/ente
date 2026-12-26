import { create } from "zustand";
import type { NormalizedCropRect, PendingCrop } from "@/lib/crop-draft";
import type { RotationDegrees } from "@/lib/rotate";
import { nextPendingRotation } from "@/lib/rotate-draft";
import { registerReset } from "@/lib/session-lifecycle";
import type { StampOriginals } from "@/lib/stamp-session";

/** How the stamp tool picks what to apply: a whole kit, or individual tags. */
export type StampPickMode = "kit" | "tag";

/** Which grid tool is active; the tools are mutually exclusive. */
export type SelectionMode = "none" | "select" | "stamp" | "rotate" | "crop";

interface SelectionState {
    mode: SelectionMode;
    selectedIds: number[];
    stampTags: string[];
    /** Kit list vs individual tag picker in the stamp footer. */
    stampPickMode: StampPickMode;
    /** Tag picker sheet for the stamp tool (opened on enter when empty in tag mode). */
    stampSheetOpen: boolean;
    /** See [Note: stamp session]. */
    stampOriginals: StampOriginals;
    /** Remember a file's tags before its first stamp tap of the session. */
    recordStampOriginal: (fileId: number, tags: string[]) => void;
    /** Pending clockwise degrees per file id (omitted when 0°). */
    pendingRotations: Record<number, RotationDegrees>;
    /** Draft crop box per file id. */
    pendingCrops: Record<number, PendingCrop>;
    /**
     * Switch tool. Always drops every tool's drafts and, unless entering
     * select, the selection.
     */
    setMode: (mode: SelectionMode) => void;
    toggle: (fileId: number) => void;
    selectMany: (fileIds: number[], mode: "add" | "toggle" | "set") => void;
    selectAll: (fileIds: number[]) => void;
    clear: () => void;
    pruneToVisible: (visibleIds: Set<number>) => void;
    /** Keep a photo selected when an edit replaces it with a new upload. */
    replaceFile: (oldId: number, newId: number) => void;
    setStampTags: (tags: string[]) => void;
    toggleStampTag: (tag: string) => void;
    setStampPickMode: (mode: StampPickMode) => void;
    setStampSheetOpen: (open: boolean) => void;
    bumpRotate: (fileId: number) => void;
    clearPendingRotations: () => void;
    /** Add a suggested draft in rotate mode unless the file already has one. */
    suggestRotation: (fileId: number, degrees: RotationDegrees) => void;
    /** Add a draft crop; does nothing when the file already has one. */
    addPendingCrop: (fileId: number, crop: PendingCrop) => void;
    setPendingCropRect: (fileId: number, rect: NormalizedCropRect) => void;
    removePendingCrop: (fileId: number) => void;
    clearPendingCrops: () => void;
    reset: () => void;
}

const selectedIdSets = new WeakMap<number[], Set<number>>();

const initialState = {
    mode: "none" as SelectionMode,
    selectedIds: [] as number[],
    stampTags: [] as string[],
    stampPickMode: "kit" as StampPickMode,
    stampSheetOpen: false,
    stampOriginals: new Map() as StampOriginals,
    pendingRotations: {} as Record<number, RotationDegrees>,
    pendingCrops: {} as Record<number, PendingCrop>,
};

export const useSelectionStore = create<SelectionState>((set, get) => ({
    ...initialState,

    setMode: (mode: SelectionMode): void => {
        const { selectedIds, stampTags, stampPickMode, stampOriginals } = get();
        set({
            mode,
            stampOriginals:
                mode === "stamp" && get().mode === "stamp" ?
                    stampOriginals :
                    initialState.stampOriginals,
            selectedIds: mode === "select" ? selectedIds : [],
            stampSheetOpen:
                mode === "stamp" &&
                stampTags.length === 0 &&
                stampPickMode === "tag",
            pendingRotations: {},
            pendingCrops: {},
        });
    },

    recordStampOriginal: (fileId, tags): void => {
        const { stampOriginals } = get();
        if (!stampOriginals.has(fileId)) {
            set({ stampOriginals: new Map(stampOriginals).set(fileId, tags) });
        }
    },

    toggle: (fileId: number): void => {
        const { selectedIds } = get();
        const index = selectedIds.indexOf(fileId);
        if (index === -1) {
            set({ selectedIds: [...selectedIds, fileId] });
            return;
        }
        const next = [...selectedIds];
        next.splice(index, 1);
        set({ selectedIds: next });
    },

    selectMany: (fileIds: number[], mode: "add" | "toggle" | "set"): void => {
        set((state) => {
            if (mode === "set") {
                const unique = [...new Set(fileIds)];
                const current = new Set(state.selectedIds);
                if (
                    unique.length === current.size &&
                    unique.every((id) => current.has(id))
                ) {
                    return state;
                }
                return { selectedIds: unique };
            }
            const next = new Set(state.selectedIds);
            for (const fileId of fileIds) {
                if (mode === "add") {
                    next.add(fileId);
                } else if (next.has(fileId)) {
                    next.delete(fileId);
                } else {
                    next.add(fileId);
                }
            }
            return { selectedIds: [...next] };
        });
    },

    selectAll: (fileIds: number[]): void => {
        get().setMode("select");
        set({ selectedIds: [...new Set(fileIds)] });
    },

    clear: (): void => {
        set({ selectedIds: [] });
    },

    pruneToVisible: (visibleIds: Set<number>): void => {
        set((state) => {
            const pruned = state.selectedIds.filter((id) => visibleIds.has(id));
            if (pruned.length === state.selectedIds.length) {
                return state;
            }
            return { selectedIds: pruned };
        });
    },

    replaceFile: (oldId: number, newId: number): void => {
        set((state) =>
            state.selectedIds.includes(oldId) ?
                {
                    selectedIds: state.selectedIds.map((id) =>
                        id === oldId ? newId : id),
                } :
                state);
    },

    setStampTags: (tags: string[]): void => {
        const seen = new Set<string>();
        const stampTags: string[] = [];
        for (const tag of tags) {
            const trimmed = tag.trim();
            if (!trimmed || seen.has(trimmed)) {
                continue;
            }
            seen.add(trimmed);
            stampTags.push(trimmed);
        }
        set({ stampTags });
    },

    toggleStampTag: (tag: string): void => {
        const trimmed = tag.trim();
        if (!trimmed) {
            return;
        }
        const { stampTags } = get();
        const next = stampTags.includes(trimmed) ?
            stampTags.filter((entry) => entry !== trimmed) :
            [...stampTags, trimmed];
        set({ stampTags: next });
    },

    setStampPickMode: (mode: StampPickMode): void => {
        set({
            stampPickMode: mode,
            stampSheetOpen: false,
        });
    },

    setStampSheetOpen: (open: boolean): void => {
        set({ stampSheetOpen: open });
    },

    bumpRotate: (fileId: number): void => {
        set((state) => {
            const nextDegrees = nextPendingRotation(
                state.pendingRotations[fileId],
            );
            const pendingRotations = { ...state.pendingRotations };
            if (nextDegrees === undefined) {
                delete pendingRotations[fileId];
            } else {
                pendingRotations[fileId] = nextDegrees;
            }
            return { pendingRotations };
        });
    },

    clearPendingRotations: (): void => {
        set({ pendingRotations: {} });
    },

    suggestRotation: (fileId: number, degrees: RotationDegrees): void => {
        set((state) =>
            state.mode !== "rotate" || fileId in state.pendingRotations ?
                {} :
                { pendingRotations: { ...state.pendingRotations, [fileId]: degrees } });
    },

    addPendingCrop: (fileId: number, crop: PendingCrop): void => {
        set((state) => {
            if (state.pendingCrops[fileId] !== undefined) {
                return state;
            }
            return { pendingCrops: { ...state.pendingCrops, [fileId]: crop } };
        });
    },

    setPendingCropRect: (fileId: number, rect: NormalizedCropRect): void => {
        set((state) => {
            const current = state.pendingCrops[fileId];
            if (current === undefined) {
                return state;
            }
            return {
                pendingCrops: {
                    ...state.pendingCrops,
                    [fileId]: { ...current, rect },
                },
            };
        });
    },

    removePendingCrop: (fileId: number): void => {
        set((state) => {
            if (state.pendingCrops[fileId] === undefined) {
                return state;
            }
            const pendingCrops = { ...state.pendingCrops };
            delete pendingCrops[fileId];
            return { pendingCrops };
        });
    },

    clearPendingCrops: (): void => {
        set({ pendingCrops: {} });
    },

    reset: (): void => {
        set(initialState);
    },
}));

/**
 * Memoised Set view of `selectedIds` for O(1) membership checks. The store
 * replaces the array on every change, so one Set is built per selection.
 */
export const selectedIdSet = (ids: number[]): Set<number> => {
    let idSet = selectedIdSets.get(ids);
    if (!idSet) {
        idSet = new Set(ids);
        selectedIdSets.set(ids, idSet);
    }
    return idSet;
};

registerReset(() => {
    useSelectionStore.getState().reset();
});
