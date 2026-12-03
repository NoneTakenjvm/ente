import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { plural } from "@/lib/format";
import { suggestRotationFixes } from "@/lib/rotation-suggest";
import type { EnteFile } from "ente-media/file";
import { useEmbeddingIndexStore } from "@/stores/embedding-index-store";
import { useSelectionStore } from "@/stores/selection-store";
import { useUIStore } from "@/stores/ui-store";

/**
 * While the Rotate tool is open on the "Needs rotating" sort, check the top
 * photos from four angles and add a draft for each one that needs turning.
 * Drafts already tapped are kept. Leaving the tool or the sort stops the check.
 *
 * @param files the grid's files in display order (read when the check starts)
 */
export const useRotationSuggestions = (files: EnteFile[]): void => {
    const rotateMode = useSelectionStore((s) => s.mode === "rotate");
    const rotationSort = useUIStore((s) => s.ordering?.kind === "rotation");
    const active = rotateMode && rotationSort;
    const embeddingHydrated = useEmbeddingIndexStore((s) => s.isHydrated);
    const filesRef = useRef(files);

    // Declared first so the check below starts from the current order.
    useEffect(() => {
        filesRef.current = files;
    }, [files]);

    useEffect(() => {
        if (!active || !embeddingHydrated) {
            return;
        }
        const abort = new AbortController();
        const toastId = toast.loading("Checking which way photos face…");
        let suggested = 0;
        let finished = false;
        suggestRotationFixes(
            filesRef.current,
            useEmbeddingIndexStore.getState().entries,
            abort.signal,
            ({ fileId, fix, checked, total }) => {
                if (fix) {
                    suggested += 1;
                    useSelectionStore.getState().suggestRotation(fileId, fix);
                }
                toast.loading(`Checking which way photos face… ${checked}/${total}`, {
                    id: toastId,
                });
            },
        )
            .then(() => {
                if (abort.signal.aborted) {
                    return;
                }
                finished = true;
                if (suggested > 0) {
                    toast.success(
                        `Suggested a rotation for ${plural(suggested, "photo")}. Check them, then Apply.`,
                        { id: toastId },
                    );
                } else {
                    toast.message("No rotations to suggest", { id: toastId });
                }
            })
            .catch((error: unknown) => {
                console.warn("Rotation check failed", error);
                if (!abort.signal.aborted) {
                    finished = true;
                    toast.error("Could not check photo direction", { id: toastId });
                }
            });
        return (): void => {
            abort.abort();
            if (!finished) {
                toast.dismiss(toastId);
            }
        };
    }, [active, embeddingHydrated]);
};
