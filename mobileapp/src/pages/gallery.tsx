import { useEffect, useMemo, useState, type JSX } from "react";
import { Upload } from "lucide-react";
import { fileUploadSortTime } from "@/core/metadata";
import { AppShell } from "@/components/AppShell";
import { FilteredMediaView } from "@/components/FilteredMediaView";
import { GallerySortToggle } from "@/components/GallerySortToggle";
import { JobMediaView } from "@/components/JobMediaView";
import { PageLoader } from "@/components/PageLoader";
import { TagFilterBar } from "@/components/TagFilterBar";
import { Button } from "@/components/ui/button";
import { useLibraryBootstrap } from "@/hooks/use-library-bootstrap";
import { useLibraryFiles } from "@/hooks/use-library-files";
import { useLibraryLoading } from "@/hooks/use-library-loading";
import { useMediaDisplayPipeline } from "@/hooks/use-media-display-pipeline";
import { useStampHeldFiles } from "@/hooks/use-stamp-session";
import { groupFilesByDay } from "@/lib/date-sections";
import { fileEditSortTime } from "@/lib/sort-files";
import { useSessionStore } from "@/stores/session-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useLibraryStore } from "@/stores/library-store";
import { useFavoritesStore } from "@/stores/favorites-store";
import { useMediaJobStore } from "@/stores/media-job-store";
import { useTagStore } from "@/stores/tag-store";
import { useUIStore, useUploadJobStore } from "@/stores/ui-store";

/** Stable empty set so gallery can skip favourite-store updates when unused. */
const EMPTY_FAVORITE_FILE_IDS = new Set<number>();

const formatPhotoCount = (count: number): string =>
    count.toLocaleString();

/**
 * Light Media route shell — paints AppShell + prepare loader before the heavy
 * filter/sort/grid subtree mounts (see {@link GalleryMediaBody}).
 */
export default function GalleryPage(): JSX.Element {
    const email = useSessionStore((s) => s.email);
    const libraryFileCount = useLibraryStore((s) => s.allFiles.length);
    const setUploadPanelOpen = useUploadJobStore((s) => s.setPanelOpen);
    const activeJob = useMediaJobStore((s) =>
        s.activeJobId === undefined ? undefined : s.records[s.activeJobId]);
    const [bodyMounted, setBodyMounted] = useState(false);

    useEffect(() => {
        let cancelled = false;
        const id = requestAnimationFrame(() => {
            if (!cancelled) {
                setBodyMounted(true);
            }
        });
        return (): void => {
            cancelled = true;
            cancelAnimationFrame(id);
        };
    }, []);

    return (
        <AppShell
            title="Media"
            email={email}
            mainScrolls={false}
            actions={
                <>
                    <GallerySortToggle />
                    <Button
                        type="button"
                        variant="outline"
                        size="icon-sm"
                        aria-label="Upload photos and videos"
                        onClick={() => setUploadPanelOpen(true)}
                    >
                        <Upload />
                    </Button>
                </>
            }
        >
            {bodyMounted ? (
                activeJob ? (
                    <JobMediaView key={activeJob.id} job={activeJob} />
                ) : (
                    <GalleryMediaBody />
                )
            ) : (
                <PageLoader
                    message="Preparing media…"
                    detail={
                        libraryFileCount > 0 ?
                            `0 of ${formatPhotoCount(libraryFileCount)} photos` :
                            undefined
                    }
                    progress={
                        libraryFileCount > 0 ?
                            { current: 0, total: libraryFileCount } :
                            undefined
                    }
                />
            )}
        </AppShell>
    );
}

/**
 * Heavy gallery body — filter pipeline, grid, selection footers, viewer.
 * Mounted only after the Media shell's first paint.
 */
function GalleryMediaBody(): JSX.Element {
    const tagFilter = useTagStore((s) => s.tagFilter);
    const favoritesScopeActive = tagFilter.favoritesScope !== "all";
    const favoriteFileIds = useFavoritesStore((s) =>
        favoritesScopeActive ? s.favoriteFileIds : EMPTY_FAVORITE_FILE_IDS);
    const initialLoadDone = useLibraryBootstrap();
    const libraryFiles = useLibraryFiles();

    const { filteredFiles, displayFiles, matchCount } = useMediaDisplayPipeline({
        libraryFiles,
        tagFilter,
        favoriteFileIds,
        initialLoadDone,
        clearNearnessOnUnmount: true,
    });

    const shownFiles = useStampHeldFiles(displayFiles, libraryFiles, tagFilter);

    const showFullPageLoader = useLibraryLoading(
        initialLoadDone,
        displayFiles.length,
    );

    const ordering = useUIStore((s) => s.ordering);
    const gallerySortBy = useSettingsStore((s) => s.gallerySortBy);
    // Date headers only when the grid is in date order; other orderings stay flat.
    const sections = useMemo(() => {
        if (ordering?.kind === "uploadedAt") {
            return groupFilesByDay(shownFiles, fileUploadSortTime);
        }
        if (ordering !== undefined) {
            return undefined;
        }
        return groupFilesByDay(
            shownFiles,
            gallerySortBy === "edited" ? fileEditSortTime : fileUploadSortTime,
        );
    }, [shownFiles, gallerySortBy, ordering]);

    return (
        <>
            <TagFilterBar
                matchCount={matchCount}
                matchingFiles={filteredFiles}
            />
            <FilteredMediaView
                files={shownFiles}
                loading={showFullPageLoader}
                sections={sections}
            />
        </>
    );
}
