import { useMemo } from "react";
import type { EnteFile } from "ente-media/file";
import { remainingMediaJobFiles, type MediaJob } from "@/lib/media-jobs";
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
    const favoriteFileIds = useFavoritesStore((s) => s.favoriteFileIds);
    const fileIdsByTag = useTagStore((s) => s.fileIdsByTag);
    const includeInEffectsPresenceByName = useTagStore(
        (s) => s.typeConfig.includeInEffectsPresenceByName,
    );
    const tagTypeByName = useTagStore((s) => s.typeConfig.tagTypeByName);

    return useMemo(
        () =>
            new Map(
                jobs.map((job) => [
                    job.id,
                    remainingMediaJobFiles(job, libraryFiles, fileIdsByTag, {
                        favoriteFileIds,
                        includeInEffectsPresenceByName,
                        tagTypeByName,
                    }),
                ]),
            ),
        [
            favoriteFileIds,
            fileIdsByTag,
            includeInEffectsPresenceByName,
            jobs,
            libraryFiles,
            tagTypeByName,
        ],
    );
};
