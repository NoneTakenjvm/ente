import { describe, expect, it } from "vitest";
import {
    advanceMediaJob,
    changedMediaJobFileIds,
    createMediaJob,
    editMediaJob,
    mergeMediaJobRecords,
    remainingMediaJobFiles,
    replaceFileInMediaJob,
    type MediaJob,
} from "@/lib/media-jobs";
import { packFileIds, unpackFileIds } from "@/lib/packed-file-ids";
import { hydrateTagFilter } from "@/lib/query-albums";
import { emptyTagFilter } from "@/lib/tag-filter";
import { andRoot, bareFile, includeClause } from "@/test-utils/fixtures";

const jobWith = (overrides: Partial<MediaJob>): MediaJob => ({
    ...createMediaJob("Job", emptyTagFilter()),
    id: "job",
    updatedAt: 1,
    ...overrides,
});

const doneIds = (job: MediaJob | null | undefined): number[] =>
    [...unpackFileIds(job?.doneFileIds ?? "")];

const remainingIds = (
    job: MediaJob,
    ids: number[],
    fileIdsByTag = new Map<string, Set<number>>(),
): number[] =>
    remainingMediaJobFiles(job, ids.map(bareFile), fileIdsByTag, {}).map(
        (file) => file.id,
    );

describe("packFileIds", () => {
    it("round-trips unsorted, repeated and large ids", () => {
        const ids = [300, 1, 127, 128, 300, 2 ** 40 + 5, 2 ** 31];
        expect([...unpackFileIds(packFileIds(ids))]).toEqual([
            1, 127, 128, 300, 2 ** 31, 2 ** 40 + 5,
        ]);
        expect(unpackFileIds(packFileIds([])).size).toBe(0);
    });

    it("stays small for a large library", () => {
        const ids = Array.from({ length: 50_000 }, (_, i) => 90_000_000 + i * 40);
        expect(packFileIds(ids).length).toBeLessThan(70_000);
    });
});

describe("working through a job", () => {
    it("never repeats a batch and picks up new uploads", () => {
        let job = jobWith({});
        job = advanceMediaJob(job, [5, 4]);
        expect(remainingIds(job, [5, 4, 3, 2, 1])).toEqual([3, 2, 1]);
        job = advanceMediaJob(job, [3, 2]);
        expect(doneIds(job)).toEqual([4, 5]);
        expect(remainingIds(job, [7, 6, 5, 4, 3, 2, 1])).toEqual([7, 6, 1]);
    });

    it("keeps the batch when its files stop matching the filter", () => {
        const job = advanceMediaJob(
            jobWith({
                query: createMediaJob("Job", {
                    ...emptyTagFilter(),
                    tagScope: "untagged",
                }).query,
            }),
            [1, 2],
        );
        const tagged = new Map([["beach", new Set([1])]]);
        expect(job.batchFileIds).toEqual([1, 2]);
        expect(remainingIds(job, [1, 2, 3], tagged)).toEqual([3]);
        expect([
            ...changedMediaJobFileIds(job, [1, 2].map(bareFile), tagged, {}),
        ]).toEqual([1]);
    });

    it("follows files replaced by an edit", () => {
        const job = jobWith({ batchFileIds: [1, 2], doneFileIds: packFileIds([3]) });
        const edited = replaceFileInMediaJob(
            replaceFileInMediaJob(job, 1, 10),
            3,
            30,
        );
        expect(edited.batchFileIds).toEqual([10, 2]);
        expect(remainingIds(edited, [30, 10, 2, 4])).toEqual([4]);
        expect(replaceFileInMediaJob(job, 99, 100)).toBe(job);
    });
});

describe("editMediaJob", () => {
    it("keeps the batch on rename and drops it on a filter change", () => {
        const job = jobWith({
            batchFileIds: [1],
            doneFileIds: packFileIds([2]),
            query: createMediaJob("Job", {
                ...emptyTagFilter(),
                root: andRoot(includeClause("a")),
            }).query,
        });
        const renamed = editMediaJob(job, " New ", hydrateTagFilter(job.query));
        expect(renamed.name).toBe("New");
        expect(renamed.batchFileIds).toEqual([1]);

        const refiltered = editMediaJob(job, "Job", emptyTagFilter());
        expect(refiltered.batchFileIds).toEqual([]);
        expect(doneIds(refiltered)).toEqual([2]);
    });
});

describe("mergeMediaJobRecords", () => {
    it("takes the newer copy and keeps finished files from both", () => {
        const older = jobWith({
            updatedAt: 1,
            batchFileIds: [1],
            doneFileIds: packFileIds([8]),
        });
        const newer = jobWith({
            updatedAt: 2,
            batchFileIds: [2],
            doneFileIds: packFileIds([9]),
        });
        for (const merged of [
            mergeMediaJobRecords({ job: older }, { job: newer }),
            mergeMediaJobRecords({ job: newer }, { job: older }),
        ]) {
            expect(merged.job?.batchFileIds).toEqual([2]);
            expect(doneIds(merged.job)).toEqual([8, 9]);
        }
    });

    it("keeps jobs only one side has, and lets a delete win", () => {
        const job = jobWith({});
        expect(mergeMediaJobRecords({ job }, { other: job })).toEqual({
            job,
            other: job,
        });
        expect(mergeMediaJobRecords({ job: null }, { job }).job).toBeNull();
        expect(mergeMediaJobRecords({ job }, { job: null }).job).toBeNull();
    });
});
