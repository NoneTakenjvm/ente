import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersistedTagDetectors } from "@/db/kv";
import { kitChoiceLogOdds } from "@/lib/kit-choice";
import { KIT_EMBEDDING_DIMS } from "@/lib/kit-embedding";
import { runSessionResets } from "@/lib/session-lifecycle";
import { createRng } from "@/lib/shuffle-files";
import {
    estimateKitPresence,
    learningPhotoIds,
    loadTagDetectors,
    rankFilesByAnyTag,
    rankFilesByExamples,
    rankFilesForKit,
    type DetectorLibrary,
} from "@/lib/tag-detector-job";
import { detectTags, type TagDetector } from "@/lib/tag-detectors";
import { stubFile } from "@/test-utils/fixtures";
import type {
    TagDetectorWorkerRequest,
    TagDetectorWorkerResponse,
} from "@/workers/tag-detector-worker-types";
import type { EnteFile } from "ente-media/file";
import { FileType } from "ente-media/file-type";

const mocks = vi.hoisted(() => ({
    kv: {} as Record<string, unknown>,
    load: vi.fn<(key: string) => Promise<unknown>>(),
    nameVectors: new Map<string, Float32Array>(),
}));

vi.mock("@/db/kv", () => ({
    loadKv: mocks.load,
    saveKv: async (key: string, value: unknown) => {
        mocks.kv[key] = structuredClone(value);
    },
}));
vi.mock("@/lib/tag-name-vectors", () => ({
    loadTagNameVectors: async (names: readonly string[]) =>
        new Map(
            [...mocks.nameVectors].filter(([name]) => names.includes(name)),
        ),
}));
vi.mock("sonner", () => ({
    toast: { loading: vi.fn(), dismiss: vi.fn() },
}));

/** What the job asked of its workers. */
interface Posted {
    kind: TagDetectorWorkerRequest["kind"];
    photoCount: number;
    tagCount: number;
    peopleSent: boolean;
}

const posted: Posted[] = [];
/** The next request reaches the real worker broken, so that it replies an error. */
let breakNextRequest = false;

const workerScope: {
    onmessage?: (event: { data: TagDetectorWorkerRequest }) => void;
    postMessage: (response: TagDetectorWorkerResponse) => void;
} = { postMessage: () => undefined };

/** Runs the real worker code in this thread. */
class InProcessWorker {
    onmessage:
        ((event: { data: TagDetectorWorkerResponse }) => void) | null = null;
    private terminated = false;

    postMessage(request: TagDetectorWorkerRequest): void {
        posted.push({
            kind: request.kind,
            photoCount: request.photos.vectors.length / request.photos.dim,
            tagCount: request.kind === "train" ? request.tags.length : 0,
            peopleSent:
                request.kind !== "train" &&
                request.detectors.some((detector) => "people" in detector),
        });
        const data = breakNextRequest ?
            ({ ...request, photos: undefined } as unknown as
                TagDetectorWorkerRequest) :
            request;
        breakNextRequest = false;
        setImmediate(() => {
            workerScope.postMessage = (response): void => {
                setImmediate(() => {
                    if (!this.terminated) {
                        this.onmessage?.({ data: response });
                    }
                });
            };
            workerScope.onmessage!({ data });
        });
    }

    terminate(): void {
        this.terminated = true;
    }
}

const trainedTagCount = (): number =>
    posted.reduce((sum, { tagCount }) => sum + tagCount, 0);

const range = (from: number, count: number): number[] =>
    Array.from({ length: count }, (_, index) => from + index);

const both = range(1, 40);
const dogOnly = range(41, 40);
const beachOnly = range(81, 40);
const catOnly = range(121, 40);
const untagged = range(161, 40);
const stills = range(1, 200);
const VIDEO_ID = 201;
const UNSCANNED_ID = 202;

/** Unit vector near the sum of `axes`, with noise seeded by the id. */
const vectorNear = (id: number, axes: number[]): Float32Array => {
    const rng = createRng(id);
    const vector = Float32Array.from(
        { length: KIT_EMBEDDING_DIMS },
        (_, d) => (axes.includes(d) ? 1 : 0) + (rng() - 0.5) * 0.04,
    );
    const norm = Math.hypot(...vector);
    return vector.map((value) => value / norm);
};

