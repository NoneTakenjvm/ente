import { describe, expect, it } from "vitest";
import { sortFilesByKitEmbeddingCompetitive } from "@/lib/kit-nearness-sort";
import {
    buildTagCategoryPrototypes,
    tagsInCategory,
} from "@/lib/tag-category-nearness";
import { axis, embMap, fileWithTags } from "@/test-utils/fixtures";

describe("tag-category-nearness", () => {
    it("lists only the category's tags", () => {
        const tagTypeByName = new Map([
            ["dog", "animals"],
            ["cat", "animals"],
            ["beach", "places"],
        ]);
        expect(
            tagsInCategory(
                ["dog", "beach", "cat", "untyped"],
                "animals",
                tagTypeByName,
            ),
        ).toEqual(["cat", "dog"]);
    });

    it("ranks each file by the tag it sits closest to", () => {
        const files = [
            fileWithTags(1, ["dog"]),
            fileWithTags(2, ["cat"]),
            fileWithTags(3, []),
            fileWithTags(4, []),
        ];
        const embeddings = embMap([
            [1, axis(0)],
            [2, axis(1)],
            // Near "cat" only, then far from both tags.
            [3, axis(1).map((value, index) => (index === 2 ? 0.2 : value))],
            [4, axis(2)],
        ]);
        const prototypes = buildTagCategoryPrototypes(
            ["cat", "dog"],
            new Map([
                ["dog", new Set([1])],
                ["cat", new Set([2])],
            ]),
            new Map(files.map((file) => [file.id, file])),
            embeddings,
        );
        expect(prototypes).toHaveLength(2);
        const ranked = sortFilesByKitEmbeddingCompetitive(
            files,
            prototypes,
            [],
            embeddings,
        ).files.map((file) => file.id);
        expect(ranked.slice(2)).toEqual([3, 4]);
    });
});
