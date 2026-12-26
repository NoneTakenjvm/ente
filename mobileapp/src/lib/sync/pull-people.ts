import { getEnteCore } from "@/core";
import { loadKv, saveKv, type PersistedPeople } from "@/db/kv";
import { getSessionCacheKey } from "@/lib/cache-key";
import type { PeopleIndex } from "@/lib/people-evidence";

/** Load the saved photo lists of the people named in Ente. */
export const hydratePeople = async (): Promise<PeopleIndex> =>
    toPeopleIndex(
        (await loadSaved(getSessionCacheKey()))?.fileIdsByPerson ?? {},
    );

/**
 * Pull changes to the people named in Ente and save them encrypted.
 *
 * @param cacheKey of the session that asks. Should another account sign in
 * meanwhile, it cannot read what is saved here, and pulls its own people.
 * @returns all people, or `undefined` when nothing changed.
 */
export const pullPeople = async (
    cacheKey: string,
): Promise<PeopleIndex | undefined> => {
    const saved = await loadSaved(cacheKey);
    const fileIdsByPerson = { ...saved?.fileIdsByPerson };
    let updatedAt = saved?.updatedAt ?? 0;
    for (;;) {
        const changes = await getEnteCore().getPeopleChanges(updatedAt);
        if (changes.length === 0) {
            break;
        }
        for (const change of changes) {
            updatedAt = Math.max(updatedAt, change.updatedAt);
            if (change.fileIds.length > 0) {
                fileIdsByPerson[change.id] = change.fileIds;
            } else {
                delete fileIdsByPerson[change.id];
            }
        }
    }
    if (updatedAt === saved?.updatedAt || updatedAt === 0) {
        return undefined;
    }
    await saveKv("people", { updatedAt, fileIdsByPerson }, cacheKey);
    return toPeopleIndex(fileIdsByPerson);
};

/** Failing to load only means pulling everything again. */
const loadSaved = (cacheKey: string): Promise<PersistedPeople | undefined> =>
    loadKv("people", cacheKey).catch(() => undefined);

const toPeopleIndex = (
    fileIdsByPerson: Record<string, number[]>,
): PeopleIndex =>
    new Map(
        Object.entries(fileIdsByPerson).map(([personId, fileIds]) => [
            personId,
            new Set(fileIds),
        ]),
    );
