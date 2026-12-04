import { useMemo, type JSX } from "react";
import {
    RadioOptionsSection,
    type SectionState,
} from "@/components/ScopeFilterMenu";
import { Button } from "@/components/ui/button";
import { tagsInCategory } from "@/lib/tag-category-nearness";
import { useTagStore } from "@/stores/tag-store";
import { useUIStore } from "@/stores/ui-store";

/**
 * Sort by nearness to whichever tag in a chosen tag category each file fits
 * closest — one pass ranks the gallery against every tag in the category.
 */
export function TagCategoryNearnessSection({
    sectionState,
}: {
    sectionState: SectionState;
}): JSX.Element {
    const ordering = useUIStore((s) => s.ordering);
    const setOrdering = useUIStore((s) => s.setOrdering);
    const reapplyNearness = useUIStore((s) => s.reapplyNearness);
    const tags = useTagStore((s) => s.tags);
    const typeConfig = useTagStore((s) => s.typeConfig);
    const activeCategory =
        ordering?.kind === "tagCategoryNearness" ? ordering.category : "";

    const options = useMemo(
        () =>
            typeConfig.types.flatMap((category) => {
                const count = tagsInCategory(
                    tags,
                    category,
                    typeConfig.tagTypeByName,
                ).length;
                return count > 0 ?
                    [{ value: category, label: `${category} (${count} tags)` }] :
                    [];
            }),
        [tags, typeConfig],
    );

    return (
        <RadioOptionsSection
            title="Closest tag in category"
            {...sectionState("tagCategoryNearness", activeCategory !== "")}
            value={activeCategory}
            onChange={(category) =>
                setOrdering({ kind: "tagCategoryNearness", category })}
            options={options}
        >
            {activeCategory !== "" ? (
                <div className="px-2 pb-1">
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="w-full"
                        onClick={reapplyNearness}
                    >
                        Reapply
                    </Button>
                </div>
            ) : null}
        </RadioOptionsSection>
    );
}
