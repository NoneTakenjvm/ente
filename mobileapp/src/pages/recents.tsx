import {
    useCallback,
    useMemo,
    useState,
    type JSX,
} from "react";
import dynamic from "next/dynamic";
import { Trash2 } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { PageLoader } from "@/components/PageLoader";
import { SessionListCard } from "@/components/recents/SessionListCard";
import { SessionViewThumb } from "@/components/recents/SessionViewThumb";
import { ThumbnailGrid } from "@/components/ThumbnailGrid";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyTitle,
} from "@/components/ui/empty";
import { useLibraryBootstrap } from "@/hooks/use-library-bootstrap";
import { useLibraryLoading } from "@/hooks/use-library-loading";
import {
    formatSessionDuration,
    formatSessionLore,
    formatSessionName,
    totalFocusByFile,
    type FocusSort,
    type ViewSession,
} from "@/lib/view-sessions";
import type { EnteFile } from "ente-media/file";
import { useSessionStore } from "@/stores/session-store";
import { useLibraryStore } from "@/stores/library-store";
import { useViewSessionsStore } from "@/stores/view-sessions-store";

const PhotoViewer = dynamic(
    () =>
        import("@/components/PhotoViewer").then((mod) => mod.PhotoViewer),
    { ssr: false },
);

/** `session` shows one session in view order; `focus` ranks every viewed file. */
type RecentsMode = "list" | "session" | "focus";

