import type { EnteFile } from "ente-media/file";
import { packFileIds, unpackFileIds } from "@/lib/packed-file-ids";
import {
    hydrateTagFilter,
    serializeTagFilter,
    type PersistedTagFilterSelection,
} from "@/lib/query-albums";
import {
    filterFilesByTags,
    type TagFilterOptions,
    type TagFilterSelection,
} from "@/lib/tag-filter";

/**
 * A long tagging task worked through in batches. Not to be confused with the
 * cancellable background jobs in `hooks/use-job.ts`.
 *
 * [Note: media job progress] The current batch is stored as ids, not
 * recomputed from the filter, because tagging a photo can make it stop
 * matching (an "untagged" job would empty itself); those files stay and are
 * marked instead, see {@link changedMediaJobFileIds}. Ids move to
 * {@link doneFileIds} when the user leaves the batch, so an unfinished batch
 * is still there on the next visit, and everything matching the filter that is
 * in neither list is what remains, new uploads included.
 */
export interface MediaJob {
    id: string;
    name: string;
    query: PersistedTagFilterSelection;
    /** Tags the stamp tool starts with when the job is opened. */
    stampTags?: string[];
    /** The batch being worked on; empty before the first and after the last. */
    batchFileIds: number[];
    /** Files from finished batches, see {@link packFileIds}. */
    doneFileIds: string;
    /** Epoch milliseconds of the last change; the newer copy wins a merge. */
    updatedAt: number;
}

/** Jobs by id; `null` marks a deleted job so an older copy can't restore it. */
export type MediaJobRecords = Record<string, MediaJob | null>;

/**
 * Combine two copies of the jobs, e.g. from two devices. The newer copy of a
 * job wins, finished files from both are kept, and a delete always wins.
 */
export const mergeMediaJobRecords = (
    current: MediaJobRecords | undefined,
    incoming: MediaJobRecords | undefined,
): MediaJobRecords => {
    const merged: MediaJobRecords = { ...current };
    for (const [id, job] of Object.entries(incoming ?? {})) {
        const existing = merged[id];
        merged[id] =
            existing === undefined ? job :
                existing === null || job === null ? null :
                    mergeMediaJob(existing, job);
    }
    return merged;
};

const mergeMediaJob = (current: MediaJob, incoming: MediaJob): MediaJob => ({
    ...(incoming.updatedAt >= current.updatedAt ? incoming : current),
    doneFileIds:
        incoming.doneFileIds === current.doneFileIds ?
            current.doneFileIds :
            packFileIds([
                ...unpackFileIds(current.doneFileIds),
                ...unpackFileIds(incoming.doneFileIds),
            ]),
});

export const createMediaJob = (
    name: string,
    query: TagFilterSelection,
    stampTags: string[] = [],
): MediaJob => ({
    id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    name: name.trim(),
    query: serializeTagFilter(query),
    stampTags,
    batchFileIds: [],
    doneFileIds: "",
    updatedAt: Date.now(),
});

/**
 * Rename a job or change its filter or default stamp. A new filter also drops the current
 * batch, which was drawn with the old one; its files are not marked done.
 */
export const editMediaJob = (
    job: MediaJob,
    name: string,
    query: TagFilterSelection,
    stampTags: string[] = [],
): MediaJob => {
    const nextQuery = serializeTagFilter(query);
    const queryChanged =
        JSON.stringify(nextQuery) !==
        JSON.stringify(serializeTagFilter(hydrateTagFilter(job.query)));
    return {
        ...job,
        name: name.trim(),
        query: nextQuery,
        stampTags,
        batchFileIds: queryChanged ? [] : job.batchFileIds,
    };
};

/** Mark the current batch done and make `nextFileIds` the new batch. */
export const advanceMediaJob = (
    job: MediaJob,
    nextFileIds: number[],
): MediaJob => ({
    ...job,
    batchFileIds: nextFileIds,
    doneFileIds: packFileIds([
        ...unpackFileIds(job.doneFileIds),
        ...job.batchFileIds,
    ]),
});

/**
 * Follow a file that was replaced by an edited upload (crop, compress), so the
 * new id keeps its place in the batch or stays done. Returns the same job when
 * it never held the old file.
 */
export const replaceFileInMediaJob = (
    job: MediaJob,
    oldId: number,
    newId: number,
): MediaJob => {
    const done = unpackFileIds(job.doneFileIds);
    const inBatch = job.batchFileIds.includes(oldId);
    if (!inBatch && !done.has(oldId)) {
        return job;
    }
    return {
        ...job,
        batchFileIds: job.batchFileIds.map((id) => (id === oldId ? newId : id)),
        doneFileIds: done.has(oldId) ?
            packFileIds([...done, newId]) :
            job.doneFileIds,
    };
};

/** Files that match the job's filter and have not been in a batch yet, in `files` order. */
export const remainingMediaJobFiles = (
    job: MediaJob,
    files: EnteFile[],
    fileIdsByTag: Parameters<typeof filterFilesByTags>[2],
    options: TagFilterOptions,
): EnteFile[] => {
    const seen = unpackFileIds(job.doneFileIds);
    for (const id of job.batchFileIds) {
        seen.add(id);
    }
    return filterFilesByTags(
        files,
        hydrateTagFilter(job.query),
        fileIdsByTag,
        options,
    ).filter((file) => !seen.has(file.id));
};

/**
 * Ids among `batchFiles` that no longer match the job's filter, i.e. were
 * changed since the batch was drawn.
 */
export const changedMediaJobFileIds = (
    job: MediaJob,
    batchFiles: EnteFile[],
    fileIdsByTag: Parameters<typeof filterFilesByTags>[2],
    options: TagFilterOptions,
): Set<number> => {
    const matching = new Set(
        filterFilesByTags(
            batchFiles,
            hydrateTagFilter(job.query),
            fileIdsByTag,
            options,
        ).map((file) => file.id),
    );
    return new Set(
        batchFiles
            .map((file) => file.id)
            .filter((id) => !matching.has(id)),
    );
};
