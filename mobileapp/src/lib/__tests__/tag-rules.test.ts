import { describe, expect, it } from "vitest";
import {
    applyTagRulesToIndex,
    impliedTagsOf,
    removableFileIdsByTag,
    rewriteTagRules,
    withImpliedTags,
} from "@/lib/tag-rules";

const rules = new Map([
    ["kitten", ["cat"]],
    ["cat", ["animal", "pet"]],
    ["animal", ["kitten"]], // cycle back to the start
]);

describe("tag rules", () => {
    it("follows rules transitively and survives cycles", () => {
        expect(impliedTagsOf("kitten", rules).sort()).toEqual([
            "animal",
            "cat",
            "pet",
        ]);
        expect(impliedTagsOf("pet", rules)).toEqual([]);
    });

    it("adds implied tags after the explicit ones without duplicates", () => {
        expect(withImpliedTags(["beach", "cat"], rules)).toEqual([
            "beach",
            "cat",
            "animal",
            "pet",
            "kitten",
        ]);
        expect(withImpliedTags(["beach"], new Map())).toEqual(["beach"]);
    });

    it("adds implied files to the index and keeps untouched buckets", () => {
        const beach = new Set([9]);
        const explicit = new Map([
            ["kitten", new Set([1])],
            ["animal", new Set([2])],
            ["beach", beach],
        ]);
        const { tags, fileIdsByTag } = applyTagRulesToIndex(
            ["animal", "beach", "kitten"],
            explicit,
            new Map([["kitten", ["cat"]], ["cat", ["animal"]]]),
        );

        expect(tags).toEqual(["animal", "beach", "cat", "kitten"]);
        expect([...fileIdsByTag.get("cat")!]).toEqual([1]);
        expect([...fileIdsByTag.get("animal")!].sort()).toEqual([1, 2]);
        expect(fileIdsByTag.get("beach")).toBe(beach);
        // The explicit index is not mutated.
        expect([...explicit.get("animal")!]).toEqual([2]);
    });

    it("returns the explicit index unchanged without rules", () => {
        const fileIdsByTag = new Map([["beach", new Set([1])]]);
        const tags = ["beach"];
        const result = applyTagRulesToIndex(tags, fileIdsByTag, new Map());
        expect(result.tags).toBe(tags);
        expect(result.fileIdsByTag).toBe(fileIdsByTag);
    });

    it("finds the files that would lose a tag if it were removed", () => {
        const removable = removableFileIdsByTag(
            new Map([
                ["kitten", new Set([1, 2])],
                ["cat", new Set([2, 3])],
                ["animal", new Set([1, 3, 4])],
            ]),
            new Map([["kitten", ["cat"]], ["cat", ["animal"]]]),
        );
        expect([...removable.get("kitten")!]).toEqual([1, 2]);
        expect([...removable.get("cat")!]).toEqual([3]);
        expect([...removable.get("animal")!]).toEqual([4]);
    });

    it("renames, merges and deletes tags on both sides of rules", () => {
        const before = new Map([
            ["kitten", ["cat"]],
            ["cat", ["animal"]],
        ]);
        expect(rewriteTagRules(before, ["cat"], "feline")).toEqual(
            new Map([
                ["kitten", ["feline"]],
                ["feline", ["animal"]],
            ]),
        );
        // Merging kitten into cat would make cat imply itself: dropped.
        expect(rewriteTagRules(before, ["kitten"], "cat")).toEqual(
            new Map([["cat", ["animal"]]]),
        );
        expect(rewriteTagRules(before, ["cat"], undefined)).toEqual(new Map());
    });
});
