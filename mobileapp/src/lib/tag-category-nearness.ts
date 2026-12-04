/**
 * Gallery reorder by visual nearness to whichever tag in a tag category a file
 * fits best.
 *
 * Each tag gets its own prototypes, built from its tagged stills exactly like
 * a one-tag kit. A file's score is its min distance over every tag's
 * prototypes, so sorting by the pooled prototypes ranks each file by the tag
 * it sits closest to.
 */
import type { ReadonlyEmbeddingMap } from "@/lib/kit-embedding";
import { buildKitEmbeddingPrototypes } from "@/lib/kit-nearness-embedding-eval";
import { listKitSeedIds } from "@/lib/kit-nearness-sort";
import { typeForTag } from "@/lib/tag-types";
import type { EnteFile } from "ente-media/file";

/**
 * Tags assigned to `category`, in stable name order.
 */
export const tagsInCategory = (
    tags: readonly string[],
    category: string,
    tagTypeByName: ReadonlyMap<string, string>,
): string[] =>
    tags
        .filter(
            (tag) =>
                tag.length > 0 && typeForTag(tag, tagTypeByName) === category,
        )
        .sort((a, b) => a.localeCompare(b));

/**
 * Pooled CLIP prototypes of every tag in the category. Tags without embedded
 * stills contribute none.
 *
 * @param seedFileById library files eligible as seeds, by id
 */
export const buildTagCategoryPrototypes = (
    categoryTags: readonly string[],
    fileIdsByTag: ReadonlyMap<string, ReadonlySet<number>>,
    seedFileById: ReadonlyMap<number, EnteFile>,
    embeddings: ReadonlyEmbeddingMap,
): ArrayLike<number>[] =>
    categoryTags.flatMap((tag) =>
        buildKitEmbeddingPrototypes(
            listKitSeedIds([tag], fileIdsByTag, seedFileById),
            embeddings,
        ));
