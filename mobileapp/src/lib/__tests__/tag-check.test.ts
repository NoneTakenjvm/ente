import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    findIncorrectTags,
    findMissingTags,
    groupIncorrectTags,
    groupMissingTags,
    limitTagGroups,
    openTagGroups,
    TAG_BATCH_SIZE,
    tagCheckKey,
    type TagCheckGroup,
} from "@/lib/tag-check";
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

const numbersUpTo = (count: number): number[] =>
    Array.from({ length: count }, (_, index) => index + 1);

describe("tagCheckKey", () => {
    it("is distinct per photo and tag", () => {
        expect(tagCheckKey(1, "dog")).toBe(tagCheckKey(1, "dog"));
        expect(tagCheckKey(1, "dog")).not.toBe(tagCheckKey(2, "dog"));
        expect(tagCheckKey(1, "dog")).not.toBe(tagCheckKey(1, "cat"));
    });
});

describe("groupMissingTags", () => {
    const group = (chances: number[], tagged: number[] = []): TagCheckGroup[] =>
        groupMissingTags(
            {
                tagNames: ["dog"],
                fileIds: numbersUpTo(chances.length),
                logOdds: Float32Array.from(chances, logOdds),
            },
            new Map([["dog", new Set(tagged)]]),
        );

    it("suggests photos at or above 70%, most likely first", () => {
        expect(group([0.69, 0.71, 0.95])).toEqual([
            { tag: "dog", fileIds: [3, 2] },
        ]);
    });

    it("skips tagged photos and leaves out empty groups", () => {
        expect(group([0.9, 0.9], [1])).toEqual([{ tag: "dog", fileIds: [2] }]);
        expect(group([0.9], [1])).toEqual([]);
    });

    it("orders groups by size, then tag name", () => {
        const groups = groupMissingTags(
            {
                tagNames: ["zoo", "ant", "big"],
                fileIds: [1, 2],
                logOdds: Float32Array.from(
                    [0.9, 0.9, 0.9, 0.1, 0.1, 0.9],
                    logOdds,
                ),
            },
            new Map(),
        );
        expect(groups.map(({ tag }) => tag)).toEqual(["big", "ant", "zoo"]);
    });
});

describe("groupIncorrectTags", () => {
    /** Twenty photos of dogs that fit about equally well, then `others`. */
    const group = (
        others: number[],
        taggedCount: number,
        removable: number[] = numbersUpTo(taggedCount),
    ): TagCheckGroup[] => {
        const scores = [
            ...numbersUpTo(20).map((index) => 2 + (index % 2) / 10),
            ...others,
        ];
        return groupIncorrectTags(
            {
                tagNames: ["dog"],
                fileIds: numbersUpTo(scores.length),
                logOdds: Float32Array.from(scores),
            },
            new Map([["dog", new Set(numbersUpTo(taggedCount))]]),
            new Map([["dog", new Set(removable)]]),
        );
    };

    it("lists photos that fit much worse than the tag's others, worst first", () => {
        expect(group([1.9, 0, -0.5], 23)).toEqual([
            { tag: "dog", fileIds: [23, 22] },
        ]);
    });

    it("lists a photo even if its chance is still high", () => {
        expect(group([1], 21)).toEqual([{ tag: "dog", fileIds: [21] }]);
    });

    it("skips photos without the tag and ones that would keep it", () => {
        expect(group([0, -9], 21)).toEqual([{ tag: "dog", fileIds: [21] }]);
        expect(group([0], 21, numbersUpTo(20))).toEqual([]);
    });

    it("lists nothing when all photos fit equally well", () => {
        expect(group([], 20)).toEqual([]);
    });
});

describe("limitTagGroups", () => {
    it("keeps the order and drops groups without a listed photo", () => {
        const groups = [
            { tag: "dog", fileIds: [3, 1, 2] },
            { tag: "cat", fileIds: [4] },
            { tag: "sea", fileIds: [2] },
        ];
        expect(limitTagGroups(groups, new Set([2, 3]))).toEqual([
            { tag: "dog", fileIds: [3, 2] },
            { tag: "sea", fileIds: [2] },
        ]);
    });
});

describe("openTagGroups", () => {
    const fileIds = numbersUpTo(TAG_BATCH_SIZE + 6);
    const open = (settled: number[]): ReturnType<typeof openTagGroups> =>
        openTagGroups(
            [{ tag: "dog", fileIds }],
            (_, fileId) => !settled.includes(fileId),
        );

    it("shows the first batch", () => {
        expect(open([])).toEqual([
            { tag: "dog", fileIds, batchIds: numbersUpTo(TAG_BATCH_SIZE) },
        ]);
    });

    it("does not fill up a batch that is partly settled", () => {
        const [group] = open([1, 5]);
        expect(group!.fileIds).toHaveLength(fileIds.length - 2);
        expect(group!.batchIds).toEqual(
            numbersUpTo(TAG_BATCH_SIZE).filter((id) => id !== 1 && id !== 5),
        );
    });

    it("moves on once a batch is settled and drops finished groups", () => {
        expect(open(numbersUpTo(TAG_BATCH_SIZE))[0]!.batchIds).toEqual(
            fileIds.slice(TAG_BATCH_SIZE),
        );
        expect(open(fileIds)).toEqual([]);
    });
});

describe("checking the library", () => {
    const fileIds = numbersUpTo(4500);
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
        const unusual = new Map([[2001, 0.9], [4500, 0.9], [8, 0.0001]]);
        vi.mocked(scoreFilesInWorker).mockClear().mockImplementation((slice) =>
            Promise.resolve(
                Float32Array.from(slice, (id) => logOdds(unusual.get(id) ?? 0.1)),
            ));
    });

    it("skips rare tags and stitches the scored slices", async () => {
        expect(await findMissingTags(library)).toEqual([
            { tag: "common", fileIds: [2001, 4500] },
        ]);
        expect(loadTagDetectors).toHaveBeenCalledWith(["common"], library);
        expect(
            vi.mocked(scoreFilesInWorker).mock.calls.map(([ids]) => ids.length),
        ).toEqual([2000, 2000, 500]);
    });

    it("finds the photo that does not fit a tag it has", async () => {
        expect(await findIncorrectTags(library, library.fileIdsByTag)).toEqual([
            { tag: "common", fileIds: [8] },
        ]);
    });

    it("finds nothing without a detector", async () => {
        vi.mocked(loadTagDetectors).mockResolvedValue(new Map());
        expect(await findMissingTags(library)).toEqual([]);
        expect(scoreFilesInWorker).not.toHaveBeenCalled();
    });
});
