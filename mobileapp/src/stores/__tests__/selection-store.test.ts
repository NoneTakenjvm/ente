import { beforeEach, describe, expect, it } from "vitest";
import { useSelectionStore } from "../selection-store";

describe("selection-store replaceFile", () => {
    beforeEach(() => {
        useSelectionStore.getState().reset();
        useSelectionStore.setState({ selectedIds: [1, 2, 3] });
    });

    it("swaps the id in place", () => {
        useSelectionStore.getState().replaceFile(2, 9);
        expect(useSelectionStore.getState().selectedIds).toEqual([1, 9, 3]);
    });

    it("leaves the state alone when the old id is not selected", () => {
        const before = useSelectionStore.getState();
        before.replaceFile(7, 9);
        expect(useSelectionStore.getState()).toBe(before);
    });
});
