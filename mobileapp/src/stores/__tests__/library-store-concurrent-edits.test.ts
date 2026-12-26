import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EnteFile } from "ente-media/file";
import { ItemVisibility } from "ente-media/file-metadata";
import type * as Rotate from "@/lib/rotate";

const mocks = vi.hoisted(() => ({
    core: {
        getUserID: (): number => 1,
        getCollectionFilesContext: (): object => ({}),
        moveFilesToTrash: vi.fn(),
        uploadCroppedImage: vi.fn(),
        updateRotatedImageInPlace: vi.fn(),
        getDecryptedFile: vi.fn(),
        bootstrapOrganizerConfig: vi.fn(),
    },
    trash: {
        items: [] as Array<{ file: unknown }>,
        seedTrashedFiles: vi.fn(),
        syncTrash: vi.fn(),
    },
    pullFiles: vi.fn(),
    configCollection: undefined as unknown,
    flushConfig: vi.fn(async () => undefined),
    markConfigLoaded: vi.fn(),
}));

vi.mock("@/core", () => ({ getEnteCore: () => mocks.core }));
vi.mock("@/core/organizer-config", () => ({
    getOrganizerConfigCollection: () => mocks.configCollection,
}));
vi.mock("@/db", () => ({ bindOrganizerDB: vi.fn() }));
vi.mock("@/db/cursors", () => ({ clearAllSyncCursors: vi.fn() }));
vi.mock("@/db/file-shards", () => ({
    loadEncryptedFilesSharded: vi.fn(),
    markLibraryCacheFilesDirty: vi.fn(),
    saveEncryptedFilesSharded: vi.fn(async () => undefined),
}));
vi.mock("@/db/kv", () => ({
    loadKv: vi.fn(async () => undefined),
    saveKv: vi.fn(async () => undefined),
}));
vi.mock("@/lib/cache-key", () => ({
    initSessionCacheKey: vi.fn(),
    getSessionCacheKey: () => "key",
    hasSessionCacheKey: () => false,
}));
vi.mock("@/lib/sync/pull-collections", () => ({
    pullCollections: vi.fn(async (collections: unknown) => ({
        collections,
        didUpdate: false,
    })),
}));
vi.mock("@/lib/sync/pull-files", () => ({ pullFiles: mocks.pullFiles }));
vi.mock("@/lib/organizer-config-save-queue", () => ({
    enqueueOrganizerConfigPatch: vi.fn(),
    flushOrganizerConfigQueueIfReady: mocks.flushConfig,
    markOrganizerConfigLoaded: mocks.markConfigLoaded,
    withPendingOrganizerConfigPatch: (config: unknown) => config,
}));
vi.mock("@/lib/outbox-runner", () => ({
    drainTagOutbox: vi.fn(async () => undefined),
    flushTagOutboxNow: vi.fn(async () => undefined),
    requestTagOutboxFlush: vi.fn(),
}));
vi.mock("@/lib/thumbnail-cache", () => ({
    invalidateThumbnailCache: vi.fn(async () => undefined),
    primeThumbnailFromBytes: vi.fn(),
    primeVideoThumbnailFromBytes: vi.fn(),
    requestThumbnail: vi.fn(),
}));
vi.mock("@/lib/video-media-cache", () => ({
    clearVideoDiskCache: vi.fn(),
    transferSessionVideoUrl: vi.fn(),
}));
vi.mock("@/lib/organizer-clip-sync", () => ({
    carryOverOrganizerClip: vi.fn(async () => undefined),
    dropOrganizerClip: vi.fn(async () => undefined),
    pullOrganizerClipSync: vi.fn(async () => new Map()),
    backfillOrganizerClipUploads: vi.fn(),
}));
vi.mock("@/lib/similarity-job", () => ({ removePhashEntry: vi.fn() }));
vi.mock("@/stores/phash-index-store", () => ({
    usePhashIndexStore: { getState: () => ({ entries: new Map() }) },
}));
vi.mock("@/stores/embedding-index-store", () => ({
    useEmbeddingIndexStore: { getState: () => ({ isHydrated: false }) },
}));
vi.mock("@/stores/people-store", () => ({
    syncPeople: vi.fn(async () => undefined),
    usePeopleStore: { getState: () => ({}) },
}));
vi.mock("@/stores/trash-store", () => ({
    useTrashStore: { getState: () => mocks.trash },
}));
vi.mock("@/lib/renderable-image", () => ({
    toRenderableImageBlob: vi.fn(async () => new Blob(["image"])),
}));
vi.mock("@/lib/rotate", async (importActual) => ({
    ...(await importActual<typeof Rotate>()),
    rotateImageBytes: vi.fn(async () => ({
        bytes: new Uint8Array([2]),
        width: 1,
        height: 1,
    })),
}));
vi.mock("@/lib/favorite-outbox", () => ({
    ensureFavoriteOutboxHydrated: vi.fn(async () => undefined),
    getFavoriteOutboxEntries: () => [],
    hydrateFavoriteOutbox: vi.fn(),
    reconcileFavoriteOutboxWithLibrary: vi.fn(async () => undefined),
    removeFavoriteOutboxForFileIds: vi.fn(async () => undefined),
    upsertFavoriteOutboxEntry: vi.fn(),
    remapFavoriteOutboxFileId: vi.fn(async () => undefined),
    unsyncedUpdatesFromFavoriteOutbox: () => new Map(),
}));
vi.mock("@/lib/favorite-membership", () => ({
    ensureFavoriteMembershipHydrated: vi.fn(async () => undefined),
    hydrateFavoriteMembership: vi.fn(),
    remapFavoriteMembershipFileId: vi.fn(async () => undefined),
    removeFavoriteMembershipForFileIds: vi.fn(async () => undefined),
    resetFavoriteMembershipForFullSync: vi.fn(),
    getFavoriteMembershipIds: () => new Set(),
    isFavoriteMembershipReady: () => true,
}));
vi.mock("@/lib/derived-replace-outbox", () => ({
    remapDerivedReplaceOutboxFileId: vi.fn(async () => undefined),
    removeDerivedReplaceOutboxEntries: vi.fn(async () => undefined),
    removeDerivedReplaceOutboxEntryIfCurrent: vi.fn(async () => true),
    upsertDerivedReplaceOutboxEntry: vi.fn(async () => 1),
}));

