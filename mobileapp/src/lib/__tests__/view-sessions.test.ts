import { describe, expect, it } from "vitest";
import {
    beginViewOnSession,
    createEmptySession,
    endViewOnSession,
    formatSessionDuration,
    formatSessionLore,
    mergeCloudViewSessions,
    parseCloudViewSessions,
    pickResumeSession,
    remapSessionFileId,
    recomputeSessionEndTime,
    sessionSpanMs,
    shouldResumeSession,
    totalFocusByFile,
    VIEW_SESSION_RESUME_MS,
    type ViewSession,
} from "@/lib/view-sessions";

describe("view-sessions", () => {
    it("sums focus time and views per file, sorted by either stat", () => {
        const sessions: ViewSession[] = [
            {
                id: "a",
                startedAt: 0,
                endTime: 900,
                views: [
                    { fileId: 1, openedAt: 0, closedAt: 100 },
                    { fileId: 2, openedAt: 100, closedAt: 400 },
                    { fileId: 1, openedAt: 400, closedAt: 900 },
                ],
            },
            {
                id: "b",
                startedAt: 1000,
                endTime: 1200,
                views: [{ fileId: 2, openedAt: 1000, closedAt: 1200 }],
            },
        ];
        expect(totalFocusByFile(sessions)).toEqual([
            { fileId: 1, focusMs: 600, focusCount: 2 },
            { fileId: 2, focusMs: 500, focusCount: 2 },
        ]);
        sessions[1]!.views.push({ fileId: 2, openedAt: 1200, closedAt: 1210 });
        expect(
            totalFocusByFile(sessions, "count").map((total) => total.fileId),
        ).toEqual([2, 1]);
    });

    it("appends views and skips consecutive same file", () => {
        let session = createEmptySession(1000, "s1");
        const first = beginViewOnSession(session, 10, 1100);
        expect(first.kind).toBe("appended");
        session = first.session;
        session = endViewOnSession(session, 10, 1500, "appended");

        const again = beginViewOnSession(session, 10, 2000);
        expect(again.kind).toBe("consecutive");
        session = endViewOnSession(again.session, 10, 2500, "consecutive");
        expect(session.views).toHaveLength(1);
        expect(session.endTime).toBe(2500);
    });

    it("appends when the same file returns after another", () => {
        let session = createEmptySession(1000, "s1");
        session = beginViewOnSession(session, 10, 1100).session;
        session = endViewOnSession(session, 10, 1200, "appended");
        session = beginViewOnSession(session, 20, 1300).session;
        session = endViewOnSession(session, 20, 1400, "appended");
        session = beginViewOnSession(session, 10, 1500).session;
        session = endViewOnSession(session, 10, 1600, "appended");
        expect(session.views.map((v) => v.fileId)).toEqual([10, 20, 10]);
    });

    it("does not treat empty sessions as persisted", () => {
        const session = createEmptySession(1000, "s1");
        expect(session.persisted).toBe(false);
        expect(session.views).toHaveLength(0);
    });

    it("resumes within 30 minutes and starts new after", () => {
        const sessions: ViewSession[] = [
            {
                id: "old",
                startedAt: 1,
                endTime: 1000,
                views: [
                    { fileId: 1, openedAt: 500, closedAt: 1000 },
                ],
            },
        ];
        expect(shouldResumeSession(1000, 1000 + VIEW_SESSION_RESUME_MS)).toBe(
            true,
        );
        expect(
            shouldResumeSession(1000, 1000 + VIEW_SESSION_RESUME_MS + 1),
        ).toBe(false);
        expect(pickResumeSession(sessions, 1000 + 15 * 60 * 1000)?.id).toBe(
            "old",
        );
        expect(
            pickResumeSession(sessions, 1000 + VIEW_SESSION_RESUME_MS + 1),
        ).toBeUndefined();
    });

    it("remaps file ids after replace", () => {
        const session = recomputeSessionEndTime({
            id: "s1",
            startedAt: 1,
            endTime: 300,
            views: [
                { fileId: 10, openedAt: 100, closedAt: 150 },
                { fileId: 20, openedAt: 200, closedAt: 300 },
                { fileId: 10, openedAt: 250, closedAt: 280 },
            ],
        });
        const remapped = remapSessionFileId(session, 10, 99);
        expect(remapped.views.map((v) => v.fileId)).toEqual([99, 20, 99]);
    });

    it("formats lore and duration", () => {
        const session: ViewSession = {
            id: "s1",
            startedAt: 0,
            endTime: 125_000,
            views: [
                { fileId: 1, openedAt: 5_000, closedAt: 10_000 },
                { fileId: 2, openedAt: 20_000, closedAt: 125_000 },
            ],
        };
        expect(sessionSpanMs(session)).toBe(120_000);
        expect(formatSessionDuration(120_000)).toBe("2m");
        expect(formatSessionLore(session)).toBe("2 images · 2m");
        expect(formatSessionDuration(3_500)).toBe("4s");
        expect(formatSessionDuration(3_660_000)).toBe("1h 1m");
    });

    it("LWW-merges cloud sessions and honours tombstones", () => {
        const older: ViewSession = {
            id: "a",
            startedAt: 1,
            endTime: 100,
            views: [{ fileId: 1, openedAt: 50, closedAt: 100 }],
        };
        const newer: ViewSession = {
            ...older,
            endTime: 200,
            views: [
                { fileId: 1, openedAt: 50, closedAt: 100 },
                { fileId: 2, openedAt: 150, closedAt: 200 },
            ],
        };
        const other: ViewSession = {
            id: "b",
            startedAt: 10,
            endTime: 50,
            views: [{ fileId: 3, openedAt: 20, closedAt: 50 }],
        };
        const merged = mergeCloudViewSessions(
            { sessions: [older, other] },
            { sessions: [newer] },
        );
        expect(merged.sessions.map((s) => s.id).sort()).toEqual(["a", "b"]);
        expect(merged.sessions.find((s) => s.id === "a")?.endTime).toBe(200);

        const deleted = mergeCloudViewSessions(
            { sessions: [newer], tombstones: [{ id: "b", deletedAt: 80 }] },
            { sessions: [other] },
        );
        expect(deleted.sessions.map((s) => s.id)).toEqual(["a"]);
        expect(deleted.tombstones?.some((t) => t.id === "b")).toBe(true);
    });

    it("tombstone loses when session endTime is newer", () => {
        const session: ViewSession = {
            id: "a",
            startedAt: 1,
            endTime: 500,
            views: [{ fileId: 1, openedAt: 100, closedAt: 500 }],
        };
        const merged = mergeCloudViewSessions(
            { sessions: [session] },
            { sessions: [], tombstones: [{ id: "a", deletedAt: 200 }] },
        );
        expect(merged.sessions).toHaveLength(1);
        expect(merged.tombstones ?? []).toHaveLength(0);
    });

    it("writes derived aggregates into the cloud copy", () => {
        const merged = mergeCloudViewSessions(
            {
                sessions: [
                    {
                        id: "a",
                        startedAt: 1,
                        endTime: 300,
                        views: [
                            { fileId: 10, openedAt: 100, closedAt: 150 },
                            { fileId: 20, openedAt: 200, closedAt: 300 },
                            { fileId: 10, openedAt: 250, closedAt: 280 },
                        ],
                    },
                ],
            },
            undefined,
        );
        expect(merged.sessions[0]).toMatchObject({
            totalViewTimeMs: 180,
            totalViews: 3,
            uniqueFileIds: [10, 20],
            lastViewedFileId: 10,
        });
    });

    it("parse preserves consecutive endTime bumps", () => {
        const raw = {
            sessions: [
                {
                    id: "a",
                    startedAt: 1,
                    endTime: 900,
                    views: [{ fileId: 1, openedAt: 100, closedAt: 500 }],
                },
            ],
        };
        const parsed = parseCloudViewSessions(raw);
        expect(parsed?.sessions[0]?.endTime).toBe(900);
        expect(parsed?.sessions[0]?.views[0]?.closedAt).toBe(500);
    });
});
