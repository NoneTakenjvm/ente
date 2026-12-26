import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    findMissingTags,
    groupMissingTags,
    limitMissingTagGroups,
    missingTagKey,
} from "@/lib/missing-tags";
import {
    learningPhotoIds,
    loadTagDetectors,
    scoreFilesInWorker,
    type DetectorLibrary,
} from "@/lib/tag-detector-job";
import type { TagDetector } from "@/lib/tag-detectors";

vi.mock("@/lib/tag-detector-job", () => ({
    learningPhotoIds: vi.fn(),
    loadTagDetectors: vi.fn(),
    scoreFilesInWorker: vi.fn(),
}));

/** Log-odds of a chance. */
const logOdds = (chance: number): number => Math.log(chance / (1 - chance));

describe("missingTagKey", () => {
    it("is distinct per photo and tag", () => {
        expect(missingTagKey(1, "dog")).toBe(missingTagKey(1, "dog"));
        expect(missingTagKey(1, "dog")).not.toBe(missingTagKey(2, "dog"));
        expect(missingTagKey(1, "dog")).not.toBe(missingTagKey(1, "cat"));
    });
});

describe("groupMissingTags", () => {
    const group = (
        chances: number[],
        tagged: number[] = [],
        dismissed: string[] = [],
    ): ReturnType<typeof groupMissingTags> =>
        groupMissingTags(
            ["dog"],
            chances.map((_, index) => index + 1),
            Float32Array.from(chances, logOdds),
            new Map([["dog", new Set(tagged)]]),
            new Set(dismissed),
        );

    it("suggests photos at or above 70%, most likely first", () => {
        expect(group([0.69, 0.71, 0.95])).toEqual([
            { tag: "dog", fileIds: [3, 2] },
        ]);
    });

    it("skips tagged and dismissed photos and leaves out empty groups", () => {
        expect(group([0.9, 0.9, 0.9], [1], [missingTagKey(2, "dog")])).toEqual(
            [{ tag: "dog", fileIds: [3] }],
        );
        expect(group([0.9], [1])).toEqual([]);
    });

    it("orders groups by size, then tag name", () => {
        const groups = groupMissingTags(
            ["zoo", "ant", "big"],
            [1, 2],
            Float32Array.from([0.9, 0.9, 0.9, 0.1, 0.1, 0.9], logOdds),
            new Map(),
            new Set(),
        );
        expect(groups.map(({ tag }) => tag)).toEqual(["big", "ant", "zoo"]);
    });
});

describe("limitMissingTagGroups", () => {
    it("keeps the order and drops groups without a listed photo", () => {
        const groups = [
            { tag: "dog", fileIds: [3, 1, 2] },
            { tag: "cat", fileIds: [4] },
            { tag: "sea", fileIds: [2] },
        ];
        expect(limitMissingTagGroups(groups, new Set([2, 3]))).toEqual([
            { tag: "dog", fileIds: [3, 2] },
            { tag: "sea", fileIds: [2] },
        ]);
    });
});

describe("findMissingTags", () => {
    const fileIds = Array.from({ length: 4500 }, (_, index) => index + 1);
    const library: DetectorLibrary = {
        files: [],
        embeddings: new Map(),
        fileIdsByTag: new Map([
            ["common", new Set(fileIds.slice(0, 8))],
            ["rare", new Set(fileIds.slice(0, 7))],
        ]),
        people: new Map(),
        learningTags: new Set(["common", "rare"]),
    };

    beforeEach(() => {
        vi.mocked(learningPhotoIds).mockReturnValue(fileIds);
        vi.mocked(loadTagDetectors).mockResolvedValue(
            new Map([["common", {} as TagDetector]]),
        );
        const scoreOf = (fileId: number): number =>
            logOdds(fileId === 4500 || fileId === 2001 ? 0.9 : 0.1);
        vi.mocked(scoreFilesInWorker).mockImplementation((slice) =>
            Promise.resolve(Float32Array.from(slice, scoreOf)));
    });

    it("skips rare tags and stitches the scored slices", async () => {
        expect(await findMissingTags(library, new Set())).toEqual([
            { tag: "common", fileIds: [2001, 4500] },
        ]);
        expect(loadTagDetectors).toHaveBeenCalledWith(["common"], library);
        expect(
            vi.mocked(scoreFilesInWorker).mock.calls.map(([ids]) => ids.length),
        ).toEqual([2000, 2000, 500]);
    });
});
