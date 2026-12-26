import { getSessionCacheKey, hasSessionCacheKey } from "@/lib/cache-key";
import type { PeopleIndex } from "@/lib/people-evidence";
import { hydratePeople, pullPeople } from "@/lib/sync/pull-people";
import { createIndexStore } from "./create-index-store";

/** Which photos the people named in Ente are on. */
export const usePeopleStore = createIndexStore<PeopleIndex>(
    () => new Map(),
    hydratePeople,
);

/** Pull changes from Ente. Without them the lists are only a little older. */
export const syncPeople = async (): Promise<void> => {
    try {
        const cacheKey = getSessionCacheKey();
        const people = await pullPeople(cacheKey);
        // Locked, signed out or another account by now: the lists stay out.
        const isSameSession =
            hasSessionCacheKey() && getSessionCacheKey() === cacheKey;
        if (people && isSameSession) {
            usePeopleStore.getState().setEntries(people);
        }
    } catch {
        // The error could quote decrypted text, so it is not logged.
        console.warn("[people] could not update from Ente");
    }
};
