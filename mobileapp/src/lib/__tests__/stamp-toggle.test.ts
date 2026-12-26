import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildMediaGridSelection } from "@/lib/selection";
import { holdStampedFiles, stampChangedIds } from "@/lib/stamp-session";
import { fileWithOrganizerTags } from "@/lib/tag-writes";
import { useSelectionStore } from "@/stores/selection-store";
import { bareFile } from "@/test-utils/fixtures";

const actions = vi.hoisted(() => ({ add: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/tag-bulk-actions", () => ({
    bulkAddTags: actions.add,
    bulkRemoveTags: actions.remove,
}));

const latest = vi.hoisted(() => ({ file: undefined as unknown }));
vi.mock("@/stores/library-store", () => ({
    useLibraryStore: { getState: () => ({ getFileById: () => latest.file }) },
}));

/** Tap a cell still holding the untagged copy while the library has `tags`. */
const stamp = (tags: string[]): void => {
    latest.file = fileWithOrganizerTags(bareFile(1), tags);
    buildMediaGridSelection({
        mode: "stamp",
        selectedIds: [],
        stampTags: ["a", "b"],
        toggleSelection: vi.fn(),
        selectMany: vi.fn(),
    })?.onToggle(bareFile(1));
};

beforeEach(() => {
    vi.clearAllMocks();
    useSelectionStore.getState().reset();
});

describe("stamp tap", () => {
    it("removes the stamp when all of it is applied", () => {
        stamp(["b", "a", "c"]);
        expect(actions.remove).toHaveBeenCalledWith([1], ["a", "b"]);
        expect(actions.add).not.toHaveBeenCalled();
    });

    it("completes a stamp that is only partly applied", () => {
        stamp(["a"]);
        expect(actions.add).toHaveBeenCalledWith([1], ["a", "b"]);
        expect(actions.remove).not.toHaveBeenCalled();
    });
});

describe("stamp session", () => {
    it("undoes only what the session added", () => {
        stamp(["a"]);
        stamp(["a", "b"]);
        expect(actions.remove).toHaveBeenCalledWith([1], ["b"]);
    });

    it("marks a file only while its tags differ", () => {
        const originals = new Map([[1, ["a"]]]);
        const tagged = (tags: string[]) =>
            [fileWithOrganizerTags(bareFile(1), tags)];
        expect([...stampChangedIds(originals, tagged(["a", "b"]))]).toEqual([1]);
        expect(stampChangedIds(originals, tagged(["a"])).size).toBe(0);
    });

    it("keeps tapped files in place when the filter drops or moves them", () => {
        const files = [1, 2, 3, 4].map(bareFile);
        const originals = new Map([[1, []], [3, []]]);
        const held = (next: number[]) =>
            holdStampedFiles(files, next.map(bareFile), originals, files)
                .map((file) => file.id);
        expect(held([2, 4])).toEqual([1, 2, 3, 4]);
        expect(held([2, 4, 3])).toEqual([1, 2, 3, 4]);
        expect(held([4])).toEqual([1, 3, 4]);
    });
});