const groups: [number[], number[]][] = [
    [both, [0, 1]],
    [dogOnly, [0]],
    [beachOnly, [1]],
    [catOnly, [2]],
    [untagged, [3]],
    [[VIDEO_ID], [0, 1]],
];

const embeddings = new Map(
    groups.flatMap(([ids, axes]) =>
        ids.map((id): [number, Float32Array] => [id, vectorNear(id, axes)])),
);

const fileOf = (
    id: number,
    fileType: FileType = FileType.image,
): EnteFile =>
    stubFile({ id, metadata: { fileType } as EnteFile["metadata"] });

const files = [
    ...stills.map((id) => fileOf(id)),
    fileOf(VIDEO_ID, FileType.video),
    fileOf(UNSCANNED_ID),
];

const libraryWith = (
    tags: Record<string, number[]> = {},
    learningTags: string[] = ["dog", "beach", "cat"],
    people: Record<string, number[]> = {},
): DetectorLibrary => ({
    files: files.filter(({ id }) => id !== VIDEO_ID),
    embeddings,
    fileIdsByTag: new Map(
        Object.entries({
            dog: [...both, ...dogOnly],
            beach: [...both, ...beachOnly],
            cat: catOnly,
            ...tags,
        }).map(([tag, ids]) => [tag, new Set(ids)]),
    ),
    learningTags: new Set(learningTags),
    people: new Map(
        Object.entries(people).map(([id, fileIds]) => [id, new Set(fileIds)]),
    ),
});

const savedByTag = (): PersistedTagDetectors["byTag"] =>
    (mocks.kv.tagDetectors as PersistedTagDetectors).byTag;

/** Log-odds of `detectors` for one photo. */
const logOddsFor = (
    id: number,
    detectors: readonly TagDetector[],
): Float32Array =>
    detectTags(
        { dim: KIT_EMBEDDING_DIMS, vectors: embeddings.get(id)! },
        detectors,
    );

beforeAll(async () => {
    vi.stubGlobal("self", workerScope);
    vi.stubGlobal("Worker", InProcessWorker);
    await import("@/workers/tag-detector.worker");
});

beforeEach(() => {
    runSessionResets();
    mocks.kv = {};
    mocks.load.mockImplementation(async (key) => mocks.kv[key]);
    mocks.nameVectors.clear();
    posted.length = 0;
});

afterAll(() => {
    runSessionResets();
    vi.unstubAllGlobals();
});

describe("learningPhotoIds", () => {
    const library = libraryWith(
        { dog: [1, 2, 3, UNSCANNED_ID, 9999], cat: [4], other: [5] },
        ["dog", "cat"],
    );

    it("keeps given files with a vector and a learning tag", () => {
        const shortVector = new Map(library.embeddings);
        shortVector.set(3, new Float32Array(4));
        expect(
            learningPhotoIds({ ...library, embeddings: shortVector }).sort(
                (a, b) => a - b,
            ),
        ).toEqual([1, 2, 4]);
    });
});

