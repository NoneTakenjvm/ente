import { describe, expect, it } from "vitest";
import {
    countKitPresence,
    kitChoiceLogOdds,
    kitMatchChances,
    type KitChoice,
    type KitPresenceEstimate,
} from "@/lib/kit-choice";

/** Log-odds of a chance. */
const logit = (chance: number): number => Math.log(chance / (1 - chance));

/** An estimate from one row of chances per file. */
const estimateOf = (
    tagNames: string[],
    chancesByFile: [number, number[]][],
): KitPresenceEstimate => ({
    tagNames,
    fileIds: chancesByFile.map(([id]) => id),
    logOdds: Float32Array.from(
        chancesByFile.flatMap(([, chances]) => chances.map(logit)),
    ),
});

const noEstimate = estimateOf([], []);
const none = new Set<string>();

const total = (counts: Map<string, number>): number =>
    [...counts.values()].reduce((sum, n) => sum + n, 0);

describe("kitMatchChances", () => {
    it("multiplies p for the kit's tags and 1 − p for all other tags", () => {
        const chances = kitMatchChances(
            [
                { id: "ab", tags: ["a", "b"] },
                { id: "c", tags: ["c"] },
            ],
            new Map([
                ["a", logit(0.9)],
                ["b", logit(0.6)],
                ["c", logit(0.2)],
            ]),
        );
        expect(chances.get("ab")).toBeCloseTo(0.9 * 0.6 * 0.8, 10);
        expect(chances.get("c")).toBeCloseTo(0.1 * 0.4 * 0.2, 10);
    });

    it("leaves out kits with an unknown tag", () => {
        const chances = kitMatchChances(
            [
                { id: "a", tags: ["a"] },
                { id: "ax", tags: ["a", "x"] },
            ],
            new Map([["a", 0]]),
        );
        expect([...chances.keys()]).toEqual(["a"]);
    });
});

describe("kitChoiceLogOdds", () => {
    it("keeps log-odds for tags on 2% of photos or more", () => {
        expect(kitChoiceLogOdds(-1.5, { prevalence: 0.02 })).toBe(-1.5);
        expect(kitChoiceLogOdds(2.5, { prevalence: 0.4 })).toBe(2.5);
    });

    it("raises a rarer tag by the difference in prior", () => {
        expect(kitChoiceLogOdds(-3, { prevalence: 0.005 })).toBeCloseTo(
            -3 + logit(0.02) - logit(0.005),
            10,
        );
    });

    it("caps at the log-odds of a chance of 1 − 1e-6", () => {
        const cap = Math.log(1e6 - 1);
        expect(kitChoiceLogOdds(100, { prevalence: 0.5 })).toBe(cap);
        expect(kitChoiceLogOdds(-100, { prevalence: 0.5 })).toBe(-cap);
    });
});

describe("countKitPresence", () => {
    const kits: KitChoice[] = [
        { id: "ab", tags: ["a", "b"] },
        { id: "abc", tags: ["a", "b", "c"] },
        { id: "z", tags: ["z"] },
    ];
    const fileIdsByTag = new Map<string, ReadonlySet<number>>([
        ["a", new Set([1, 2, 3])],
        ["b", new Set([1])],
    ]);
    const withC = new Map([...fileIdsByTag, ["c", new Set([1])]]);
    // File 2: b likely, c unlikely. File 3: b unlikely, c likely.
    const estimate = estimateOf(
        ["a", "b", "c"],
        [
            [2, [0.99, 0.9, 0.3]],
            [3, [0.99, 0.4, 0.9]],
        ],
    );

    it("assigns every file with evidence to the closest kit", () => {
        const counts = countKitPresence(
            kits,
            [1, 2, 3, 4],
            fileIdsByTag,
            estimate,
            none,
        );
        expect(Object.fromEntries(counts)).toEqual({ ab: 2, abc: 1, z: 0 });
    });

    it.each([
        [0.6, "abc"],
        [0.4, "ab"],
        // Even odds tie, and the tie goes to the kit with more tags.
        [0.5, "abc"],
    ])("with the extra tag at %s picks %s", (chanceOfC, winner) => {
        const counts = countKitPresence(
            kits,
            [2],
            fileIdsByTag,
            estimateOf(["a", "b", "c"], [[2, [0.99, 0.9, chanceOfC]]]),
            none,
        );
        expect(counts.get(winner)).toBe(1);
        expect(total(counts)).toBe(1);
    });

    it("gives a known child photo to the child without a vector", () => {
        const counts = countKitPresence(kits, [1], withC, noEstimate, none);
        expect(Object.fromEntries(counts)).toEqual({ ab: 0, abc: 1, z: 0 });
    });

    it("sends an excluded kit's photos to the next best kit", () => {
        const counts = countKitPresence(
            kits,
            [1],
            withC,
            noEstimate,
            new Set(["abc"]),
        );
        expect(Object.fromEntries(counts)).toEqual({ ab: 1, abc: 0, z: 0 });
    });

    it("breaks ties between equally large kits by lower id", () => {
        const counts = countKitPresence(
            [
                { id: "b", tags: ["b"] },
                { id: "a", tags: ["a"] },
                { id: "abc", tags: ["a", "b", "c"] },
            ],
            [1],
            withC,
            noEstimate,
            new Set(["abc"]),
        );
        expect(Object.fromEntries(counts)).toEqual({ a: 1, b: 0, abc: 0 });
    });

    it("counts a photo with a vector even when every kit is unlikely", () => {
        const counts = countKitPresence(
            [{ id: "z", tags: ["z"] }],
            [1, 2, 3, 4],
            fileIdsByTag,
            estimate,
            none,
        );
        expect(counts.get("z")).toBe(2);
    });

    it("skips photos with neither a vector nor a kit tag", () => {
        const counts = countKitPresence(
            [{ id: "z", tags: ["z"] }],
            [1, 2, 3, 4],
            fileIdsByTag,
            noEstimate,
            none,
        );
        expect(counts.get("z")).toBe(0);
    });

    it.each([
        [[], 3],
        [["abc"], 3],
        [["abc", "z"], 3],
        [["ab", "abc"], 0],
    ])("excluding %j counts %i files once each", (excluded, expected) => {
        const counts = countKitPresence(
            kits,
            [1, 2, 3, 4, 5, 6],
            fileIdsByTag,
            noEstimate,
            new Set(excluded),
        );
        expect(total(counts)).toBe(expected);
        for (const id of excluded) {
            expect(counts.get(id)).toBe(0);
        }
    });

    it("does not let an unrelated kit steal a better parent match", () => {
        const counts = countKitPresence(
            [...kits, { id: "d", tags: ["d"] }],
            [1],
            withC,
            estimateOf(["a", "b", "c", "d"], [[1, [0.99, 0.99, 0.2, 0.9]]]),
            new Set(["abc"]),
        );
        expect(Object.fromEntries(counts)).toEqual({
            ab: 1,
            abc: 0,
            z: 0,
            d: 0,
        });
    });
});