import {
    clearTagOutbox,
    getTagOutboxEntry,
    hydrateTagOutbox,
    removeTagOutboxEntries,
} from "@/lib/tag-outbox";
import { fileWithOrganizerTags } from "@/lib/tag-writes";
import { extractTags } from "@/lib/tags";
import {
    clearVisibilityOutbox,
    hydrateVisibilityOutbox,
    isFileArchivedLocally,
} from "@/lib/visibility-outbox";
import { useLibraryStore } from "../library-store";
import { useSelectionStore } from "../selection-store";
import { useTagSpeedStore } from "../tag-speed-store";
import { useTagStore } from "../tag-store";

const SOURCE = 2;
const UPLOADED = 100;

type MagicMetadata = EnteFile["magicMetadata"];

const visibilityMetadata = (
    visibility: ItemVisibility,
    version = 1,
): MagicMetadata => ({ version, count: 1, data: { visibility } });

const makeFile = (
    id: number,
    tags: string[],
    magicMetadata?: MagicMetadata,
): EnteFile =>
    fileWithOrganizerTags(
        {
            id,
            ownerID: 1,
            collectionID: 10,
            updationTime: 1,
            metadata: { title: `${id}.jpg`, fileType: 0 },
            magicMetadata,
        } as unknown as EnteFile,
        tags,
    );

const library = () => useLibraryStore.getState();

