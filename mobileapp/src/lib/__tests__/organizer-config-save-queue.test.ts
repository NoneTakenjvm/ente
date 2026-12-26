import { beforeEach, describe, expect, it, vi } from "vitest";

const patchOrganizerConfig = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/core", () => ({ getEnteCore: () => ({ patchOrganizerConfig }) }));
vi.mock("@/core/organizer-config", () => ({
    isOrganizerConfigBootstrapped: () => true,
}));

import {
    enqueueOrganizerConfigPatch,
    flushOrganizerConfigQueueIfReady,
    markOrganizerConfigLoaded,
    withPendingOrganizerConfigPatch,
} from "@/lib/organizer-config-save-queue";
import { defaultOrganizerAppConfig } from "@/lib/organizer-config";
import { runSessionResets } from "@/lib/session-lifecycle";

describe("organizer config save queue", () => {
    beforeEach(() => {
        runSessionResets();
        patchOrganizerConfig.mockReset().mockResolvedValue(undefined);
    });

    it("saves a change once the saved config is loaded", async () => {
        markOrganizerConfigLoaded();
        enqueueOrganizerConfigPatch({ pinnedTags: ["cat"] });
        await flushOrganizerConfigQueueIfReady();
        expect(patchOrganizerConfig).toHaveBeenCalledExactlyOnceWith({
            pinnedTags: ["cat"],
        });
    });

    it("never replaces saved values before they are loaded", async () => {
        enqueueOrganizerConfigPatch({ pinnedTags: ["cat"] });
        markOrganizerConfigLoaded();
        await flushOrganizerConfigQueueIfReady();
        expect(patchOrganizerConfig).not.toHaveBeenCalled();
    });

    it("waits for the saved config again after a lock", async () => {
        markOrganizerConfigLoaded();
        runSessionResets();
        enqueueOrganizerConfigPatch({ registeredTags: ["cat"] });
        await flushOrganizerConfigQueueIfReady();
        expect(patchOrganizerConfig).not.toHaveBeenCalled();
    });

    it("adds a change that could not be saved to a pulled config", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        markOrganizerConfigLoaded();
        patchOrganizerConfig.mockRejectedValue(new Error("offline"));
        enqueueOrganizerConfigPatch({ pinnedTags: ["cat"] });
        await flushOrganizerConfigQueueIfReady();

        const pulled = { ...defaultOrganizerAppConfig(), pinnedTags: ["dog"] };
        expect(withPendingOrganizerConfigPatch(pulled)).toEqual({
            ...pulled,
            pinnedTags: ["cat"],
        });
    });

    it("saves values that are merged at any time", async () => {
        enqueueOrganizerConfigPatch({ mediaJobs: { job: null } });
        await flushOrganizerConfigQueueIfReady();
        expect(patchOrganizerConfig).toHaveBeenCalledExactlyOnceWith({
            mediaJobs: { job: null },
        });
    });
});
