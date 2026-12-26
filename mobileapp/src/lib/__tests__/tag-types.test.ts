import { describe, expect, it } from "vitest";
import {
    ALL_TAG_TYPES_TAB,
    DEFAULT_TAG_TYPE,
    configFromPersisted,
    configToPersisted,
    areAllTagsIncludedInKitNearness,
    isTagIncludedInEffectsPresence,
    isTagIncludedInKitNearness,
    normalizeTagTypeName,
    tagsForTypeView,
    tagsInCategory,
    typeForTag,
} from "@/lib/tag-types";

describe("tag-types", () => {
    it("typeForTag falls back to default", () => {
        const map = new Map([["selfie", "people"]]);
        expect(typeForTag("selfie", map)).toBe("people");
        expect(typeForTag("unknown", map)).toBe(DEFAULT_TAG_TYPE);
    });

    it("kit nearness include defaults to false and round-trips sparsely", () => {
        expect(
            isTagIncludedInKitNearness("beach", new Map()),
        ).toBe(false);
        const include = new Map([["beach", true]]);
        expect(isTagIncludedInKitNearness("beach", include)).toBe(true);
        expect(
            areAllTagsIncludedInKitNearness(["beach", "junk"], include),
        ).toBe(false);
        expect(areAllTagsIncludedInKitNearness(["beach"], include)).toBe(true);
        expect(areAllTagsIncludedInKitNearness([], include)).toBe(false);
        const persisted = configToPersisted(
            [DEFAULT_TAG_TYPE],
            new Map(),
            include,
        );
        expect(persisted.includeInKitNearnessByName).toEqual({ beach: true });
        const loaded = configFromPersisted(persisted);
        expect(loaded.includeInKitNearnessByName.get("beach")).toBe(true);
    });

    it("effects presence include defaults to true and round-trips sparsely", () => {
        expect(
            isTagIncludedInEffectsPresence("beach", new Map()),
        ).toBe(true);
        const include = new Map([["junk", false]]);
        expect(isTagIncludedInEffectsPresence("junk", include)).toBe(false);
        expect(isTagIncludedInEffectsPresence("beach", include)).toBe(true);
        const persisted = configToPersisted(
            [DEFAULT_TAG_TYPE],
            new Map(),
            new Map(),
            include,
        );
        expect(persisted.includeInEffectsPresenceByName).toEqual({
            junk: false,
        });
        const loaded = configFromPersisted(persisted);
        expect(loaded.includeInEffectsPresenceByName.get("junk")).toBe(false);
        expect(
            isTagIncludedInEffectsPresence(
                "beach",
                loaded.includeInEffectsPresenceByName,
            ),
        ).toBe(true);
    });

    it("tagsForTypeView filters by type and sorts by usage", () => {
        const fileIdsByTag = new Map<string, Set<number>>([
            ["selfie", new Set([1, 2])],
            ["vietnam", new Set([1])],
            ["beach", new Set([1, 2, 3])],
        ]);
        const tagTypeByName = new Map([
            ["selfie", "people"],
            ["vietnam", "place"],
            ["beach", "place"],
        ]);
        expect(
            tagsForTypeView(
                ["selfie", "vietnam", "beach"],
                tagTypeByName,
                "place",
                fileIdsByTag,
            ),
        ).toEqual(["beach", "vietnam"]);
        expect(
            tagsForTypeView(
                ["selfie", "vietnam", "beach"],
                tagTypeByName,
                ALL_TAG_TYPES_TAB,
                fileIdsByTag,
            ),
        ).toEqual(["beach", "selfie", "vietnam"]);
    });

    it("tagsInCategory lists only the category's tags, by name", () => {
        const tagTypeByName = new Map([
            ["dog", "animals"],
            ["cat", "animals"],
            ["beach", "places"],
        ]);
        const tags = ["dog", "beach", "cat", "untyped", ""];
        expect(tagsInCategory(tags, "animals", tagTypeByName)).toEqual([
            "cat",
            "dog",
        ]);
        expect(
            tagsInCategory(tags, DEFAULT_TAG_TYPE, tagTypeByName),
        ).toEqual(["untyped"]);
    });

    it("normalizeTagTypeName trims and rejects empty", () => {
        expect(normalizeTagTypeName("  people  ")).toBe("people");
        expect(normalizeTagTypeName("   ")).toBeUndefined();
    });
});
