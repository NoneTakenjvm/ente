import { hydrateMissingTagDismissals } from "@/lib/missing-tags";
import { createIndexStore } from "./create-index-store";

/** Missing tag suggestions the user said no to, as `missingTagKey` strings. */
export const useMissingTagDismissalStore = createIndexStore<Set<string>>(
    () => new Set(),
    hydrateMissingTagDismissals,
);
