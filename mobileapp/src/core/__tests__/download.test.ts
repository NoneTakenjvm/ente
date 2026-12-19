import { afterEach, describe, expect, it, vi } from "vitest";
import type { EnteFile } from "ente-media/file";
import type { HttpClient } from "@/core/api/http";
import { fetchEncryptedFile, fetchEncryptedThumbnail } from "@/core/download";
import type { CoreSession } from "@/core/session";

const http = {
    apiOrigin: () => "https://museum.example",
    authHeaders: () => ({}),
    ensureOk: () => undefined,
} as unknown as HttpClient;
const session = { authToken: "t", masterKey: "m", userID: 1 } as CoreSession;

const fileWithHeaders = (fileHeader: string, thumbHeader: string): EnteFile =>
    ({
        id: 7,
        file: { decryptionHeader: fileHeader },
        thumbnail: { decryptionHeader: thumbHeader },
    }) as unknown as EnteFile;

describe("download URLs", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("changes when a file is replaced in place (same id, new header)", async () => {
        const fetchMock = vi.fn((_url: string) =>
            Promise.resolve(new Response(new Uint8Array([1]))));
        vi.stubGlobal("fetch", fetchMock);

        await fetchEncryptedFile(http, session, fileWithHeaders("a+/=", "x"));
        await fetchEncryptedFile(http, session, fileWithHeaders("b", "x"));
        await fetchEncryptedThumbnail(http, session, fileWithHeaders("a", "p"));
        await fetchEncryptedThumbnail(http, session, fileWithHeaders("a", "q"));

        const urls = fetchMock.mock.calls.map((call) => String(call[0]));
        expect(urls[0]).toContain("/files/download/7?");
        expect(urls[0]).toContain("v=a%2B%2F%3D");
        expect(urls[0]).not.toBe(urls[1]);
        expect(urls[2]).toContain("/files/preview/7?");
        expect(urls[2]).not.toBe(urls[3]);
    });
});
