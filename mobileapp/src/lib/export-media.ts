import type { EnteFile } from "ente-media/file";
import { blobFromUint8Array } from "@/lib/bytes-blob";
import { loadMediaBytesForEdit } from "@/lib/load-media-bytes";
import { mimeTypeForFile } from "@/lib/media-kind";

/**
 * Decrypt the original bytes of a library file into a {@link File} named after
 * its title, ready for {@link saveToPhotos}.
 */
export const prepareExportFile = async (
    file: EnteFile,
    signal?: AbortSignal,
): Promise<File> => {
    const bytes = await loadMediaBytesForEdit(file, undefined, signal);
    const type = mimeTypeForFile(file);
    return new File([blobFromUint8Array(bytes, type)], file.metadata.title, {
        type,
    });
};

/**
 * Offer the file to the device: the share sheet where it can share files
 * (iOS "Save Image" / "Save Video"), otherwise a plain download. Cancelling
 * the share sheet resolves normally.
 *
 * Must be called synchronously from a user gesture; Safari rejects
 * `navigator.share` after a long await.
 */
export const saveToPhotos = async (file: File): Promise<void> => {
    if (navigator.canShare?.({ files: [file] })) {
        try {
            await navigator.share({ files: [file] });
        } catch (error: unknown) {
            if (!(error instanceof DOMException && error.name === "AbortError")) {
                throw error;
            }
        }
        return;
    }
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    link.click();
    window.setTimeout(() => {
        URL.revokeObjectURL(url);
    }, 60_000);
};