describe("loadTagDetectors", () => {
    it("learns missing tags and does not learn them again", async () => {
        const library = libraryWith();
        const detectors = await loadTagDetectors(["dog", "beach"], library);
        expect([...detectors.keys()]).toEqual(["dog", "beach"]);
        const dog = [detectors.get("dog")!];
        expect(logOddsFor(41, dog)[0]!).toBeGreaterThan(0);
        expect(logOddsFor(121, dog)[0]!).toBeLessThan(0);
        expect(trainedTagCount()).toBe(2);

        await loadTagDetectors(["dog", "beach"], library);
        expect(trainedTagCount()).toBe(2);
    });

    it("learns only the tag whose photos changed by more than 5%", async () => {
        await loadTagDetectors(["dog", "beach"], libraryWith());
        const before = structuredClone(savedByTag());
        const dog = [...both, ...dogOnly];

        // 3 of 80 photos is 3.75%.
        await loadTagDetectors(
            ["dog", "beach"],
            libraryWith({ dog: [...dog, ...catOnly.slice(0, 3)] }),
        );
        expect(trainedTagCount()).toBe(2);

        // 5 of 80 photos is 6.25%.
        await loadTagDetectors(
            ["dog", "beach"],
            libraryWith({ dog: [...dog, ...catOnly.slice(0, 5)] }),
        );
        expect(trainedTagCount()).toBe(3);
        expect(savedByTag().dog!.taggedIds).not.toBe(before.dog!.taggedIds);
        expect(savedByTag().beach).toEqual(before.beach);
    });

    it("does not learn again when another caller's tags add photos", async () => {
        // On 40 photos that have no learning tag; there are 160 with one.
        const library = libraryWith({ other: untagged });
        await loadTagDetectors(["dog"], library);
        await loadTagDetectors(["dog", "other"], library);
        await loadTagDetectors(["dog"], library);
        expect(trainedTagCount()).toBe(2);
    });

    it("uses saved detectors after a session reset", async () => {
        const library = libraryWith();
        const first = await loadTagDetectors(["dog"], library);
        runSessionResets();
        const second = await loadTagDetectors(["dog"], library);

        expect(trainedTagCount()).toBe(1);
        expect(second.get("dog")!.offset).toBe(first.get("dog")!.offset);
        expect(second.get("dog")!.weights[0]).toBeCloseTo(
            first.get("dog")!.weights[0]!,
            4,
        );
    });

    it.each([{ recipe: -1 }, { modelId: "another-model" }])(
        "ignores saved detectors with %j",
        async (stale) => {
            await loadTagDetectors(["dog"], libraryWith());
            mocks.kv.tagDetectors = {
                ...(mocks.kv.tagDetectors as PersistedTagDetectors),
                ...stale,
            };
            runSessionResets();
            await loadTagDetectors(["dog"], libraryWith());
            expect(trainedTagCount()).toBe(2);
        },
    );

    it("learns again when the saved detectors cannot be read", async () => {
        const warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
        mocks.load.mockRejectedValueOnce(new Error("unreadable"));
        const detectors = await loadTagDetectors(["dog"], libraryWith());
        expect([...detectors.keys()]).toEqual(["dog"]);
        expect(warn).toHaveBeenCalledOnce();
        warn.mockRestore();
    });

    it("saves kit tags without photos, but not tags that are gone", async () => {
        mocks.nameVectors.set("nobody", vectorNear(1000, [2]));
        await loadTagDetectors(
            ["nobody"],
            libraryWith({}, ["dog", "beach", "cat", "nobody"]),
        );
        expect(Object.keys(savedByTag())).toEqual(["nobody"]);
        await loadTagDetectors(["dog"], libraryWith());
        expect(Object.keys(savedByTag())).toEqual(["dog"]);
    });

    it("leaves out tags on no photo or on every learning photo", async () => {
        const library = libraryWith({ everywhere: range(1, 160) });
        const detectors = await loadTagDetectors(
            ["nobody", "everywhere", "dog"],
            library,
        );
        expect([...detectors.keys()]).toEqual(["dog"]);
    });

    it("learns a tag on no photo from its name", async () => {
        mocks.nameVectors.set("nobody", vectorNear(1000, [2]));
        const detectors = await loadTagDetectors(["nobody"], libraryWith());
        const nobody = [detectors.get("nobody")!];
        expect(logOddsFor(121, nobody)[0]!).toBeGreaterThan(
            logOddsFor(41, nobody)[0]!,
        );
    });

    it("learns once for two concurrent calls", async () => {
        const library = libraryWith();
        const [first, second] = await Promise.all([
            loadTagDetectors(["dog"], library),
            loadTagDetectors(["dog"], library),
        ]);
        expect(trainedTagCount()).toBe(1);
        expect(first.get("dog")).toBeDefined();
        expect(second.get("dog")).toEqual(first.get("dog"));
    });

    it("rejects on a worker error and works on the next call", async () => {
        breakNextRequest = true;
        await expect(
            loadTagDetectors(["dog"], libraryWith()),
        ).rejects.toThrow();
        const detectors = await loadTagDetectors(["dog"], libraryWith());
        expect([...detectors.keys()]).toEqual(["dog"]);
    });

    it("learns a rare tag again once its name can be read", async () => {
        const library = libraryWith({ rare: catOnly.slice(0, 10) });
        await loadTagDetectors(["rare"], library);
        expect(savedByTag().rare!.hadNameVector).toBe(false);

        mocks.nameVectors.set("rare", vectorNear(1000, [2]));
        await loadTagDetectors(["rare"], library);
        expect(savedByTag().rare!.hadNameVector).toBe(true);
        await loadTagDetectors(["rare"], library);
        expect(trainedTagCount()).toBe(2);
    });
});