const setFiles = (files: EnteFile[]): void => {
    useLibraryStore.setState({
        allFiles: files,
        fileIndexById: new Map(files.map((file, index) => [file.id, index])),
    });
    useTagStore.getState().rebuildFromFiles(files);
};

const seed = (magicMetadata?: MagicMetadata): void => {
    setFiles([
        makeFile(1, []),
        makeFile(SOURCE, ["beach", "old"], magicMetadata),
        makeFile(3, []),
    ]);
};

const ids = (): number[] => library().allFiles.map((file) => file.id);

const tagsOf = (fileId: number): string[] =>
    extractTags(library().getFileById(fileId)!).sort();

const taggedIds = (tag: string): number[] => [
    ...(useTagStore.getState().explicitFileIdsByTag.get(tag) ?? []),
];

const addTag = (fileId: number, tag: string): Promise<void> =>
    library().updateTagsOnFile(fileId, (tags) => [...tags, tag]);

const deferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
};

/** Start a crop of the source and hold its upload until `finish` is called. */
const startCrop = async (options?: {
    autoCropped?: boolean;
}): Promise<{ finish: () => Promise<EnteFile> }> => {
    const upload = deferred<EnteFile>();
    mocks.core.uploadCroppedImage.mockReturnValue(upload.promise);
    const { finalize } = library().cropAndReplaceFileOptimistic(
        SOURCE,
        new Uint8Array([1]),
        { width: 1, height: 1 },
        { sourceBytes: new Uint8Array([0]), ...options },
    );
    await vi.waitFor(() => {
        expect(mocks.core.uploadCroppedImage).toHaveBeenCalled();
    });
    const [source, , , , , tags] = mocks.core.uploadCroppedImage.mock
        .calls[0] as [EnteFile, unknown, unknown, unknown, unknown, string[]];
    return {
        finish: (): Promise<EnteFile> => {
            // Like the real upload, the copy keeps the source's archive state.
            upload.resolve(makeFile(UPLOADED, tags, source.magicMetadata));
            return finalize;
        },
    };
};

/** The collection that holds the saved config, with these pinned tags. */
const configCollection = (pinnedTags: string[]): object => ({
    id: 10,
    magicMetadata: { data: { _organizer_app_v1: { pinnedTags } } },
});

beforeEach(async () => {
    vi.clearAllMocks();
    mocks.trash.items = [];
    mocks.trash.seedTrashedFiles.mockReset().mockImplementation(
        async (files: EnteFile[]) => {
            mocks.trash.items.push(...files.map((file) => ({ file })));
        },
    );
    mocks.core.moveFilesToTrash.mockReset();
    mocks.core.uploadCroppedImage.mockReset();
    mocks.configCollection = configCollection([]);
    mocks.core.bootstrapOrganizerConfig.mockResolvedValue({ created: false });
    mocks.pullFiles.mockReset();
    library().reset();
    useTagStore.getState().reset();
    useSelectionStore.getState().reset();
    clearTagOutbox();
    clearVisibilityOutbox();
    await Promise.all([hydrateTagOutbox(), hydrateVisibilityOutbox()]);
    useLibraryStore.setState({
        collections: [{ id: 10, type: "album", owner: { id: 1 } } as never],
    });
    seed();
});

