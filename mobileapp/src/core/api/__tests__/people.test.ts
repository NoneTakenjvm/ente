import {
    encryptBlob,
    encryptBox,
    generateBlobOrStreamKey,
    generateKey,
} from "ente-base/crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { gzipString } from "@/lib/gzip";
import type { CoreSession } from "../../session";
import type { HttpClient } from "../http";
import { getPeopleChanges } from "../people";

const session: CoreSession = { authToken: "token", userID: 1 };
let entityKey: string;
let keyResponse: unknown;

beforeAll(async () => {
    session.masterKey = await generateKey();
    entityKey = await generateBlobOrStreamKey();
    const { encryptedData, nonce } = await encryptBox(
        entityKey,
        session.masterKey,
    );
    keyResponse = { encryptedKey: encryptedData, header: nonce };
});

/** A server that has `diff`, and the requests it got. */
const serverWith = (
    diff: unknown[],
): { http: HttpClient; requests: unknown[] } => {
    const requests: unknown[] = [];
    const authFetchJSON = async (
        path: string,
        query: unknown,
    ): Promise<unknown> => {
        requests.push([path, query]);
        return path === "/user-entity/key" ? keyResponse : { diff };
    };
    return { http: { authFetchJSON } as unknown as HttpClient, requests };
};

/** A person as Ente's apps save one. */
const entityOf = async (
    id: string,
    person: Record<string, unknown>,
): Promise<unknown> => {
    const { encryptedData, decryptionHeader } = await encryptBlob(
        await gzipString(JSON.stringify(person)),
        entityKey,
    );
    return {
        id,
        userID: 1,
        type: "cgroup",
        encryptedData,
        header: decryptionHeader,
        isDeleted: false,
        createdAt: 5,
        updatedAt: 10,
    };
};

describe("getPeopleChanges", () => {
    it("reads which photos a named person is on, and nothing else", async () => {
        const { http, requests } = serverWith([
            await entityOf("person-1", {
                name: "Anna",
                email: "anna@example.com",
                birthDate: "1990-01-02",
                isHidden: false,
                assigned: [
                    {
                        id: "cluster-1",
                        faces: ["12_10_20_30_40", "12_50_20_70_40", "15_1_2_3_4"],
                    },
                    { id: "cluster-2", faces: ["20_1_2_3_4", "21_1_2_3_4"] },
                ],
                rejectedFaceIDs: ["21_1_2_3_4"],
                manuallyAssigned: [15, 99],
                avatarFaceID: "12_10_20_30_40",
            }),
        ]);
        expect(await getPeopleChanges(http, session, 3)).toEqual([
            { id: "person-1", updatedAt: 10, fileIds: [12, 15, 20, 99] },
        ]);
        expect(requests).toEqual([
            [
                "/user-entity/entity/diff",
                { type: "cgroup", sinceTime: 3, limit: 500 },
            ],
            ["/user-entity/key", { type: "cgroup" }],
        ]);
    });

    it("lists no photos for people who are hidden, unnamed or deleted", async () => {
        const assigned = [{ id: "cluster", faces: ["12_1_2_3_4"] }];
        const { http } = serverWith([
            await entityOf("hidden", { name: "Bob", isHidden: true, assigned }),
            await entityOf("unnamed", { name: "", isHidden: false, assigned }),
            {
                id: "deleted",
                encryptedData: null,
                header: null,
                isDeleted: true,
                updatedAt: 11,
            },
        ]);
        expect(await getPeopleChanges(http, session, 0)).toEqual([
            { id: "hidden", updatedAt: 10, fileIds: [] },
            { id: "unnamed", updatedAt: 10, fileIds: [] },
            { id: "deleted", updatedAt: 11, fileIds: [] },
        ]);
    });

    it("does not ask for the key when nothing changed", async () => {
        const { http, requests } = serverWith([]);
        expect(await getPeopleChanges(http, session, 7)).toEqual([]);
        expect(requests).toHaveLength(1);
    });

    it("fails when the data was tampered with", async () => {
        const entity = (await entityOf("person-1", { name: "Anna" })) as {
            encryptedData: string;
        };
        const bytes = Uint8Array.from(atob(entity.encryptedData), (char) =>
            char.charCodeAt(0));
        bytes[bytes.length - 1]! ^= 1;
        entity.encryptedData = btoa(String.fromCharCode(...bytes));
        const { http } = serverWith([entity]);
        await expect(getPeopleChanges(http, session, 0)).rejects.toThrow();
    });
});