describe("rankFilesForKit", () => {
    const sorted = (ids: number[]): number[] => ids.sort((a, b) => a - b);

    it("puts complete photos before partial before others", async () => {
        // Seven tagged partial photos: too few for the margin of
        // `scoreForKit`, whose order of partial against other is not fixed.
        const ranked = (await rankFilesForKit(
            ["dog", "beach"],
            files,
            libraryWith({
                dog: [...both, ...dogOnly.slice(0, 4)],
                beach: [...both, ...beachOnly.slice(0, 3)],
            }),
        ))!;
        expect(ranked).toHaveLength(200);
        expect(sorted(ranked.slice(0, 40))).toEqual(both);
        expect(sorted(ranked.slice(40, 120))).toEqual([
            ...dogOnly,
            ...beachOnly,
        ]);
        expect(sorted(ranked.slice(120))).toEqual([...catOnly, ...untagged]);
    });

    it("puts complete photos first when the margin applies", async () => {
        const ranked = (await rankFilesForKit(
            ["dog", "beach"],
            files,
            libraryWith(),
        ))!;
        expect(sorted(ranked.slice(0, 40))).toEqual(both);
    });

    it("is undefined when nothing can be learned", async () => {
        expect(
            await rankFilesForKit(["nobody"], files, libraryWith()),
        ).toBeUndefined();
    });

    it("ranks with the one tag that can be learned", async () => {
        const ranked = (await rankFilesForKit(
            ["dog", "nobody"],
            files,
            libraryWith(),
        ))!;
        expect(ranked.slice(0, 80).sort((a, b) => a - b)).toEqual([
            ...both,
            ...dogOnly,
        ]);
    });
});

describe("people named in Ente", () => {
    // Mum is on every second dog photo; nothing in the pictures shows it.
    const isWithMum = (id: number): boolean => id % 2 === 0;
    const taggedMum = dogOnly.filter(isWithMum);
    const newPhotos = range(203, 20);
    const newWithMum = newPhotos.filter(isWithMum);
    const newFiles = newPhotos.map((id) => fileOf(id));
    const withPeople = (people: Record<string, number[]>): DetectorLibrary => ({
        ...libraryWith({ mum: taggedMum }, undefined, people),
        embeddings: new Map([
            ...embeddings,
            ...newPhotos.map((id): [number, Float32Array] => [
                id,
                vectorNear(id, [0]),
            ]),
        ]),
    });
    const library = withPeople({ mum: [...taggedMum, ...newWithMum] });

    const firstHalf = (ranked: number[] | undefined): number[] =>
        ranked!.slice(0, newWithMum.length).sort((a, b) => a - b);

    it("find a tag for a person, which the pictures cannot", async () => {
        const rank = (from: DetectorLibrary): Promise<number[] | undefined> =>
            rankFilesByAnyTag(["mum"], newFiles, from);
        expect(firstHalf(await rank(library))).toEqual(newWithMum);
        expect(firstHalf(await rank(withPeople({})))).not.toEqual(newWithMum);
    });

    it("count for a kit with the person", async () => {
        const ranked = await rankFilesForKit(["dog", "mum"], newFiles, library);
        expect(firstHalf(ranked)).toEqual(newWithMum);
    });

    it("count for examples too", async () => {
        const ranked = await rankFilesByExamples(taggedMum, newFiles, library);
        expect(firstHalf(ranked)).toEqual(newWithMum);
    });

    it("are not weighed for a tag they are not linked to", async () => {
        const stranger = stills.filter((id) => id % 7 === 0);
        const detectors = await loadTagDetectors(
            ["beach", "mum"],
            withPeople({ mum: taggedMum, stranger }),
        );
        expect(detectors.get("mum")!.people!.fileIdsByPerson).toEqual([
            new Set(taggedMum),
        ]);
        const { people } = (
            await loadTagDetectors(["beach"], withPeople({ stranger }))
        ).get("beach")!;
        expect(people).toBeUndefined();
    });

    it("are neither sent to the worker nor saved with a detector", async () => {
        await rankFilesForKit(["dog", "mum"], newFiles, library);
        expect(posted.map(({ peopleSent }) => peopleSent)).not.toContain(true);
        expect(JSON.stringify(mocks.kv)).not.toContain("fileIdsByPerson");
    });
});

