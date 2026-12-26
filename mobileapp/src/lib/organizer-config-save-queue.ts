import { getEnteCore } from "@/core";
import { isOrganizerConfigBootstrapped } from "@/core/organizer-config";
import { mergeMediaJobRecords } from "@/lib/media-jobs";
import type { OrganizerAppConfig } from "@/lib/organizer-config";
import { mergeCloudViewSessions } from "@/lib/view-sessions";
import { wait } from "ente-utils/promise";
import { registerFlush, registerReset } from "@/lib/session-lifecycle";

/** Whether the stores hold the saved config, so that it is safe to save them. */
let configLoaded = false;
let pendingPatch: Partial<OrganizerAppConfig> = {};
let flushing = false;
let flushChain: Promise<void> = Promise.resolve();

/**
 * Coalesce queued patches. `viewSessions` uses LWW merge so two rapid Recents
 * updates in one debounce window do not drop sessions. `mediaJobs` patches hold
 * only the changed jobs, so they are merged too.
 */
const mergePending = (
    current: Partial<OrganizerAppConfig>,
    patch: Partial<OrganizerAppConfig>,
): Partial<OrganizerAppConfig> => {
    const merged: Partial<OrganizerAppConfig> = { ...current, ...patch };
    if (
        current.viewSessions !== undefined &&
        patch.viewSessions !== undefined
    ) {
        merged.viewSessions = mergeCloudViewSessions(
            current.viewSessions,
            patch.viewSessions,
        );
    }
    if (patch.mediaJobs !== undefined) {
        merged.mediaJobs = mergeMediaJobRecords(
            current.mediaJobs,
            patch.mediaJobs,
        );
    }
    return merged;
};

/** Call once the saved config is in the stores. */
export const markOrganizerConfigLoaded = (): void => {
    configLoaded = true;
};

/**
 * Queue a partial app-config write. Rapid edits coalesce into one remote PUT.
 *
 * Only `viewSessions` and `mediaJobs` are merged with what is saved; any other
 * value replaces it. Those are ignored until the saved config is loaded: they
 * would be the defaults plus one change, and wipe the rest.
 */
export const enqueueOrganizerConfigPatch = (
    patch: Partial<OrganizerAppConfig>,
): void => {
    const isMerged =
        patch.viewSessions !== undefined || patch.mediaJobs !== undefined;
    if (!configLoaded && !isMerged) {
        return;
    }
    pendingPatch = mergePending(pendingPatch, patch);
    if (!isOrganizerConfigBootstrapped()) {
        return;
    }
    void flushOrganizerConfigQueue();
};

/** `config` with the changes still waiting to be saved, e.g. after a failed write. */
export const withPendingOrganizerConfigPatch = (
    config: OrganizerAppConfig,
): OrganizerAppConfig => ({ ...config, ...mergePending(config, pendingPatch) });

/** True when a cloud config patch is queued or a flush is in flight. */
export const hasPendingOrganizerConfigPatch = (): boolean =>
    Object.keys(pendingPatch).length > 0 || flushing;

/**
 * Flush any patches queued before organizer bootstrap completed.
 */
export const flushOrganizerConfigQueueIfReady = (): Promise<void> => {
    if (!isOrganizerConfigBootstrapped()) {
        return Promise.resolve();
    }
    if (Object.keys(pendingPatch).length === 0 && !flushing) {
        return flushChain;
    }
    return flushOrganizerConfigQueue();
};

const flushOrganizerConfigQueue = (): Promise<void> => {
    flushChain = flushChain
        .catch(() => undefined)
        .then(async () => {
            if (flushing || !isOrganizerConfigBootstrapped()) {
                return;
            }
            flushing = true;
            let failed = false;
            try {
                while (Object.keys(pendingPatch).length > 0) {
                    await wait(0);
                    const toFlush = pendingPatch;
                    pendingPatch = {};
                    try {
                        await getEnteCore().patchOrganizerConfig(toFlush);
                    } catch (error) {
                        pendingPatch = mergePending(toFlush, pendingPatch);
                        console.warn(
                            "Failed to persist organizer app config",
                            error,
                        );
                        failed = true;
                        break;
                    }
                }
            } finally {
                flushing = false;
                // Retry only when new work arrived during a successful flush —
                // not on hard failure (avoids a tight loop).
                if (!failed && Object.keys(pendingPatch).length > 0) {
                    void flushOrganizerConfigQueue();
                }
            }
        });
    return flushChain;
};

const resetOrganizerConfigSaveQueue = (): void => {
    configLoaded = false;
    pendingPatch = {};
    flushing = false;
};

/** Longest a flush waits on the organizer config PUT (logout and lock await it). */
const ORGANIZER_FLUSH_WAIT_MS = 5_000;

registerFlush(() =>
    Promise.race([
        flushOrganizerConfigQueueIfReady(),
        new Promise<void>((resolve) =>
            setTimeout(resolve, ORGANIZER_FLUSH_WAIT_MS)),
    ]));
registerReset(resetOrganizerConfigSaveQueue);