describe("tags and state while a crop uploads", () => {
    it("moves tags added and removed during the upload to the new file", async () => {
        const crop = await startCrop();
        await addTag(SOURCE, "new");
        await library().updateTagsOnFile(SOURCE, (tags) =>
            tags.filter((tag) => tag !== "old"));
        await crop.finish();

        const expected = ["beach", "cropped", "new"];
        expect(ids()).toEqual([1, UPLOADED, 3]);
        expect(tagsOf(UPLOADED)).toEqual(expected);
        expect(taggedIds("new")).toEqual([UPLOADED]);
        expect(taggedIds("beach")).toEqual([UPLOADED]);
        expect(taggedIds("old")).toEqual([]);
        expect(
            [...getTagOutboxEntry(UPLOADED)!.intendedTags].sort(),
        ).toEqual(expected);
        expect(getTagOutboxEntry(SOURCE)).toBeUndefined();
    });

    it("keeps the auto-cropped marker", async () => {
        const crop = await startCrop({ autoCropped: true });
        await crop.finish();

        expect(mocks.core.uploadCroppedImage.mock.calls[0]![5]).toContain(
            "auto-cropped",
        );
        expect(tagsOf(UPLOADED)).toContain("auto-cropped");
    });

    it("merges tags when a sync listed the new file before the swap", async () => {
        const crop = await startCrop();
        await addTag(SOURCE, "during");
        mocks.core.moveFilesToTrash.mockImplementationOnce(async () => {
            setFiles([
                ...library().allFiles,
                makeFile(UPLOADED, ["beach", "old", "cropped"]),
            ]);
            await addTag(UPLOADED, "extra");
        });
        await crop.finish();

        expect(ids()).toEqual([1, UPLOADED, 3]);
        expect(tagsOf(UPLOADED)).toEqual(
            ["beach", "cropped", "during", "extra", "old"],
        );
    });

    it("tags and archives the new file through the old id", async () => {
        const crop = await startCrop();
        await crop.finish();
        await library().batchUpdateTagsOnFiles([SOURCE], (tags) => [
            ...tags,
            "bulk",
        ]);
        await library().batchSetArchived([SOURCE], true);

        expect(tagsOf(UPLOADED)).toContain("bulk");
        expect(isFileArchivedLocally(library().getFileById(UPLOADED)!)).toBe(
            true,
        );
    });

    it("keeps the selection and follows the old id to the new file", async () => {
        useSelectionStore.setState({ selectedIds: [1, SOURCE] });
        const crop = await startCrop();
        await crop.finish();

        expect(useSelectionStore.getState().selectedIds).toEqual([1, UPLOADED]);
        expect(library().getCurrentFile(SOURCE)?.id).toBe(UPLOADED);
        await addTag(SOURCE, "later");
        expect(tagsOf(UPLOADED)).toContain("later");
    });

    it("archives the new file when the source is archived mid-upload", async () => {
        const crop = await startCrop();
        await library().batchSetArchived([SOURCE], true);
        await crop.finish();

        expect(isFileArchivedLocally(library().getFileById(UPLOADED)!)).toBe(
            true,
        );
    });

    it("leaves the new file visible when un-archived mid-upload", async () => {
        seed(visibilityMetadata(ItemVisibility.archived));
        const crop = await startCrop();
        await library().batchSetArchived([SOURCE], false);
        await crop.finish();

        expect(isFileArchivedLocally(library().getFileById(UPLOADED)!)).toBe(
            false,
        );
    });
});

describe("tags while a rotate uploads", () => {
    it("keeps a tag added mid-rotate and queues it", async () => {
        const original = library().getFileById(SOURCE)!;
        const upload = deferred<EnteFile>();
        mocks.core.getDecryptedFile.mockResolvedValue(new Uint8Array([0]));
        mocks.core.updateRotatedImageInPlace.mockReturnValue(upload.promise);

        const rotate = library().rotateAndUploadFile(SOURCE, 90);
        await vi.waitFor(() => {
            expect(mocks.core.updateRotatedImageInPlace).toHaveBeenCalled();
        });
        await addTag(SOURCE, "new");
        upload.resolve(original);
        await rotate;

        const expected = ["beach", "new", "old", "rotated"];
        expect(tagsOf(SOURCE)).toEqual(expected);
        expect([...getTagOutboxEntry(SOURCE)!.intendedTags].sort()).toEqual(
            expected,
        );
        expect(
            mocks.core.updateRotatedImageInPlace.mock.calls[0],
        ).toHaveLength(4);
    });
});