describe("rankFilesByAnyTag", () => {
    it("orders stills by the most likely of the tags on each", async () => {
        const library = libraryWith();
        const ranked = await rankFilesByAnyTag(
            ["dog", "beach"],
            files,
            library,
        );
        const detectors = [
            ...(await loadTagDetectors(["dog", "beach"], library)).values(),
        ];
        const best = (id: number): number =>
            Math.max(...logOddsFor(id, detectors));
        expect(ranked).toEqual(
            [...stills].sort((a, b) => best(b) - best(a) || a - b),
        );
    });

    it("is undefined without tags", async () => {
        expect(
            await rankFilesByAnyTag([], files, libraryWith()),
        ).toBeUndefined();
    });
});

describe("rankFilesByExamples", () => {
    const examples = catOnly.slice(0, 10);

    it("puts photos like the examples first", async () => {
        // Cat is not a learning tag, so no other cat photo is compared with.
        const ranked = (await rankFilesByExamples(
            examples,
            files,
            libraryWith({}, ["dog", "beach"]),
        ))!;
        expect(ranked).toHaveLength(200);
        expect(ranked.slice(0, 40).sort((a, b) => a - b)).toEqual(catOnly);
        // 120 learning photos and the 10 examples.
        expect(posted[0]).toMatchObject({ kind: "train", photoCount: 130 });
    });

    it("compares with all scanned stills when few photos are tagged", async () => {
        const library = libraryWith({ few: range(1, 63) }, ["few"]);
        const ranked = (await rankFilesByExamples(examples, files, library))!;
        expect(ranked.slice(0, 10).sort((a, b) => a - b)).toEqual(examples);
        expect(posted[0]).toMatchObject({ kind: "train", photoCount: 200 });
    });

    it("is undefined without scanned examples", async () => {
        expect(
            await rankFilesByExamples(
                [UNSCANNED_ID],
                files,
                libraryWith(),
            ),
        ).toBeUndefined();
    });

    it("is undefined without other photos", async () => {
        const library = libraryWith();
        expect(
            await rankFilesByExamples([1, 2], files, {
                ...library,
                files: [fileOf(1), fileOf(2)],
            }),
        ).toBeUndefined();
    });
});

describe("estimateKitPresence", () => {
    const kits = [
        { id: "k1", tags: ["dog", "beach"] },
        { id: "k2", tags: ["cat", "dog"] },
    ];

    it("gives log-odds per shown still and kit tag", async () => {
        const library = libraryWith();
        const shown = [1, 121, VIDEO_ID, UNSCANNED_ID].map((id) =>
            fileOf(id, id === VIDEO_ID ? FileType.video : FileType.image));
        const estimate = (await estimateKitPresence(kits, shown, library))!;
        expect(estimate.tagNames).toEqual(["dog", "beach", "cat"]);
        expect(estimate.fileIds).toEqual([1, 121]);

        const detectors = [
            ...(await loadTagDetectors(estimate.tagNames, library)).values(),
        ];
        const expected = estimate.fileIds.flatMap((id) =>
            Array.from(logOddsFor(id, detectors), (value, column) =>
                Math.fround(kitChoiceLogOdds(value, detectors[column]!))));
        expect(Array.from(estimate.logOdds)).toEqual(expected);
    });

    it("drops a call that a newer one superseded", async () => {
        const library = libraryWith();
        const results = await Promise.all(
            [1, 2, 3].map((id) =>
                estimateKitPresence(kits, [fileOf(id)], library)),
        );
        expect(results.map((result) => result?.fileIds)).toEqual([
            [1],
            undefined,
            [3],
        ]);
    });
});
