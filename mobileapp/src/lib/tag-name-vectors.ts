import { toast } from "sonner";
import { loadKv, saveKv } from "@/db/kv";
import { photoTextPrompt } from "@/lib/clip-text";
import {
    KIT_EMBEDDING_MODEL_ID,
    embedTextInWorker,
    releaseTextModel,
} from "@/lib/kit-embedding";
import { registerReset } from "@/lib/session-lifecycle";
import { mayLoadTextModelUnasked } from "@/lib/text-model-guard";

/** Replaced on logout, so that a read cut off by it changes nothing after. */
interface NameVectors {
    byName: Map<string, Float32Array>;
    /** The model failed; not tried again until the next start. */
    modelFailed: boolean;
}

let nameVectors: Promise<NameVectors> | undefined;

/** The last read; the next one waits for it and skips the names it read. */
let reading: Promise<void> = Promise.resolve();

/**
 * CLIP text vectors of tag names. Each name is read once and saved, so the
 * large text model is in memory only while there are new names, and only for a
 * moment. Names it could not read are missing from the result.
 */
export const loadTagNameVectors = async (
    tagNames: readonly string[],
): Promise<ReadonlyMap<string, Float32Array>> => {
    nameVectors ??= loadSavedVectors();
    const vectors = await nameVectors;
    const isNew = (name: string): boolean => !vectors.byName.has(name);
    if (tagNames.some(isNew)) {
        reading = reading.then(() =>
            readNames(tagNames.filter(isNew), vectors));
        await reading;
    }
    return vectors.byName;
};

const readNames = async (
    names: readonly string[],
    vectors: NameVectors,
): Promise<void> => {
    if (
        names.length === 0 ||
        vectors.modelFailed ||
        !mayLoadTextModelUnasked()
    ) {
        return;
    }
    const toastId = toast.loading("Reading tag names…");
    // All at once: a photo scan may get its turn between separate requests, and
    // the model would have to be loaded again after it.
    const replies = await Promise.allSettled(
        names.map((name) => embedTextInWorker(photoTextPrompt([name]))),
    );
    releaseTextModel();
    toast.dismiss(toastId);
    replies.forEach((reply, index) => {
        if (reply.status === "fulfilled") {
            vectors.byName.set(names[index]!, reply.value);
        } else if (!vectors.modelFailed) {
            vectors.modelFailed = true;
            console.warn("Tag names unavailable", reply.reason);
        }
    });
    try {
        await saveKv("tagNameVectors", {
            modelId: KIT_EMBEDDING_MODEL_ID,
            byTag: Object.fromEntries(
                [...vectors.byName].map(([name, vector]) => [name, [...vector]]),
            ),
        });
    } catch (error: unknown) {
        console.warn("Tag names not saved", error);
    }
};

/** Failing to load only means reading the names again. */
const loadSavedVectors = async (): Promise<NameVectors> => {
    const saved = await loadKv("tagNameVectors").catch((error: unknown) => {
        console.warn("Saved tag names unavailable", error);
        return undefined;
    });
    return {
        byName: new Map(
            saved?.modelId === KIT_EMBEDDING_MODEL_ID ?
                Object.entries(saved.byTag).map(([name, vector]) => [
                    name,
                    Float32Array.from(vector),
                ]) :
                [],
        ),
        modelFailed: false,
    };
};

registerReset(() => {
    nameVectors = undefined;
});