export default function RecentsPage(): JSX.Element {
    const email = useSessionStore((s) => s.email);
    const sessions = useViewSessionsStore((s) => s.sessions);
    const deleteSession = useViewSessionsStore((s) => s.deleteSession);
    const allFiles = useLibraryStore((s) => s.allFiles);
    const getFileById = useLibraryStore((s) => s.getFileById);
    const initialLoadDone = useLibraryBootstrap();

    const [mode, setMode] = useState<RecentsMode>("list");
    const [activeSessionId, setActiveSessionId] = useState<string | undefined>();
    const [viewerIndex, setViewerIndex] = useState<number | undefined>();
    const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
    const [focusSort, setFocusSort] = useState<FocusSort>("time");

    const filesById = useMemo((): Map<number, EnteFile> => {
        const map = new Map<number, EnteFile>();
        for (const file of allFiles) {
            map.set(file.id, file);
        }
        return map;
    }, [allFiles]);

    const activeSession = useMemo(
        (): ViewSession | undefined =>
            sessions.find((session) => session.id === activeSessionId),
        [activeSessionId, sessions],
    );

    const focusTotals = useMemo(
        () => totalFocusByFile(sessions, focusSort),
        [focusSort, sessions],
    );

    const focusCaptionById = useMemo(
        (): Map<number, string> =>
            new Map(
                focusTotals.map(({ fileId, focusMs, focusCount }) => [
                    fileId,
                    `${formatSessionDuration(focusMs)} · ${focusCount}×`,
                ]),
            ),
        [focusTotals],
    );

    /**
     * Live files ranked by {@link focusSort}. Rendered in the virtualized
     * {@link ThumbnailGrid}: this can span the whole viewing history, so only
     * visible thumbnails may load.
     */
    const focusFiles = useMemo((): EnteFile[] => {
        const files: EnteFile[] = [];
        for (const { fileId } of focusTotals) {
            const file = filesById.get(fileId) ?? getFileById(fileId);
            if (file) {
                files.push(file);
            }
        }
        return files;
    }, [filesById, focusTotals, getFileById]);

    const focusIndexByFileId = useMemo(
        (): Map<number, number> =>
            new Map(focusFiles.map((file, index) => [file.id, index])),
        [focusFiles],
    );

    const sessionTiles = useMemo(() => {
        const tiles: {
            key: string;
            index: number;
            file: EnteFile | undefined;
            carouselIndex: number | undefined;
        }[] = [];
        let carouselIndex = 0;
        for (const [index, view] of (activeSession?.views ?? []).entries()) {
            const file = filesById.get(view.fileId) ?? getFileById(view.fileId);
            tiles.push({
                key: `${index}-${file?.id ?? "deleted"}`,
                index,
                file,
                carouselIndex: file ? carouselIndex : undefined,
            });
            if (file) {
                carouselIndex += 1;
            }
        }
        return tiles;
    }, [activeSession, filesById, getFileById]);

    const carouselFiles = useMemo(
        (): EnteFile[] =>
            mode === "focus" ?
                focusFiles :
                sessionTiles
                    .filter((tile) => tile.file !== undefined)
                    .map((tile) => tile.file as EnteFile),
        [focusFiles, mode, sessionTiles],
    );

    const handleOpenSession = (sessionId: string): void => {
        setActiveSessionId(sessionId);
        setMode("session");
        setViewerIndex(undefined);
        setShowDeleteConfirm(false);
    };

    const handleOpenFocus = (): void => {
        setActiveSessionId(undefined);
        setMode("focus");
        setViewerIndex(undefined);
    };

    const handleBack = (): void => {
        setMode("list");
        setActiveSessionId(undefined);
        setViewerIndex(undefined);
        setShowDeleteConfirm(false);
    };

    const handleOpenTile = useCallback((carouselIndex: number): void => {
        setViewerIndex(carouselIndex);
    }, []);

    const handleOpenFocusFile = useCallback(
        (file: EnteFile): void => {
            setViewerIndex(focusIndexByFileId.get(file.id));
        },
        [focusIndexByFileId],
    );

    const handleCloseViewer = useCallback((): void => {
        setViewerIndex(undefined);
    }, []);

    const handleConfirmDelete = (): void => {
        if (!activeSessionId) {
            return;
        }
        deleteSession(activeSessionId);
        handleBack();
    };

    const showFullPageLoader = useLibraryLoading(
        initialLoadDone,
        allFiles.length,
    );

    const title =
        mode === "list" ?
            "Recents" :
            mode === "focus" ?
                "Most focused" :
                activeSession ?
                    formatSessionName(activeSession.startedAt) :
                    "Session";

    const focusCoverFileId = focusTotals[0]?.fileId;
    const focusCover =
        focusCoverFileId === undefined ?
            undefined :
            filesById.get(focusCoverFileId) ?? getFileById(focusCoverFileId);
    const totalFocusMs = focusTotals.reduce(
        (total, { focusMs }) => total + focusMs,
        0,
    );

    return (
        <AppShell
            title={title}
            email={email}
            onBack={mode === "list" ? undefined : handleBack}
            mainScrolls={mode !== "focus"}
            actions={
                mode === "session" && activeSession ? (
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Delete session"
                        onClick={() => setShowDeleteConfirm(true)}
                    >
                        <Trash2 />
                    </Button>
                ) : undefined
            }
        >
            {showFullPageLoader ? (
                <PageLoader message="Loading library…" />
            ) : mode === "list" ? (
                sessions.length === 0 ? (
                    <Empty className="py-16">
                        <EmptyHeader>
                            <EmptyTitle>No recent sessions</EmptyTitle>
                            <EmptyDescription>
                                Open photos in full view for more than a second
                                and they will show up here.
                            </EmptyDescription>
                        </EmptyHeader>
                    </Empty>
                ) : (
                    <div className="flex flex-col gap-3 px-4 py-4">
                        <SessionListCard
                            name="Most focused"
                            lore={`Sorted by time or times viewed · ${formatSessionDuration(totalFocusMs)}`}
                            viewCount={focusTotals.length}
                            coverFile={focusCover}
                            onOpen={handleOpenFocus}
                        />
                        {sessions.map((session) => {
                            const lastViewedFileId =
                                session.views.at(-1)?.fileId;
                            const cover =
                                lastViewedFileId ?
                                    filesById.get(lastViewedFileId) ??
                                    getFileById(lastViewedFileId) :
                                    undefined;
                            return (
                                <SessionListCard
                                    key={session.id}
                                    name={formatSessionName(session.startedAt)}
                                    lore={formatSessionLore(session)}
                                    viewCount={session.views.length}
                                    coverFile={cover}
                                    onOpen={() => handleOpenSession(session.id)}
                                />
                            );
                        })}
                    </div>
                )
            ) : mode === "focus" ? (
                <div className="flex min-h-0 flex-1 flex-col gap-2 px-2 pt-2">
                    <ToggleGroup
                        variant="outline"
                        value={[focusSort]}
                        onValueChange={(next) => {
                            const value = Array.isArray(next) ? next[0] : next;
                            if (value === "time" || value === "count") {
                                setFocusSort(value);
                            }
                        }}
                        className="w-full shrink-0"
                    >
                        <ToggleGroupItem value="time" className="flex-1">
                            Time focused
                        </ToggleGroupItem>
                        <ToggleGroupItem value="count" className="flex-1">
                            Times focused
                        </ToggleGroupItem>
                    </ToggleGroup>
                    <ThumbnailGrid
                        files={focusFiles}
                        onOpenFile={handleOpenFocusFile}
                        captionById={focusCaptionById}
                        forceGridTiles
                    />
                </div>
            ) : activeSession ? (
                <div className="grid grid-cols-3 gap-1.5 px-2 py-3 sm:grid-cols-4">
                    {sessionTiles.map((tile) => (
                        <SessionViewThumb
                            key={tile.key}
                            file={tile.file}
                            index={tile.index}
                            carouselIndex={tile.carouselIndex}
                            onOpen={handleOpenTile}
                        />
                    ))}
                </div>
            ) : null}
            {viewerIndex !== undefined && carouselFiles.length > 0 ? (
                <PhotoViewer
                    files={carouselFiles}
                    initialIndex={viewerIndex}
                    onClose={handleCloseViewer}
                    readOnly
                />
            ) : null}
            <ConfirmDialog
                open={showDeleteConfirm}
                title="Delete this session?"
                description="This removes the browsing history for this session from Recents. Your photos are not affected."
                confirmLabel="Delete session"
                destructive
                onCancel={() => setShowDeleteConfirm(false)}
                onConfirm={handleConfirmDelete}
            />
        </AppShell>
    );
}
