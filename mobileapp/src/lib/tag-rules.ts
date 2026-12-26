import type { EnteFile } from "ente-media/file";
import { extractUserTags } from "@/lib/tags";

/**
 * Tag rules: a file with the key tag also has every listed tag.
 *
 * [Note: Virtual implied tags] Implied tags are never written to a file's
 * metadata. Readers see them through the tag store's effective index and
 * {@link extractEffectiveTags}; writes always start from the explicit tags
 * ({@link extractUserTags}) so an implied tag is never materialized. Rules
 * chain (kitten ⇒ cat ⇒ animal) and cycles are harmless.
 */
export type TagRules = ReadonlyMap<string, readonly string[]>;

let activeTagRules: TagRules = new Map();

/**
 * Publish the rules {@link extractEffectiveTags} applies. Called by the tag
 * store whenever its type config changes.
 */
export const setActiveTagRules = (rules: TagRules): void => {
    activeTagRules = rules;
};

/**
 * Every tag implied by `tag` through the rules, transitively, excluding
 * `tag` itself.
 */
export const impliedTagsOf = (tag: string, rules: TagRules): string[] => {
    const seen = new Set([tag]);
    const pending = [tag];
    const implied: string[] = [];
    while (pending.length > 0) {
        for (const next of rules.get(pending.pop()!) ?? []) {
            if (!seen.has(next)) {
                seen.add(next);
                implied.push(next);
                pending.push(next);
            }
        }
    }
    return implied;
};

/** `tags` followed by every tag they imply that is not already present. */
export const withImpliedTags = (
    tags: readonly string[],
    rules: TagRules,
): string[] => {
    if (rules.size === 0) {
        return [...tags];
    }
    const result = new Set(tags);
    for (const tag of tags) {
        for (const implied of impliedTagsOf(tag, rules)) {
            result.add(implied);
        }
    }
    return [...result];
};

/** The file's user tags plus the tags the active rules imply. */
export const extractEffectiveTags = (file: EnteFile): string[] =>
    withImpliedTags(extractUserTags(file), activeTagRules);

/**
 * Add implied tags to an explicit tag index. Buckets no rule touches keep
 * their identity; without rules the inputs are returned as is.
 */
export const applyTagRulesToIndex = (
    tags: string[],
    fileIdsByTag: Map<string, Set<number>>,
    rules: TagRules,
): { tags: string[]; fileIdsByTag: Map<string, Set<number>> } => {
    if (rules.size === 0) {
        return { tags, fileIdsByTag };
    }
    const effective = new Map(fileIdsByTag);
    const ownedTags = new Set<string>();
    for (const source of rules.keys()) {
        const sourceIds = fileIdsByTag.get(source);
        if (!sourceIds?.size) {
            continue;
        }
        for (const implied of impliedTagsOf(source, rules)) {
            let bucket = effective.get(implied);
            if (!bucket || !ownedTags.has(implied)) {
                bucket = new Set(bucket);
                effective.set(implied, bucket);
                ownedTags.add(implied);
            }
            for (const id of sourceIds) {
                bucket.add(id);
            }
        }
    }
    const tagSet = new Set(tags);
    for (const tag of ownedTags) {
        tagSet.add(tag);
    }
    return {
        tags: tagSet.size === tags.length ? tags : [...tagSet].sort(),
        fileIdsByTag: effective,
    };
};

/**
 * Per tag, the files that lose it when it is removed from them: they have it
 * themselves, and no other tag of theirs implies it.
 */
export const removableFileIdsByTag = (
    explicitFileIdsByTag: ReadonlyMap<string, ReadonlySet<number>>,
    rules: TagRules,
): Map<string, Set<number>> => {
    const removable = new Map(
        [...explicitFileIdsByTag].map(([tag, fileIds]) => [
            tag,
            new Set(fileIds),
        ]),
    );
    for (const source of rules.keys()) {
        for (const implied of impliedTagsOf(source, rules)) {
            for (const fileId of explicitFileIdsByTag.get(source) ?? []) {
                removable.get(implied)?.delete(fileId);
            }
        }
    }
    return removable;
};

/**
 * Rules with `sourceNames` replaced by `targetName` (rename, merge) or
 * dropped (delete, when `targetName` is undefined), on both sides of every
 * rule. Rules that end up empty or self-referencing are removed.
 */
export const rewriteTagRules = (
    rules: TagRules,
    sourceNames: readonly string[],
    targetName: string | undefined,
): Map<string, string[]> => {
    const sources = new Set(sourceNames);
    const rename = (tag: string): string | undefined =>
        sources.has(tag) ? targetName : tag;
    const next = new Map<string, string[]>();
    for (const [tag, implied] of rules) {
        const key = rename(tag);
        if (key === undefined) {
            continue;
        }
        const merged = new Set(next.get(key));
        for (const impliedTag of implied) {
            const renamed = rename(impliedTag);
            if (renamed !== undefined && renamed !== key) {
                merged.add(renamed);
            }
        }
        if (merged.size > 0) {
            next.set(key, [...merged].sort());
        } else {
            next.delete(key);
        }
    }
    return next;
};
