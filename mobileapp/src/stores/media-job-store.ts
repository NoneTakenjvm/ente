import { create } from "zustand";
import { rewriteQueryAlbumTags } from "@/lib/album-tag-rewrite";
import {
    advanceMediaJob,
    createMediaJob,
    editMediaJob,
    mergeMediaJobRecords,
    replaceFileInMediaJob,
    type MediaJob,
    type MediaJobRecords,
} from "@/lib/media-jobs";
import { enqueueOrganizerConfigPatch } from "@/lib/organizer-config-save-queue";
import { registerReset } from "@/lib/session-lifecycle";
import type { TagFilterGroup, TagFilterSelection } from "@/lib/tag-filter";
import { applyTagMutator, type TagMutator } from "@/lib/tag-writes";

interface MediaJobState {
    records: MediaJobRecords;
    /** Job open in the gallery (session only). */
    activeJobId: string | undefined;
    hydrateFromOrganizerConfig: (records: MediaJobRecords | undefined) => void;
    createJob: (
        name: string,
        query: TagFilterSelection,
        stampTags?: string[],
    ) => void;
    editJob: (
        id: string,
        name: string,
        query: TagFilterSelection,
        stampTags?: string[],
    ) => void;
    deleteJob: (id: string) => void;
    openJob: (id: string) => void;
    closeJob: () => void;
    /** Finish the current batch and start one with `nextFileIds`. */
    startNextBatch: (id: string, nextFileIds: number[]) => void;
    /** Go back to an earlier batch; the batch it replaces is not marked done. */
    restoreBatch: (id: string, fileIds: number[]) => void;
    /** Follow a file replaced by an edited upload in every job. */
    replaceFile: (oldId: number, newId: number) => void;
    rewriteJobTags: (
        affectedNames: string[],
        rewriteRoot: (root: TagFilterGroup) => TagFilterGroup,
        mutator: TagMutator,
    ) => void;
}

const initialState = {
    records: {} as MediaJobRecords,
    activeJobId: undefined as string | undefined,
};

export const useMediaJobStore = create<MediaJobState>((set, get) => {
    /** Apply `change` to every job; save the ones it returned a new object for. */
    const updateJobs = (change: (job: MediaJob) => MediaJob): void => {
        const changed: MediaJobRecords = {};
        for (const job of Object.values(get().records)) {
            const next = job && change(job);
            if (next && next !== job) {
                changed[next.id] = { ...next, updatedAt: Date.now() };
            }
        }
        saveRecords(changed);
    };

    const updateJob = (
        id: string,
        change: (job: MediaJob) => MediaJob,
    ): void => updateJobs((job) => (job.id === id ? change(job) : job));

    const saveRecords = (changed: MediaJobRecords): void => {
        if (Object.keys(changed).length === 0) {
            return;
        }
        set({ records: { ...get().records, ...changed } });
        enqueueOrganizerConfigPatch({ mediaJobs: changed });
    };

    return {
        ...initialState,

        // Merged, not replaced: a sync can land while a local change is still
        // waiting to be saved.
        hydrateFromOrganizerConfig: (records): void => {
            set({ records: mergeMediaJobRecords(get().records, records) });
        },

        createJob: (name, query, stampTags): void => {
            const job = createMediaJob(name, query, stampTags);
            saveRecords({ [job.id]: job });
        },

        editJob: (id, name, query, stampTags): void => {
            updateJob(id, (job) =>
                editMediaJob(job, name, query, stampTags));
        },

        deleteJob: (id): void => {
            saveRecords({ [id]: null });
        },

        openJob: (id): void => {
            set({ activeJobId: id });
        },

        closeJob: (): void => {
            set({ activeJobId: undefined });
        },

        startNextBatch: (id, nextFileIds): void => {
            updateJob(id, (job) => advanceMediaJob(job, nextFileIds));
        },

        restoreBatch: (id, fileIds): void => {
            updateJob(id, (job) => ({ ...job, batchFileIds: fileIds }));
        },

        replaceFile: (oldId, newId): void => {
            updateJobs((job) => replaceFileInMediaJob(job, oldId, newId));
        },

        rewriteJobTags: (affectedNames, rewriteRoot, mutator): void => {
            const tagNames = new Set(affectedNames);
            updateJobs((job) => {
                const next = rewriteQueryAlbumTags(job, tagNames, rewriteRoot);
                return job.stampTags?.some((tag) => tagNames.has(tag)) ?
                    {
                        ...next,
                        stampTags: applyTagMutator(mutator, job.stampTags),
                    } :
                    next;
            });
        },
    };
});

registerReset(() => {
    useMediaJobStore.setState(initialState);
});
