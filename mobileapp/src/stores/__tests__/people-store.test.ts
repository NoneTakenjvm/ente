import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PeopleIndex } from "@/lib/people-evidence";
import { runSessionResets } from "@/lib/session-lifecycle";
import { syncPeople, usePeopleStore } from "../people-store";

const mocks = vi.hoisted(() => ({
    cacheKey: undefined as string | undefined,
    /** Lets the pull that is running finish. */
    finishPull: undefined as ((people?: PeopleIndex) => void) | undefined,
}));

vi.mock("@/lib/cache-key", () => ({
    hasSessionCacheKey: () => mocks.cacheKey !== undefined,
    getSessionCacheKey: () => mocks.cacheKey,
}));
vi.mock("@/lib/sync/pull-people", () => ({
    hydratePeople: async () => new Map(),
    pullPeople: () =>
        new Promise((resolve) => {
            mocks.finishPull = resolve;
        }),
}));

const people: PeopleIndex = new Map([["a", new Set([1, 2])]]);

beforeEach(() => {
    mocks.cacheKey = "key";
    usePeopleStore.getState().reset();
});

describe("syncPeople", () => {
    it("puts pulled people in the store", async () => {
        const sync = syncPeople();
        mocks.finishPull!(people);
        await sync;
        expect(usePeopleStore.getState().entries).toEqual(people);
    });

    it("keeps the store as it is when nothing changed", async () => {
        usePeopleStore.getState().setEntries(people);
        const sync = syncPeople();
        mocks.finishPull!();
        await sync;
        expect(usePeopleStore.getState().entries).toEqual(people);
    });

    it.each([undefined, "key of another account"])(
        "drops people that arrive after the session ended (now: %s)",
        async (cacheKey) => {
            const sync = syncPeople();
            mocks.cacheKey = cacheKey;
            runSessionResets();
            mocks.finishPull!(people);
            await sync;
            const { entries, isHydrated } = usePeopleStore.getState();
            expect(entries.size).toBe(0);
            expect(isHydrated).toBe(false);
        },
    );
});
