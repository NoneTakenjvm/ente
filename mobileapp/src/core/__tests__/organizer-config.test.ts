import { beforeEach, describe, expect, it } from "vitest";
import type { Collection } from "ente-media/collection";
import type { HttpClient } from "../api/http";
import type { CoreSession } from "../session";
import {
    bootstrapOrganizerConfig,
    getOrganizerConfigCollection,
    resetOrganizerConfigState,
} from "../organizer-config";

const pulled = (version: number, id = 10): Collection =>
    ({
        id,
        owner: { id: 1 },
        magicMetadata: { version, data: { _organizer_role: "app_config" } },
    }) as unknown as Collection;

const bootstrap = (collection: Collection): Promise<unknown> =>
    bootstrapOrganizerConfig(
        {} as HttpClient,
        {} as CoreSession,
        [collection],
        1,
    );

describe("bootstrapOrganizerConfig", () => {
    beforeEach(resetOrganizerConfigState);

    it("follows changes from other devices", async () => {
        const latest = pulled(4);
        await bootstrap(pulled(3));
        await bootstrap(latest);
        expect(getOrganizerConfigCollection()).toBe(latest);
    });

    it("switches to a collection that took the place of a deleted one", async () => {
        const other = pulled(1, 11);
        await bootstrap(pulled(3));
        await bootstrap(other);
        expect(getOrganizerConfigCollection()).toBe(other);
    });

    it("keeps a copy saved here while an older one was pulled", async () => {
        const saved = pulled(3);
        await bootstrap(saved);
        await bootstrap(pulled(2));
        expect(getOrganizerConfigCollection()).toBe(saved);
    });
});
