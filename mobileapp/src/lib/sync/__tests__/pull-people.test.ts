import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PersonChange } from "@/core/api/people";
import { hydratePeople, pullPeople } from "../pull-people";

const mocks = vi.hoisted(() => ({
    kv: {} as Record<string, unknown>,
    /** The key that `kv` was encrypted with. */
    savedWith: "key",
    changes: [] as unknown[],
}));

vi.mock("@/db/kv", () => ({
    loadKv: async (key: string, cacheKey: string) => {
        if (cacheKey !== mocks.savedWith) {
            throw new Error("unreadable");
        }
        return mocks.kv[key];
    },
    saveKv: async (key: string, value: unknown, cacheKey: string) => {
        mocks.savedWith = cacheKey;
        mocks.kv[key] = structuredClone(value);
    },
}));
vi.mock("@/lib/cache-key", () => ({ getSessionCacheKey: () => "key" }));
vi.mock("@/core", () => ({
    getEnteCore: () => ({
        getPeopleChanges: async (sinceTime: number) =>
            (mocks.changes as PersonChange[]).filter(
                ({ updatedAt }) => updatedAt > sinceTime,
            ),
    }),
}));

beforeEach(() => {
    mocks.kv = {};
    mocks.changes = [];
    mocks.savedWith = "key";
});

describe("pullPeople", () => {
    it("saves what changed and starts there next time", async () => {
        mocks.changes = [
            { id: "a", updatedAt: 5, fileIds: [1, 2] },
            { id: "b", updatedAt: 6, fileIds: [3] },
        ];
        const people = new Map([
            ["a", new Set([1, 2])],
            ["b", new Set([3])],
        ]);
        expect(await pullPeople("key")).toEqual(people);
        expect(await hydratePeople()).toEqual(people);
        expect(await pullPeople("key")).toBeUndefined();
    });

    it("updates people, and drops those without photos", async () => {
        mocks.kv.people = {
            updatedAt: 6,
            fileIdsByPerson: { a: [1, 2], b: [3], c: [4] },
        };
        mocks.changes = [
            { id: "a", updatedAt: 7, fileIds: [1, 2, 8] },
            { id: "b", updatedAt: 8, fileIds: [] },
        ];
        expect(await pullPeople("key")).toEqual(
            new Map([
                ["a", new Set([1, 2, 8])],
                ["c", new Set([4])],
            ]),
        );
        expect(mocks.kv.people).toMatchObject({ updatedAt: 8 });
    });

    it("starts over when the saved people belong to another account", async () => {
        mocks.kv.people = { updatedAt: 6, fileIdsByPerson: { b: [1] } };
        mocks.savedWith = "other key";
        mocks.changes = [{ id: "a", updatedAt: 6, fileIds: [1, 2] }];
        expect(await hydratePeople()).toEqual(new Map());
        expect(await pullPeople("key")).toEqual(
            new Map([["a", new Set([1, 2])]]),
        );
        expect(mocks.savedWith).toBe("key");
    });

    it("saves nothing for an account without people", async () => {
        expect(await pullPeople("key")).toBeUndefined();
        expect(mocks.kv).toEqual({});
        expect(await hydratePeople()).toEqual(new Map());
    });
});
