import { describe, expect, it } from "vitest";
import {
    createPeopleWeigher,
    weighPeopleOn,
    type PeopleEvidence,
    type PeopleIndex,
} from "@/lib/people-evidence";
import { logOddsOf } from "@/lib/tag-detectors";

const range = (from: number, count: number): number[] =>
    Array.from({ length: count }, (_, index) => from + index);

const peopleOf = (lists: Record<string, number[]>): PeopleIndex =>
    new Map(Object.entries(lists).map(([id, fileIds]) => [id, new Set(fileIds)]));

/** 100 learning photos. Anna is on 1 to 30, Ben on 21 to 50. */
const photoIds = range(1, 100);
const anna = range(1, 30);
const ben = range(21, 30);
/** On photos all over the library, tagged or not. */
const everywhere = photoIds.filter((id) => id % 4 === 0);

/** How far the people move photos that a tag's detector finds as usual. */
const movedBy = (
    evidence: PeopleEvidence,
    fileIds: number[],
    taggedCount: number,
): number[] => {
    const usual = logOddsOf(taggedCount / photoIds.length);
    const { logOdds, detectorWeights } = weighPeopleOn(fileIds, [evidence])!;
    return fileIds.map(
        (_, row) => usual * detectorWeights[row]! + logOdds[row]! - usual,
    );
};

/** The same for photos of only Anna, both, only Ben, and neither. */
const addedFor = (
    taggedIds: number[],
    people: Record<string, number[]> = { anna, ben, everywhere },
): number[] | undefined => {
    const evidence = createPeopleWeigher(photoIds, peopleOf(people))(taggedIds);
    return evidence && movedBy(evidence, [5, 25, 45, 77], taggedIds.length);
};

describe("createPeopleWeigher", () => {
    it("links a tag to its person", () => {
        const [onlyAnna, both, onlyBen, neither] = addedFor(
            anna.filter((id) => id !== 7),
        )!;
        expect(onlyAnna).toBeGreaterThan(2);
        expect(both).toBeGreaterThan(2);
        expect(onlyBen).toBeLessThan(-2);
        expect(neither).toBeLessThan(-2);
    });

    it("links a tag for either of two people to both", () => {
        const [onlyAnna, both, onlyBen, neither] = addedFor(range(1, 50))!;
        expect(Math.min(onlyAnna!, both!, onlyBen!)).toBeGreaterThan(2);
        expect(neither).toBeLessThan(-2);
    });

    it("links a tag for two people together to both", () => {
        const [onlyAnna, both, onlyBen, neither] = addedFor(range(21, 10))!;
        expect(both).toBeGreaterThan(3);
        expect(Math.max(onlyAnna!, onlyBen!, neither!)).toBeLessThan(-1);
    });

    it("ignores a link that may be chance", () => {
        // 4 of the 10 tagged photos show Anna, who is on 30 of 100.
        const tagged = [1, 2, 3, 4, 61, 62, 63, 65, 66, 67];
        expect(addedFor(tagged)).toBeUndefined();
    });

    it("ignores tags on no photo or on every photo", () => {
        expect(addedFor([])).toBeUndefined();
        expect(addedFor(photoIds)).toBeUndefined();
        expect(addedFor(anna, {})).toBeUndefined();
    });

    it("does not rule a new tag out where it was never seen", () => {
        // Anna is on all 8 photos with the tag.
        const [, , , neither] = addedFor(range(1, 8), { anna, everywhere })!;
        expect(neither).toBeCloseTo(-Math.log(9), 5);
    });

    it("stays careful about people seen together only once", () => {
        // A tag for either of them, forgotten on their only photo together.
        const weigh = createPeopleWeigher(
            photoIds,
            peopleOf({ anna, ben: range(30, 30), everywhere }),
        );
        const evidence = weigh([...range(1, 29), ...range(31, 29)])!;
        const [onlyAnna, together, onlyBen] = movedBy(evidence, [1, 30, 40], 58);
        expect(Math.min(onlyAnna!, onlyBen!)).toBeGreaterThan(3);
        expect(Math.abs(together!)).toBeLessThan(1.5);
    });

    it("lets a detector count less, the more the people explain", () => {
        const weigh = createPeopleWeigher(
            photoIds,
            peopleOf({ anna, everywhere }),
        );
        const allOfIt = weigh(anna)!;
        const someOfIt = weigh([...range(1, 20), ...range(60, 20)])!;
        expect(allOfIt.detectorWeight).toBeCloseTo(0.5);
        expect(someOfIt.detectorWeight).toBeGreaterThan(0.8);
        expect(someOfIt.detectorWeight).toBeLessThan(1);
    });
});

describe("weighPeopleOn", () => {
    it("leaves photos newer than any listed one alone", () => {
        const evidence = createPeopleWeigher(
            [...photoIds, 101, 102],
            peopleOf({ anna, everywhere }),
        )(anna);
        const { logOdds, detectorWeights } = weighPeopleOn(
            [99, 100, 101],
            [evidence],
        )!;
        expect(logOdds[0]).toBeLessThan(-2);
        expect(logOdds[1]).toBeLessThan(-2);
        expect(logOdds[2]).toBe(0);
        expect(detectorWeights[1]).toBeLessThan(1);
        expect(detectorWeights[2]).toBe(1);
    });

    it("is row-major, and leaves tags without evidence alone", () => {
        const evidence = {
            fileIdsByPerson: [new Set([1]), new Set([1, 2])],
            logOddsByGroup: [-1, 10, 20, 30],
            detectorWeight: 0.5,
            newestFileId: 9,
        };
        expect(weighPeopleOn([1, 2, 3], [undefined, evidence])).toEqual({
            logOdds: Float32Array.from([0, 30, 0, 20, 0, -1]),
            detectorWeights: Float32Array.from([1, 0.5, 1, 0.5, 1, 0.5]),
        });
    });

    it("is undefined when no tag has evidence", () => {
        expect(weighPeopleOn([1, 2], [undefined, undefined])).toBeUndefined();
    });
});
