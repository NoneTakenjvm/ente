/**
 * The people a user named in an official Ente app.
 *
 * [Note: People named in Ente]
 *
 * Ente's apps find and group faces on the device. A group that the user names
 * is saved as a "cgroup" user entity: gzipped JSON, encrypted with a key that is
 * itself encrypted with the master key. This app only reads these entities, and
 * keeps nothing but which photos each person is on. Names, birthdays, email
 * addresses and the places of faces never leave this file.
 *
 * @see `web/packages/new/photos/services/user-entity`
 */
import { decryptBlobBytes, decryptBox } from "ente-base/crypto";
import { z } from "zod";
import { gunzipToString } from "@/lib/gzip";
import { requireAuth, type CoreSession } from "../session";
import type { HttpClient } from "./http";

const PeopleDiffResponse = z.object({
    diff: z.array(
        z.object({
            id: z.string(),
            /** Null once deleted, like `header`. */
            encryptedData: z.string().nullable(),
            header: z.string().nullable(),
            isDeleted: z.boolean(),
            updatedAt: z.number(),
        }),
    ),
});

const EntityKeyResponse = z.object({
    encryptedKey: z.string(),
    /** The nonce, despite its name. */
    header: z.string(),
});

const Person = z.object({
    name: z.string().nullish(),
    isHidden: z.boolean().nullish(),
    assigned: z
        .array(z.object({ faces: z.array(z.string()) }).nullish())
        .nullish(),
    rejectedFaceIDs: z.array(z.string()).nullish(),
    /** Photos added by hand, where no face was found. */
    manuallyAssigned: z.array(z.number()).nullish(),
});

export interface PersonChange {
    id: string;
    updatedAt: number;
    /** Photos the person is on; none once deleted, hidden or without a name. */
    fileIds: number[];
}

const CHANGES_PER_REQUEST = 500;

/** Fetch and decrypt the people that changed since {@link sinceTime}. */
export const getPeopleChanges = async (
    http: HttpClient,
    session: CoreSession,
    sinceTime: number,
): Promise<PersonChange[]> => {
    const { diff } = PeopleDiffResponse.parse(
        await http.authFetchJSON("/user-entity/entity/diff", {
            type: "cgroup",
            sinceTime,
            limit: CHANGES_PER_REQUEST,
        }),
    );
    if (diff.length === 0) {
        return [];
    }
    const entityKey = await fetchEntityKey(http, session);
    return Promise.all(
        diff.map(
            async ({ id, updatedAt, isDeleted, encryptedData, header }) => ({
                id,
                updatedAt,
                fileIds: isDeleted ?
                    [] :
                    photosOf(
                        await decryptPerson(encryptedData!, header!, entityKey),
                    ),
            }),
        ),
    );
};

const fetchEntityKey = async (
    http: HttpClient,
    session: CoreSession,
): Promise<string> => {
    const { encryptedKey, header } = EntityKeyResponse.parse(
        await http.authFetchJSON("/user-entity/key", { type: "cgroup" }),
    );
    return decryptBox(
        { encryptedData: encryptedKey, nonce: header },
        requireAuth(session).masterKey,
    );
};

const decryptPerson = async (
    encryptedData: string,
    decryptionHeader: string,
    entityKey: string,
): Promise<z.infer<typeof Person>> => {
    const bytes = await decryptBlobBytes(
        { encryptedData, decryptionHeader },
        entityKey,
    );
    return Person.parse(JSON.parse(await gunzipToString(bytes)));
};

const photosOf = ({
    name,
    isHidden,
    assigned,
    rejectedFaceIDs,
    manuallyAssigned,
}: z.infer<typeof Person>): number[] => {
    if (!name || isHidden) {
        return [];
    }
    const rejected = new Set(rejectedFaceIDs);
    const faceIds = (assigned ?? [])
        .flatMap((group) => group?.faces ?? [])
        .filter((faceId) => !rejected.has(faceId));
    // A face id starts with the id of its photo: `<file id>_<box>`.
    const fileIds = faceIds.map((faceId) => Number.parseInt(faceId, 10));
    return [...new Set([...fileIds, ...(manuallyAssigned ?? [])])];
};