describe("local changes while a sync pulls", () => {
    const startSync = async (): Promise<{
        snapshot: EnteFile[];
        finish: (files: EnteFile[]) => Promise<void>;
    }> => {
        const pull = deferred<object>();
        mocks.pullFiles.mockReturnValue(pull.promise);
        const snapshot = library().allFiles;
        const sync = library().syncRemote();
        await vi.waitFor(() => {
            expect(mocks.pullFiles).toHaveBeenCalled();
        });
        return {
            snapshot,
            finish: (files: EnteFile[]): Promise<void> => {
                pull.resolve({ files, didUpdate: true });
                return sync;
            },
        };
    };

    it("keeps a tag the server accepted during the pull", async () => {
        const sync = await startSync();
        await addTag(SOURCE, "during");
        const live = library().getFileById(SOURCE)!;
        library().patchFiles([
            {
                ...live,
                pubMagicMetadata: { ...live.pubMagicMetadata!, version: 2 },
            },
        ]);
        await removeTagOutboxEntries([SOURCE]);
        await sync.finish([...sync.snapshot]);

        expect(tagsOf(SOURCE)).toContain("during");
        expect(taggedIds("during")).toEqual([SOURCE]);
    });

    it("keeps the row of a file that is being replaced", async () => {
        mocks.trash.seedTrashedFiles.mockImplementationOnce(
            async (files: EnteFile[]) => {
                mocks.trash.items.push(...files.map((file) => ({ file })));
                mocks.pullFiles.mockResolvedValue({
                    files: library().allFiles.filter(
                        (file) => file.id !== SOURCE,
                    ),
                    didUpdate: true,
                });
                await library().syncRemote();
                expect(ids()).toContain(SOURCE);
                await addTag(SOURCE, "late");
            },
        );
        const crop = await startCrop();
        await crop.finish();

        expect([...ids()].sort((a, b) => a - b)).toEqual([1, 3, UPLOADED]);
        expect(tagsOf(UPLOADED)).toContain("late");
    });

    it("keeps a setting that was still waiting to be saved", async () => {
        mocks.flushConfig.mockImplementationOnce(async () => {
            mocks.configCollection = configCollection(["new"]);
        });
        const sync = await startSync();
        await sync.finish(sync.snapshot);

        expect(useTagSpeedStore.getState().pinnedTags).toEqual(["new"]);
        expect(mocks.markConfigLoaded).toHaveBeenCalled();
    });

    it("keeps an archive write accepted during the pull", async () => {
        seed(visibilityMetadata(ItemVisibility.visible));
        const sync = await startSync();
        library().patchFiles([
            {
                ...library().getFileById(SOURCE)!,
                magicMetadata: visibilityMetadata(ItemVisibility.archived, 2),
            },
        ]);
        await sync.finish(sync.snapshot.map((file) => ({ ...file })));

        expect(library().getFileById(SOURCE)!.magicMetadata).toEqual(
            visibilityMetadata(ItemVisibility.archived, 2),
        );
    });
});

describe("patchFiles with accepted writes", () => {
    it("keeps newer private metadata than the write started from", () => {
        const started = library().getFileById(SOURCE)!;
        const newer = visibilityMetadata(ItemVisibility.archived, 3);
        setFiles([{ ...started, magicMetadata: newer }]);

        const written = makeFile(SOURCE, ["written"]);
        library().patchFiles([
            {
                ...written,
                pubMagicMetadata: { ...written.pubMagicMetadata!, version: 5 },
            },
        ]);

        expect(library().getFileById(SOURCE)!.magicMetadata).toBe(newer);
        expect(tagsOf(SOURCE)).toEqual(["written"]);
    });

    it("applies an archive write while its outbox entry remains", async () => {
        await library().batchSetArchived([SOURCE], true);
        const accepted = visibilityMetadata(ItemVisibility.archived, 2);
        library().patchFiles([
            { ...library().getFileById(SOURCE)!, magicMetadata: accepted },
        ]);

        expect(library().getFileById(SOURCE)!.magicMetadata).toEqual(accepted);
    });
});
