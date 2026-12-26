import type { StoreApi, UseBoundStore } from "zustand";
import { loadKv, saveKv } from "@/db/kv";
import { createIndexStore, type IndexStoreState } from "./create-index-store";

/** Suggestions of one tag check that the user dismissed, as `tagCheckKey`s. */
export interface TagCheckDismissals {
    useStore: UseBoundStore<StoreApi<IndexStoreState<ReadonlySet<string>>>>;
    /** Dismiss suggestions, or list them again, and save that encrypted. */
    setDismissed: (keys: readonly string[], dismissed: boolean) => Promise<void>;
}

const createDismissals = (
    kvKey: "missingTagDismissals" | "incorrectTagDismissals",
): TagCheckDismissals => {
    const useStore = createIndexStore<ReadonlySet<string>>(
        () => new Set(),
        async () => new Set(await loadKv(kvKey)),
    );
    return {
        useStore,
        setDismissed: async (keys, dismissed): Promise<void> => {
            // Load what is saved first, so this write can't drop it.
            await useStore.getState().ensureHydrated();
            const next = new Set(useStore.getState().entries);
            for (const key of keys) {
                if (dismissed) {
                    next.add(key);
                } else {
                    next.delete(key);
                }
            }
            useStore.getState().setEntries(next);
            await saveKv(kvKey, [...next]);
        },
    };
};

export const missingTagDismissals = createDismissals("missingTagDismissals");

export const incorrectTagDismissals = createDismissals(
    "incorrectTagDismissals",
);
