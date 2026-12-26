import { afterEach, describe, expect, it } from "vitest";
import { KIT_EMBEDDING_DIMS } from "@/lib/kit-embedding";
import type {
    DetectorLibrary,
    LearnedDetector,
} from "@/lib/tag-detector-job";
import {
    isFileUntagged,
    listHelperKits,
    listUntaggedImageIds,
    rankKitsForImage,
    type HelperKit,
} from "@/lib/tag-helper-fit";
import { configFromPersisted } from "@/lib/tag-types";
import { fileWithOrganizerTags } from "@/lib/tag-writes";
import { useTagStore } from "@/stores/tag-store";
import { axis, bareFile, embMap } from "@/test-utils/fixtures";
import { FileType } from "ente-media/file-type";
import type { EnteFile } from "ente-media/file";

const libraryFile = (
    id: number,
    {
        ownerID = 1,
        fileType = FileType.image,
        tags = [],
        updatedAt = id,
    }: {
        ownerID?: number;
        fileType?: FileType;
        tags?: string[];
        updatedAt?: number;
    } = {},
): EnteFile =>
    fileWithOrganizerTags(
        {
            id,
            ownerID,
            updationTime: updatedAt,
            metadata: { fileType, creationTime: 1 },
        } as unknown as EnteFile,
        tags,
    );

describe("isFileUntagged", () => {
    it("ignores tags whose presence is turned off", () => {
        const presence = new Map([["beach", false]]);
        expect(
            isFileUntagged(libraryFile(1, { tags: ["beach"] }), presence),
        ).toBe(true);
        expect(
            isFileUntagged(libraryFile(2, { tags: ["beach"] }), new Map()),
        ).toBe(false);
    });

    it("ignores system tags", () => {
        expect(
            isFileUntagged(
                libraryFile(1, { tags: ["compressed"] }),
                new Map(),
            ),
        ).toBe(true);
    });
});

describe("listUntaggedImageIds", () => {
    it("keeps the user's untagged images, newest upload first", () => {
        const files = [
            libraryFile(1, { updatedAt: 100 }),
            libraryFile(2, { updatedAt: 300 }),
            libraryFile(3, { updatedAt: 200, tags: ["beach"] }),
            libraryFile(4, { fileType: FileType.video, updatedAt: 400 }),
            libraryFile(5, { ownerID: 2, updatedAt: 500 }),
        ];
        expect(listUntaggedImageIds(files, 1, new Map())).toEqual([2, 1]);
    });
});

describe("listHelperKits", () => {
    afterEach(() => {
        useTagStore.setState({ typeConfig: configFromPersisted(undefined) });
    });

    // File 4 carries the tags but has no vector, so it is not learned from.
    const library: DetectorLibrary = {
        files: [1, 2, 3, 4].map(bareFile),
        embeddings: embMap([1, 2, 3].map((id) => [id, axis(0)])),
        fileIdsByTag: new Map([
            ["dog", new Set([1, 2, 4])],
            ["beach", new Set([1, 3, 4])],
        ]),
        learningTags: new Set(["dog", "beach"]),
        people: new Map(),
    };

    it("skips kits without tags and counts photos having every tag", () => {
        expect(library.embeddings.get(1)).toHaveLength(KIT_EMBEDDING_DIMS);
        const kits = listHelperKits(
            [
                { id: "empty", name: "Empty", tags: [] },
                { id: "dog", name: "Dog", tags: ["dog"] },
                { id: "both", name: "Both", tags: ["dog", "beach"] },
                { id: "new", name: "New", tags: ["dog", "nobody"] },
            ],
            library,
        );
        expect(
            kits.map((kit) => [kit.preset.id, kit.tags, kit.memberCount]),
        ).toEqual([
            ["dog", ["dog"], 2],
            ["both", ["dog", "beach"], 1],
            ["new", ["dog", "nobody"], 0],
        ]);
    });

    it("includes tags implied by rules", () => {
        useTagStore.setState({
            typeConfig: {
                ...configFromPersisted(undefined),
                impliedTagsByName: new Map([["puppy", ["dog"]]]),
            },
        });
        const [kit] = listHelperKits(
            [{ id: "puppy", name: "Puppy", tags: ["puppy"] }],
            library,
        );
        expect(kit!.tags).toEqual(["puppy", "dog"]);
    });
});

