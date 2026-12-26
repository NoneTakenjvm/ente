import { useEffect, type JSX } from "react";
import { ChevronLeft } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { FilteredMediaView } from "@/components/FilteredMediaView";
import { GalleryToolsMenu } from "@/components/GalleryToolsMenu";
import { Button } from "@/components/ui/button";
import { plural } from "@/lib/format";
import { confirmDiscardToolDrafts, enableStamp } from "@/lib/selection";
import { useLibraryStore } from "@/stores/library-store";

interface TagCheckGalleryProps {
    tag: string;
    /** The photos to go through; the list stays the same while it is open. */
    fileIds: number[];
    hint: string;
    isOpen: (fileId: number) => boolean;
    onClose: () => void;
    onDismiss: (fileIds: number[]) => void;
}

/**
 * The photos of one tag in a full-screen gallery, with the stamp tool on for the
 * tag. Stamped photos stay in view, so a second tap undoes the first.
 */
export function TagCheckGallery({
    tag,
    fileIds,
    hint,
    isOpen,
    onClose,
    onDismiss,
}: TagCheckGalleryProps): JSX.Element {
    const files = useLibraryStore(
        useShallow((s) =>
            fileIds.flatMap((fileId) => s.getCurrentFile(fileId) ?? [])),
    );
    const openIds = files.map((file) => file.id).filter(isOpen);

    useEffect(() => {
        enableStamp([tag]);
    }, [tag]);

    return (
        <div
            className="fixed inset-0 z-50 flex flex-col bg-background"
            role="dialog"
            aria-modal="true"
            aria-label={`Photos of ${tag}`}
        >
            <header className="flex shrink-0 items-center gap-2 border-b border-border px-4 pt-[calc(0.75rem+env(safe-area-inset-top))] pb-3">
                <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Back to the list"
                    onClick={() => {
                        if (confirmDiscardToolDrafts()) {
                            onClose();
                        }
                    }}
                >
                    <ChevronLeft />
                </Button>
                <div className="min-w-0 flex-1">
                    <h2 className="truncate font-medium">{tag}</h2>
                    <p className="truncate text-xs text-muted-foreground">
                        {hint}
                    </p>
                </div>
                <GalleryToolsMenu />
            </header>
            <FilteredMediaView
                files={files}
                footer={
                    <Button
                        type="button"
                        onClick={() => {
                            if (confirmDiscardToolDrafts()) {
                                onDismiss(openIds);
                                onClose();
                            }
                        }}
                    >
                        {openIds.length > 0 ?
                            `Dismiss the other ${plural(openIds.length, "photo")}` :
                            "Done"}
                    </Button>
                }
            />
        </div>
    );
}
