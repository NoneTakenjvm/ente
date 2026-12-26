import { beforeEach, describe, expect, it, vi } from "vitest";
import { unpackFileIds } from "@/lib/packed-file-ids";
import { renameTagInTree } from "@/lib/tag-filter-mutations";
import { emptyTagFilter } from "@/lib/tag-filter";
import { replaceTagName } from "@/lib/tag-writes";
import { useMediaJobStore } from "@/stores/media-job-store";
import { andRoot, includeClause } from "@/test-utils/fixtures";

const enqueuePatch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/organizer-config-save-queue", () => ({
    enqueueOrganizerConfigPatch: enqueuePatch,
}));

const store = () => useMediaJobStore.getState();
const onlyJob = () => Object.values(store().records)[0]!;

beforeEach(() => {
    useMediaJobStore.setState({ records: {}, activeJobId: undefined });
    store().createJob("Holiday", {
        ...emptyTagFilter(),
        root: andRoot(includeClause("a")),
    });
    enqueuePatch.mockClear();
});

describe("useMediaJobStore", () => {
    it("undoes a batch change without losing the skipped files", () => {
        const { id } = onlyJob();
        store().startNextBatch(id, [1, 2]);
        store().startNextBatch(id, [3, 4]);
        store().restoreBatch(id, [1, 2]);
        store().startNextBatch(id, [3, 4]);
        expect(onlyJob().batchFileIds).toEqual([3, 4]);
        expect([...unpackFileIds(onlyJob().doneFileIds)]).toEqual([1, 2]);
    });

    it("keeps an unsaved change when an older config syncs in", () => {
        const before = store().records;
        store().startNextBatch(onlyJob().id, [1]);
        store().hydrateFromOrganizerConfig(
            Object.fromEntries(
                Object.entries(before).map(([id, job]) => [
                    id,
                    job && { ...job, updatedAt: 0 },
                ]),
            ),
        );
        expect(onlyJob().batchFileIds).toEqual([1]);
    });

    it("renames tags in the default stamp", () => {
        const job = onlyJob();
        store().editJob(job.id, "Holiday", emptyTagFilter(), ["x", "y"]);
        store().rewriteJobTags(
            ["x"],
            (root) => root,
            (tags) => replaceTagName(tags, "x", "z"),
        );
        expect(onlyJob().stampTags).toEqual(["z", "y"]);
    });

    it("saves only when a job changed", () => {
        store().replaceFile(98, 99);
        expect(enqueuePatch).not.toHaveBeenCalled();
        store().rewriteJobTags(
            ["a"],
            (root) => renameTagInTree(root, "a", "b"),
            (tags) => replaceTagName(tags, "a", "b"),
        );
        expect(enqueuePatch).toHaveBeenCalledTimes(1);
        expect(onlyJob().query.root.children).toEqual([
            { kind: "clause", tag: "b", mode: "include" },
        ]);
    });
});
