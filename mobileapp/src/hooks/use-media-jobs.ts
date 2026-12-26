import { useMemo } from "react";
import type { EnteFile } from "ente-media/file";
import {
    changedMediaJobFileIds,
    remainingMediaJobFiles,
    type MediaJob,
} from "@/lib/media-jobs";
import type { TagFilterOptions } from "@/lib/tag-filter";
import { useFavoritesStore } from "@/stores/favorites-store";
import { useMediaJobStore } from "@/stores/media-job-store";
import { useTagStore } from "@/stores/tag-store";

/** Every job that has not been deleted, oldest first. */
export const useMediaJobs = (): MediaJob[] => {
    const records = useMediaJobStore((s) => s.records);
    return useMemo(
        () => Object.values(records).filter((job) => job !== null),
        [records],
    );
};

/** Per job id, the files it has not shown yet, in `libraryFiles` order. */
export const useRemainingJobFiles = (
    jobs: MediaJob[],
    libraryFiles: EnteFile[],
): ReadonlyMap<string, EnteFile[]> => {
    const fileIdsByTag = useTagStore((s) => s.fileIdsByTag);
    const options = useJobFilterOptions();

    return useMemo(
        () =>
            new Map(
                jobs.map((job) => [
                    job.id,
                    remainingMediaJobFiles(
                        job,
                        libraryFiles,
                        fileIdsByTag,
                        options,
                    ),
                ]),
            ),
        [fileIdsByTag, jobs, libraryFiles, options],
    );
};

/** Batch files changed so that they no longer match the job's filter. */
export const useChangedJobFileIds = (
    job: MediaJob,
    batchFiles: EnteFile[],
): ReadonlySet<number> => {
    const fileIdsByTag = useTagStore((s) => s.fileIdsByTag);
    const options = useJobFilterOptions();

    return useMemo(
        () => changedMediaJobFileIds(job, batchFiles, fileIdsByTag, options),
        [batchFiles, fileIdsByTag, job, options],
    );
};

const useJobFilterOptions = (): TagFilterOptions => {
    const favoriteFileIds = useFavoritesStore((s) => s.favoriteFileIds);
    const includeInEffectsPresenceByName = useTagStore(
        (s) => s.typeConfig.includeInEffectsPresenceByName,
    );
    const tagTypeByName = useTagStore((s) => s.typeConfig.tagTypeByName);

    return useMemo(
        () => ({
            favoriteFileIds,
            includeInEffectsPresenceByName,
            tagTypeByName,
        }),
        [favoriteFileIds, includeInEffectsPresenceByName, tagTypeByName],
    );
};
