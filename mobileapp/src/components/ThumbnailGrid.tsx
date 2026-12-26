import {
    memo,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type JSX,
    type ReactNode,
    type RefObject,
    type UIEvent,
} from "react";
import AutoSizer from "react-virtualized-auto-sizer";
import {
    FixedSizeList,
    type ListChildComponentProps,
} from "react-window";
import {
    CalendarDays,
    ChevronDown,
    ChevronRight,
    ChevronsDownUp,
    ChevronsUpDown,
} from "lucide-react";
import type { GalleryColumnCount } from "@/lib/app-settings";
import type { GridSection } from "@/lib/date-sections";
import { noteGalleryScrollActivity } from "@/lib/gallery-scroll-activity";
import {
    gridIndicesInContentMarquee,
    type MarqueeRect,
} from "@/lib/marquee-selection";
import {
    computeMasonryLayout,
    masonryItemsInMarquee,
    masonryViewOrderKey,
    visibleMasonryItemsFromColumns,
    type MasonryLayout,
} from "@/lib/masonry-layout";
import {
    computeThumbnailGridLayout,
    rowCountForFiles,
    type ThumbnailGridLayout,
} from "@/lib/thumbnail-grid-layout";
import { useGridMarquee } from "@/hooks/use-grid-marquee";
import { useListScrollController } from "@/hooks/use-list-scroll-controller";
import type { MarqueeScrollController } from "@/hooks/use-marquee-selection";
import { useSettingsStore } from "@/stores/settings-store";
import { useUIStore } from "@/stores/ui-store";
import { useSelectionStore } from "@/stores/selection-store";
import type { EnteFile } from "ente-media/file";
import { Button } from "@/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from "@/components/ui/empty";
import { Images } from "lucide-react";
import { toast } from "sonner";
import { ThumbnailCell } from "./ThumbnailCell";

export interface ThumbnailGridSelection {
    selectedIds: Set<number>;
    /** `imageAspect` is the tapped thumbnail's width / height, when it is loaded. */
    onToggle: (file: EnteFile, imageAspect?: number) => void;
    onSelectMany?: (fileIds: number[], mode: "add" | "toggle" | "set") => void;
    /**
     * When set, marquee selection is baseline ∪ live intersection (retract
     * deselects). Stamp/tag tools omit this and stay add-only.
     */
    onSetSelection?: (fileIds: number[]) => void;
    isAlreadyCompressed?: (file: EnteFile) => boolean;
    disabled?: boolean;
    /**
     * Cells read selected state from the selection store (avoids rebuilding the
     * whole virtualized window on each toggle).
     */
    observeStoreSelection?: boolean;
    /**
     * Quick-crop tool: the grid shows photos uncropped (fit layout) and cells
     * draw their draft crop box.
     */
    cropMode?: boolean;
}

interface ThumbnailGridProps {
    files: EnteFile[];
    onOpenFile?: (file: EnteFile) => void;
    selection?: ThumbnailGridSelection;
    /** Bottom padding so the last row clears a fixed footer (px). */
    footerInsetPx?: number;
    /** Compress picker: show size chips on cells. */
    showFileSize?: boolean;
    /** Draft quick-rotate degrees by file id. */
    previewRotationById?: Record<number, 90 | 180 | 270>;
    /** Date section headers; when set, the grid uses the masonry layout. */
    sections?: readonly GridSection[];
    /** Per-file stat chips, e.g. Recents focus totals. */
    captionById?: ReadonlyMap<number, string>;
    /** Always use square grid tiles, ignoring the saved Fit setting. */
    forceGridTiles?: boolean;
    /** Scroll to files named by `gridFocusRequest` (main gallery and albums only). */
    followFocusRequests?: boolean;
    /** Files to outline as edited. */
    changedIds?: ReadonlySet<number>;
    /**
     * Scrolls with the grid, below the last row; {@link FOOTER_HEIGHT_PX} tall.
     * When set, the grid uses the masonry layout.
     */
    footer?: ReactNode;
}