describe("rankKitsForImage", () => {
    const kit = (
        name: string,
        tags: string[],
        memberCount: number,
    ): HelperKit => ({
        id: name,
        tags,
        preset: { id: name, name, tags },
        memberCount,
    });

    /** A detector that reads its log-odds straight from one vector entry. */
    const readsAxis = (index: number): LearnedDetector => ({
        weights: Float32Array.from(axis(index, 3)),
        offset: 0,
        prevalence: 0.5,
    });

    const detectors = new Map([
        ["puppy", readsAxis(0)],
        ["dog", readsAxis(1)],
        ["beach", readsAxis(2)],
    ]);

    const photo = (
        vector: number[],
    ): { fileId: number; vector: Float32Array } => ({
        fileId: 7,
        vector: Float32Array.from(vector),
    });

    const names = (vector: number[] | undefined, kits: HelperKit[]): string[] =>
        rankKitsForImage(vector && photo(vector), kits, detectors).map(
            (fit) => fit.preset.name,
        );

    it("puts the best match first, whatever the member counts", () => {
        const ranked = rankKitsForImage(
            photo([-2, -2, 2]),
            [kit("Dog", ["dog"], 50), kit("Beach", ["beach"], 1)],
            detectors,
        );
        expect(ranked.map((fit) => fit.preset.name)).toEqual(["Beach", "Dog"]);
        const chance = (logOdds: number): number =>
            1 / (1 + Math.exp(-logOdds));
        expect(ranked[0]!.match).toBeCloseTo(
            chance(2) * (1 - chance(-2)) ** 2,
            6,
        );
    });

    it("counts who is on the photo", () => {
        const kits = [kit("Dog", ["dog"], 1), kit("Beach", ["beach"], 1)];
        const ranked = (fileIds: number[]): string[] =>
            rankKitsForImage(
                photo([-2, -1, 0]),
                kits,
                new Map(detectors).set("dog", {
                    ...readsAxis(1),
                    people: {
                        fileIdsByPerson: [new Set(fileIds)],
                        logOddsByGroup: [-3, 3],
                        detectorWeight: 0.5,
                        newestFileId: 9,
                    },
                }),
            ).map((fit) => fit.preset.name);
        expect(ranked([7])).toEqual(["Dog", "Beach"]);
        expect(ranked([8])).toEqual(["Beach", "Dog"]);
    });

    it("lists kits with an unknown tag last, by member count", () => {
        const ranked = rankKitsForImage(
            photo([0, 0, 0]),
            [
                kit("Rare", ["nobody"], 2),
                kit("Common", ["dog", "nobody"], 9),
                kit("Beach", ["beach"], 0),
            ],
            detectors,
        );
        expect(ranked.map((fit) => fit.preset.name)).toEqual([
            "Beach",
            "Common",
            "Rare",
        ]);
        expect(ranked.slice(1).map((fit) => fit.match)).toEqual([
            undefined,
            undefined,
        ]);
    });

    it("orders by member count without a vector", () => {
        const ranked = rankKitsForImage(
            undefined,
            [kit("Dog", ["dog"], 3), kit("Beach", ["beach"], 8)],
            detectors,
        );
        expect(ranked.map((fit) => [fit.preset.name, fit.match])).toEqual([
            ["Beach", undefined],
            ["Dog", undefined],
        ]);
    });

    it("prefers a kit over one holding only its implied tag", () => {
        const kits = [
            kit("Dog", ["dog"], 50),
            kit("Puppy", ["puppy", "dog"], 1),
        ];
        expect(names([1, 3, -3], kits)).toEqual(["Puppy", "Dog"]);
        expect(names([-1, 3, -3], kits)).toEqual(["Dog", "Puppy"]);
    });
});
