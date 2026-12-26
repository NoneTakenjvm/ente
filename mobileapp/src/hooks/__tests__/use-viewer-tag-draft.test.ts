/**
 * @vitest-environment happy-dom
 */
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EnteFile } from "ente-media/file";

const mocks = vi.hoisted(() => ({
    library: {
        getCurrentFile: vi.fn(),
        updateTagsOnFile: vi.fn(async () => undefined),
    },
    enqueue: vi.fn(),
}));
vi.mock("@/stores/library-store", () => ({
    useLibraryStore: Object.assign(
        (select: (state: unknown) => unknown) => select(mocks.library),
        { getState: () => mocks.library },
    ),
}));
vi.mock("@/lib/outbox-runner", () => ({ requestTagOutboxFlush: vi.fn() }));
vi.mock("@/lib/tag-outbox", () => ({ enqueueTagOutboxEntries: mocks.enqueue }));

import { useViewerTagDraft } from "@/hooks/use-viewer-tag-draft";
import { fileWithOrganizerTags } from "@/lib/tag-writes";
import { renderHook } from "./render-hook";

const file = (id: number, tags: string[]): EnteFile =>
    fileWithOrganizerTags({ id } as EnteFile, tags);

describe("useViewerTagDraft", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    /** Open the sheet on a photo, change its tags, and close it. */
    const editTags = async (
        opened: EnteFile,
        change: (draft: ReturnType<typeof useViewerTagDraft>) => void,
    ): Promise<void> => {
        const draft = await renderHook(() => useViewerTagDraft(opened, vi.fn()));
        await act(async () => draft.current.beginTagDraft());
        await act(async () => change(draft.current));
        await act(async () => draft.current.flushTagDraft());
    };

    it("saves only what changed, on the photo as it is now", async () => {
        // Cropped and tagged elsewhere while the sheet was open.
        mocks.library.getCurrentFile.mockReturnValue(
            file(9, ["cat", "sofa", "elsewhere", "compressed"]),
        );
        await editTags(file(1, ["cat", "sofa"]), (draft) => {
            draft.removeTag("cat");
            draft.addTag("dog");
        });
        expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith([
            {
                fileId: 9,
                intendedTags: ["sofa", "elsewhere", "compressed", "dog"],
            },
        ]);
    });

    it("saves nothing when the tags end up the same", async () => {
        await editTags(file(1, ["cat"]), (draft) => {
            draft.addTag("dog");
            draft.removeTag("dog");
        });
        expect(mocks.enqueue).not.toHaveBeenCalled();
    });
});