/** Per-cell behaviour and chrome shared by the row grid and the masonry grid. */
interface CellChrome {
    onOpenFile?: (file: EnteFile) => void;
    selection?: ThumbnailGridSelection;
    showFileSize?: boolean;
    previewRotationById?: Record<number, 90 | 180 | 270>;
    captionById?: ReadonlyMap<number, string>;
    changedIds?: ReadonlySet<number>;
}

interface RowData {
    files: EnteFile[];
    layout: ThumbnailGridLayout;
    chrome: CellChrome;
}

const cellChromeProps = (
    file: EnteFile,
    {
        onOpenFile,
        selection,
        showFileSize,
        previewRotationById,
        captionById,
        changedIds,
    }: CellChrome,
) => ({
    onOpen: onOpenFile,
    isSelected: selection?.selectedIds.has(file.id),
    onToggleSelect: selection?.onToggle,
    isAlreadyCompressed: selection?.isAlreadyCompressed?.(file),
    disabled: selection?.disabled,
    tapSelects: selection !== undefined,
    showFileSize,
    previewRotationDegrees: previewRotationById?.[file.id],
    observeStoreSelection: selection?.observeStoreSelection,
    cropMode: selection?.cropMode,
    caption: captionById?.get(file.id),
    changed: changedIds?.has(file.id),
});

const GridRow = memo(function GridRow({
    index,
    style,
    data,
}: ListChildComponentProps<RowData>): JSX.Element {
    const { files, layout, chrome } = data;
    const start: number = index * layout.columns;
    const cells: JSX.Element[] = [];
    for (let column = 0; column < layout.columns; column += 1) {
        const file = files[start + column];
        if (!file) {
            break;
        }
        cells.push(
            <ThumbnailCell
                key={file.id}
                file={file}
                size={layout.itemSize}
                {...cellChromeProps(file, chrome)}
            />,
        );
    }

    return (
        <div
            className="flex w-full"
            style={{
                ...style,
                paddingInline: layout.paddingInline,
                gap: layout.gap,
            }}
        >
            {cells}
        </div>
    );
});

interface SizedGridProps {
    files: EnteFile[];
    width: number;
    height: number;
    columns: GalleryColumnCount;
    chrome: CellChrome;
    footerInsetPx: number;
    listRef: RefObject<FixedSizeList<RowData> | null>;
    scrollControllerRef: RefObject<MarqueeScrollController | null>;
    /** File to bring into view, while a focus request is pending. */
    focusFileId: number | undefined;
}

function SizedGrid({
    files,
    width,
    height,
    columns,
    chrome,
    footerInsetPx,
    listRef,
    scrollControllerRef,
    focusFileId,
}: SizedGridProps): JSX.Element {
    const layout: ThumbnailGridLayout = useMemo(
        () => computeThumbnailGridLayout(width, columns),
        [columns, width],
    );
    const rowCount: number = rowCountForFiles(files.length, layout.columns);
    const itemData: RowData = useMemo(
        () => ({ files, layout, chrome }),
        [chrome, files, layout],
    );

    const itemKey = useCallback(
        (index: number): number => files[index * layout.columns]?.id ?? index,
        [files, layout.columns],
    );

    const { outerRef, onScroll } = useListScrollController(
        listRef,
        scrollControllerRef,
    );

    // Re-runs as files reorder, so the row follows the file while it settles.
    useEffect(() => {
        const index = files.findIndex((file) => file.id === focusFileId);
        if (index >= 0) {
            listRef.current?.scrollToItem(
                Math.floor(index / layout.columns),
                "smart",
            );
        }
    }, [files, focusFileId, layout.columns, listRef]);

    return (
        <FixedSizeList
            ref={listRef}
            outerRef={outerRef}
            key={`${width}-${layout.columns}`}
            height={height}
            width={width}
            itemCount={rowCount}
            itemSize={layout.rowHeight}
            itemData={itemData}
            itemKey={itemKey}
            overscanCount={2}
            onScroll={onScroll}
            style={{ paddingBottom: footerInsetPx, touchAction: "pan-y", overscrollBehavior: "contain" }}
        >
            {GridRow}
        </FixedSizeList>
    );
}

