import { beforeEach, describe, expect, it, vi } from "vitest";

const saved = vi.hoisted(() => new Map<string, string[]>());
vi.mock("@/lib/cache-key", () => ({ hasSessionCacheKey: () => true }));
vi.mock("@/db/kv", () => ({
    loadKv: vi.fn(async (key: string) => saved.get(key)),
    saveKv: vi.fn(async (key: string, value: string[]) => {
        saved.set(key, value);
    }),
}));

import { runSessionResets } from "@/lib/session-lifecycle";
import {
    incorrectTagDismissals,
    missingTagDismissals,
} from "../tag-check-dismissal-store";

describe("tag check dismissals", () => {
    beforeEach(() => {
        runSessionResets();
        saved.clear();
    });

    it("adds to what was saved before", async () => {
        saved.set("missingTagDismissals", ["1:cat"]);
        await missingTagDismissals.setDismissed(["2:cat", "3:cat"], true);
        expect(saved.get("missingTagDismissals")).toEqual([
            "1:cat",
            "2:cat",
            "3:cat",
        ]);
    });

    it("takes a dismissal back", async () => {
        await missingTagDismissals.setDismissed(["1:cat", "2:cat"], true);
        await missingTagDismissals.setDismissed(["1:cat"], false);
        expect([...missingTagDismissals.useStore.getState().entries]).toEqual([
            "2:cat",
        ]);
        expect(saved.get("missingTagDismissals")).toEqual(["2:cat"]);
    });

    it("keeps the two checks apart", async () => {
        await incorrectTagDismissals.setDismissed(["1:cat"], true);
        expect(missingTagDismissals.useStore.getState().entries.size).toBe(0);
        expect(saved.has("missingTagDismissals")).toBe(false);
    });
});
