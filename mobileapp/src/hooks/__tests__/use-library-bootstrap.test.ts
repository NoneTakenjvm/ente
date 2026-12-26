/**
 * @vitest-environment happy-dom
 */
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    authenticated: false,
    restored: Promise.resolve(),
    library: {
        bootstrapFromCache: vi.fn(async () => true),
        syncRemote: vi.fn(async () => undefined),
    },
}));
vi.mock("@/stores/session-store", () => ({
    ensureSessionRestored: () => mocks.restored,
    isSessionAuthenticated: () => mocks.authenticated,
}));
vi.mock("@/stores/library-store", () => ({
    useLibraryStore: (select: (state: unknown) => unknown) =>
        select(mocks.library),
}));
vi.mock("@/lib/derived-replace-outbox", () => ({
    hydrateDerivedReplaceOutbox: vi.fn(async () => undefined),
}));
vi.mock("@/lib/library-outbox-context", () => ({ libraryOutboxContext: {} }));
vi.mock("@/lib/outbox-runner", () => ({ startOutboxRunner: vi.fn() }));

import { useLibraryBootstrap } from "@/hooks/use-library-bootstrap";
import { runSessionResets } from "@/lib/session-lifecycle";
import { renderHook } from "./render-hook";

describe("useLibraryBootstrap", () => {
    beforeEach(() => {
        runSessionResets();
        vi.clearAllMocks();
        mocks.authenticated = false;
        mocks.restored = Promise.resolve();
    });

    it("loads the library once the session is back after a page reload", async () => {
        let restore = (): void => undefined;
        mocks.restored = new Promise((resolve) => {
            restore = resolve;
        });
        const loaded = await renderHook(() => useLibraryBootstrap());
        expect(mocks.library.bootstrapFromCache).not.toHaveBeenCalled();
        expect(loaded.current).toBe(false);

        await act(async () => {
            mocks.authenticated = true;
            restore();
        });
        expect(mocks.library.bootstrapFromCache).toHaveBeenCalledOnce();
        expect(mocks.library.syncRemote).toHaveBeenCalledOnce();
        expect(loaded.current).toBe(true);
    });

    it("loads nothing while signed out", async () => {
        const loaded = await renderHook(() => useLibraryBootstrap());
        expect(mocks.library.bootstrapFromCache).not.toHaveBeenCalled();
        expect(loaded.current).toBe(false);
    });
});