interface SizedMasonryGridProps {
    files: EnteFile[];
    width: number;
    height: number;
    columns: GalleryColumnCount;
    chrome: CellChrome;
    footerInsetPx: number;
    scrollControllerRef: RefObject<MarqueeScrollController | null>;
    /** Receives the placed layout so marquee hit-tests reuse it. */
    layoutRef: RefObject<MasonryLayout | null>;
    /** Generation that changes when id order or pixel size changes; layout is reused otherwise. */
    viewOrderKey: string;
    sections?: readonly GridSection[];
    /** Section labels whose tiles are hidden. */
    collapsedLabels: ReadonlySet<string>;
    onToggleSection: (label: string) => void;
    onSetAllCollapsed: (collapsed: boolean) => void;
    squareTiles: boolean;
    /** File to bring into view, while a focus request is pending. */
    focusFileId: number | undefined;
    footer?: ReactNode;
}

const MASONRY_OVERSCAN_PX = 480;

const FOOTER_HEIGHT_PX = 72;

/** How long `files` must stay unchanged before a focus request is settled. */
const FOCUS_SETTLE_MS = 800;

function SizedMasonryGrid({
    files,
    width,
    height,
    columns,
    chrome,
    footerInsetPx,
    scrollControllerRef,
    layoutRef,
    viewOrderKey,
    sections,
    collapsedLabels,
    onToggleSection,
    onSetAllCollapsed,
    squareTiles,
    focusFileId,
    footer,
}: SizedMasonryGridProps): JSX.Element {
    const [scrollTop, setScrollTop] = useState<number>(0);
    /** Header label to scroll to once the layout it belongs to has rendered. */
    const [jumpTargetLabel, setJumpTargetLabel] = useState<string>();
    const scrollerRef = useRef<HTMLDivElement>(null);

    const placedLayout: MasonryLayout = useMemo(
        () =>
            computeMasonryLayout(files, width, columns, {
                sections,
                collapsedLabels,
                squareTiles,
            }),
        // Placement depends on id order + geometry, not file object identity.
        // eslint-disable-next-line react-hooks/exhaustive-deps -- viewOrderKey
        [collapsedLabels, columns, squareTiles, viewOrderKey, width],
    );
    useEffect(() => {
        layoutRef.current = placedLayout;
    }, [layoutRef, placedLayout]);
    const visibleItems = useMemo(
        () =>
            visibleMasonryItemsFromColumns(
                placedLayout.itemsByColumn,
                scrollTop,
                height,
                MASONRY_OVERSCAN_PX,
            ),
        [height, placedLayout.itemsByColumn, scrollTop],
    );
    const visibleHeaders = useMemo(
        () =>
            visibleMasonryItemsFromColumns(
                [placedLayout.headers],
                scrollTop,
                height,
                MASONRY_OVERSCAN_PX,
            ),
        [height, placedLayout.headers, scrollTop],
    );

    useEffect(() => {
        const node = scrollerRef.current;
        if (!node) {
            return;
        }
        const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
        const next = Math.min(node.scrollTop, maxScroll);
        setScrollTop((prev) => (prev === next ? prev : next));
    }, [height, placedLayout.totalHeight, viewOrderKey]);

    // Runs after the layout commits, so the header's y reflects any collapse change.
    useEffect(() => {
        const node = scrollerRef.current;
        if (jumpTargetLabel === undefined || !node) {
            return;
        }
        const header = placedLayout.headers.find(
            (candidate) => candidate.label === jumpTargetLabel,
        );
        noteGalleryScrollActivity();
        node.scrollTop = header?.y ?? 0;
        setScrollTop(node.scrollTop);
        setJumpTargetLabel(undefined);
    }, [jumpTargetLabel, placedLayout]);

    // Scroll a focused file into view only when it is not fully visible; runs
    // on every layout change so it follows the file while the order settles.
    useEffect(() => {
        const node = scrollerRef.current;
        if (focusFileId === undefined || !node) {
            return;
        }
        const item = placedLayout.items.find(
            (candidate) => candidate.fileId === focusFileId,
        );
        if (
            !item ||
            (item.y >= node.scrollTop &&
                item.y + item.height <= node.scrollTop + height)
        ) {
            return;
        }
        const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
        noteGalleryScrollActivity();
        node.scrollTop = Math.min(
            Math.max(0, item.y - (height - item.height) / 2),
            maxScroll,
        );
        setScrollTop(node.scrollTop);
    }, [focusFileId, height, placedLayout]);

    // "Set Relative" re-ranks the whole gallery: start at the closest images.
    const relativeAnchorEpoch = useUIStore((s) => s.relativeAnchorEpoch);
    const seenAnchorEpochRef = useRef(relativeAnchorEpoch);
    useEffect(() => {
        if (seenAnchorEpochRef.current === relativeAnchorEpoch) {
            return;
        }
        seenAnchorEpochRef.current = relativeAnchorEpoch;
        if (scrollerRef.current) {
            scrollerRef.current.scrollTop = 0;
        }
        setScrollTop(0);
    }, [relativeAnchorEpoch]);

    useEffect(() => {
        scrollControllerRef.current = {
            getScrollTop: (): number => scrollerRef.current?.scrollTop ?? 0,
            setScrollTop: (next: number): void => {
                const node = scrollerRef.current;
                if (!node) {
                    return;
                }
                const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
                const clamped = Math.min(Math.max(0, next), maxScroll);
                if (node.scrollTop === clamped) {
                    return;
                }
                noteGalleryScrollActivity();
                node.scrollTop = clamped;
                setScrollTop(clamped);
            },
        };
        return (): void => {
            scrollControllerRef.current = null;
        };
    }, [scrollControllerRef]);

    const handleScroll = (event: UIEvent<HTMLDivElement>): void => {
        const nextScrollTop = event.currentTarget.scrollTop;
        noteGalleryScrollActivity();
        setScrollTop((prev) => (prev === nextScrollTop ? prev : nextScrollTop));
    };

    // Headers are y-ordered; the current one is the last that starts at or above the top.
    const headers = placedLayout.headers;
    let currentIndex = 0;
    while (
        currentIndex + 1 < headers.length &&
        headers[currentIndex + 1]!.y <= scrollTop
    ) {
        currentIndex += 1;
    }

    const jumpToHeader = (label: string, collapsed: boolean): void => {
        // Jumping to a hidden day is a request to see it.
        if (collapsed) {
            onToggleSection(label);
        }
        setJumpTargetLabel(label);
    };

    const setAllCollapsed = (collapsed: boolean): void => {
        onSetAllCollapsed(collapsed);
        // Keep the current day in view while everything above it changes height.
        setJumpTargetLabel(headers[currentIndex]?.label);
    };

    return (
        <div className="relative" style={{ width, height }}>
            {placedLayout.headers.length > 1 && (
                <SectionJumpMenu
                    headers={headers}
                    currentIndex={currentIndex}
                    onJump={jumpToHeader}
                    onSetAllCollapsed={setAllCollapsed}
                />
            )}
            <div
                ref={scrollerRef}
                className="overflow-y-auto"
                style={{ width, height, overflowAnchor: "none", touchAction: "pan-y", overscrollBehavior: "contain" }}
                onScroll={handleScroll}
            >
                <div
                    className="relative w-full"
                    style={{
                        height:
                            placedLayout.totalHeight +
                            (footer ? FOOTER_HEIGHT_PX : 0) +
                            footerInsetPx,
                    }}
                >
                    {footer ? (
                        <div
                            className="absolute inset-x-0 flex items-center justify-center px-4"
                            style={{
                                top: placedLayout.totalHeight,
                                height: FOOTER_HEIGHT_PX,
                            }}
                        >
                            {footer}
                        </div>
                    ) : null}
                    {visibleItems.map((item) => {
                        const file = files[item.index] ?? item.file;
                        return (
                            <div
                                key={item.fileId}
                                className="absolute"
                                style={{
                                    left: item.x,
                                    top: item.y,
                                    width: item.width,
                                    height: item.height,
                                }}
                            >
                                <ThumbnailCell
                                    file={file}
                                    width={item.width}
                                    height={item.height}
                                    objectFit={squareTiles ? "cover" : "contain"}
                                    {...cellChromeProps(file, chrome)}
                                />
                            </div>
                        );
                    })}
                    {visibleHeaders.map((header) => (
                        <div
                            key={header.y}
                            className="pointer-events-none absolute inset-x-0 flex items-center"
                            style={{
                                top: header.y,
                                height: header.height,
                                paddingInline: placedLayout.paddingInline,
                            }}
                        >
                            <button
                                type="button"
                                className="pointer-events-auto flex items-center gap-1 text-sm font-medium text-foreground"
                                aria-expanded={!header.collapsed}
                                onClick={() => onToggleSection(header.label)}
                            >
                                {header.collapsed ?
                                    <ChevronRight className="size-4" /> :
                                    <ChevronDown className="size-4" />}
                                {header.label}
                                <span className="font-normal text-muted-foreground">
                                    {header.count.toLocaleString()}
                                </span>
                            </button>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}

interface SectionJumpMenuProps {
    headers: MasonryLayout["headers"];
    /** Index of the header at the top of the viewport. */
    currentIndex: number;
    onJump: (label: string, collapsed: boolean) => void;
    onSetAllCollapsed: (collapsed: boolean) => void;
}

/**
 * Floating calendar button listing every date header; picking one scrolls to
 * it. Also collapses or expands every date at once.
 */
function SectionJumpMenu({
    headers,
    currentIndex,
    onJump,
    onSetAllCollapsed,
}: SectionJumpMenuProps): JSX.Element {
    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                render={
                    <Button
                        type="button"
                        variant="outline"
                        size="icon-sm"
                        aria-label="Jump to date"
                        className="absolute top-1 right-2 z-10 bg-background/80 backdrop-blur"
                    />
                }
            >
                <CalendarDays />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
                <DropdownMenuItem
                    disabled={headers.every((header) => header.collapsed)}
                    onClick={() => onSetAllCollapsed(true)}
                >
                    <ChevronsDownUp />
                    Collapse all
                </DropdownMenuItem>
                <DropdownMenuItem
                    disabled={headers.every((header) => !header.collapsed)}
                    onClick={() => onSetAllCollapsed(false)}
                >
                    <ChevronsUpDown />
                    Expand all
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {headers.map((header, index) => (
                    <DropdownMenuItem
                        key={header.y}
                        className={index === currentIndex ? "font-semibold" : undefined}
                        onClick={() => onJump(header.label, header.collapsed)}
                    >
                        {header.label}
                        <span className="ml-auto text-muted-foreground">
                            {header.count.toLocaleString()}
                        </span>
                    </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

export const ThumbnailGrid = memo(function ThumbnailGrid({
    files,
    onOpenFile,
    selection,
    footerInsetPx = 0,
    showFileSize = false,
    previewRotationById,
    sections,
    captionById,
    forceGridTiles = false,
    followFocusRequests = false,
    changedIds,
    footer,
}: ThumbnailGridProps): JSX.Element {
    const galleryColumns = useSettingsStore((s) => s.galleryColumns);
    const savedThumbnailMode = useSettingsStore((s) => s.galleryThumbnailMode);
    // Crop needs whole photos; the saved setting is never written.
    const thumbnailMode = selection?.cropMode ?
        "fit" :
        forceGridTiles ? "grid" : savedThumbnailMode;
    const fitTiles = thumbnailMode === "fit";
    const hasSections = (sections?.length ?? 0) > 0;
    // Date headers and the footer are only drawn by the masonry renderer.
    const useMasonry = fitTiles || hasSections || footer !== undefined;
    const listRef = useRef<FixedSizeList<RowData>>(null);
    const scrollControllerRef = useRef<MarqueeScrollController | null>(null);
    const masonryLayoutRef = useRef<MasonryLayout | null>(null);
    const [gridWidth, setGridWidth] = useState<number>(0);
    const [collapsedLabels, setCollapsedLabels] = useState<ReadonlySet<string>>(
        () => new Set(),
    );
    const toggleSection = useCallback((label: string): void => {
        setCollapsedLabels((previous) => {
            const next = new Set(previous);
            if (!next.delete(label)) {
                next.add(label);
            }
            return next;
        });
    }, []);
    const setAllSectionsCollapsed = useCallback(
        (collapsed: boolean): void => {
            setCollapsedLabels(
                collapsed ?
                    new Set((sections ?? []).map((section) => section.label)) :
                    new Set(),
            );
        },
        [sections],
    );

    const chrome: CellChrome = useMemo(
        () => ({
            onOpenFile,
            selection,
            showFileSize,
            previewRotationById,
            captionById,
            changedIds,
        }),
        [
            captionById,
            changedIds,
            onOpenFile,
            previewRotationById,
            selection,
            showFileSize,
        ],
    );

    const viewOrderKey = useMemo(() => {
        if (!useMasonry) {
            return "";
        }
        const sectionsKey = (sections ?? [])
            .map((section) => `${section.start}:${section.label}`)
            .join("|");
        const collapsedKey = [...collapsedLabels].join("|");
        return `${masonryViewOrderKey(files)}|${sectionsKey}|${collapsedKey}`;
    }, [collapsedLabels, files, sections, useMasonry]);

    // Block taps while order/geometry settles (ghost opens on remount / sort).
    // Stale readyToken keeps pointer-events off until two rAFs land — no sync setState.
    const settleToken = `${viewOrderKey}|${gridWidth}|${files.length}|${thumbnailMode}`;
    const [readyToken, setReadyToken] = useState("");
    useEffect(() => {
        if (files.length === 0 || gridWidth <= 0) {
            return;
        }
        let cancelled = false;
        let innerRaf = 0;
        const outerRaf = requestAnimationFrame(() => {
            innerRaf = requestAnimationFrame(() => {
                if (!cancelled) {
                    setReadyToken(settleToken);
                }
            });
        });
        return (): void => {
            cancelled = true;
            cancelAnimationFrame(outerRaf);
            if (innerRaf !== 0) {
                cancelAnimationFrame(innerRaf);
            }
        };
    }, [files.length, thumbnailMode, gridWidth, settleToken]);
    const interactionsReady =
        readyToken === settleToken && files.length > 0 && gridWidth > 0;

    const resolveMarqueeFileIds = useCallback(
        (rect: MarqueeRect): number[] => {
            if (rect.width < 8 && rect.height < 8) {
                return [];
            }
            if (useMasonry) {
                const layout = masonryLayoutRef.current;
                return layout ?
                    masonryItemsInMarquee(layout.items, rect).map((id) => Number(id)) :
                    [];
            }
            const layout = computeThumbnailGridLayout(gridWidth, galleryColumns);
            const indices = gridIndicesInContentMarquee(
                files.length,
                layout.columns,
                layout.rowHeight,
                layout.itemSize,
                layout.paddingInline,
                layout.gap,
                rect,
            );
            return indices.map((index) => files[index]!.id);
        },
        [files, galleryColumns, useMasonry, gridWidth],
    );

    const getBaselineIds = useCallback(
        (): Iterable<number> =>
            selection?.observeStoreSelection ?
                useSelectionStore.getState().selectedIds :
                (selection?.selectedIds ?? []),
        [selection?.observeStoreSelection, selection?.selectedIds],
    );

    const { containerProps, overlayProps } = useGridMarquee({
        resolveIds: resolveMarqueeFileIds,
        selection,
        getBaselineIds,
        scrollControllerRef,
        footerInsetPx,
    });

    const focusRequest = useUIStore((s) =>
        followFocusRequests ? s.gridFocusRequest : undefined);
    const clearGridFocusRequest = useUIStore((s) => s.clearGridFocusRequest);
    const focusIndex = useMemo(
        () =>
            focusRequest ?
                files.findIndex((file) => file.id === focusRequest.fileId) :
                -1,
        [files, focusRequest],
    );

    // A focused file inside a collapsed date section needs the section open.
    useEffect(() => {
        if (focusIndex < 0) {
            return;
        }
        let owner: GridSection | undefined;
        for (const section of sections ?? []) {
            if (section.start <= focusIndex) {
                owner = section;
            }
        }
        if (!owner || !collapsedLabels.has(owner.label)) {
            return;
        }
        const label = owner.label;
        const frame = requestAnimationFrame(() => {
            toggleSection(label);
        });
        return (): void => {
            cancelAnimationFrame(frame);
        };
    }, [collapsedLabels, focusIndex, sections, toggleSection]);

    // Files recompute asynchronously after a sort change, so the request stays
    // alive until `files` has been stable for a moment. If the file never
    // shows up, it is hidden by the active filter.
    useEffect(() => {
        if (!focusRequest || files.length === 0) {
            return;
        }
        const timer = window.setTimeout(() => {
            if (focusIndex < 0 && focusRequest.announceMissing) {
                toast.message("That photo is hidden by the current filter.");
            }
            clearGridFocusRequest();
        }, FOCUS_SETTLE_MS);
        return (): void => {
            window.clearTimeout(timer);
        };
    }, [clearGridFocusRequest, files, focusIndex, focusRequest]);
    const focusFileId = focusIndex >= 0 ? focusRequest?.fileId : undefined;

    if (files.length === 0) {
        return (
            <Empty className="flex-1 border-0">
                <EmptyHeader>
                    <EmptyMedia variant="icon">
                        <Images />
                    </EmptyMedia>
                    <EmptyTitle>No photos in this view</EmptyTitle>
                    <EmptyDescription>
                        {selection ?
                            "No compressible files match the current filter." :
                            "Try another album or clear tag filters."}
                    </EmptyDescription>
                </EmptyHeader>
            </Empty>
        );
    }

    return (
        <div
            {...containerProps}
            className="relative min-h-0 flex-1 select-none overflow-hidden"
            style={{
                // Scrollers are pan-y; an armed marquee blocks the pan itself
                // (see use-marquee-selection).
                pointerEvents: interactionsReady ? "auto" : "none",
            }}
        >
            <AutoSizer
                onResize={({ width }: { width: number }) => {
                    setGridWidth(width);
                }}
            >
                {({ height, width }: { height: number; width: number }) =>
                    useMasonry ? (
                        <SizedMasonryGrid
                            files={files}
                            width={width}
                            height={height}
                            columns={galleryColumns}
                            chrome={chrome}
                            footerInsetPx={footerInsetPx}
                            scrollControllerRef={scrollControllerRef}
                            layoutRef={masonryLayoutRef}
                            viewOrderKey={viewOrderKey}
                            sections={sections}
                            collapsedLabels={collapsedLabels}
                            onToggleSection={toggleSection}
                            onSetAllCollapsed={setAllSectionsCollapsed}
                            squareTiles={!fitTiles}
                            focusFileId={focusFileId}
                            footer={footer}
                        />
                    ) : (
                        <SizedGrid
                            files={files}
                            width={width}
                            height={height}
                            columns={galleryColumns}
                            chrome={chrome}
                            footerInsetPx={footerInsetPx}
                            listRef={listRef}
                            scrollControllerRef={scrollControllerRef}
                            focusFileId={focusFileId}
                        />
                    )}
            </AutoSizer>
            <div {...overlayProps} />
        </div>
    );
});
