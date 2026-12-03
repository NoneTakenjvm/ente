import { useState, type FormEvent, type JSX } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from "@/components/ui/card";
import { useTagStore } from "@/stores/tag-store";
import { RemovableTagBadge, TagPickerSelect } from "./TagPickerControls";

/**
 * Create and edit tag rules: a photo with one tag also counts as having
 * others. See [Note: Virtual implied tags].
 */
export function TagRulesCard({ userTags }: { userTags: string[] }): JSX.Element {
    const rules = useTagStore((s) => s.typeConfig.impliedTagsByName);
    const setImpliedTags = useTagStore((s) => s.setImpliedTags);
    const [sourceTag, setSourceTag] = useState<string>("");
    const [draftTags, setDraftTags] = useState<string[]>([]);

    const handleAddRule = (event: FormEvent): void => {
        event.preventDefault();
        setImpliedTags(sourceTag, [...(rules.get(sourceTag) ?? []), ...draftTags]);
        setSourceTag("");
        setDraftTags([]);
    };

    const ruleEntries = [...rules].sort(([left], [right]) =>
        left.localeCompare(right));

    return (
        <Card>
            <CardHeader>
                <CardTitle>Tag rules</CardTitle>
                <CardDescription>
                    A photo with the first tag also counts as having the others,
                    in filters, counts and kits. Rules chain, and implied tags
                    are never written to photos.
                </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
                <form className="flex flex-col gap-2" onSubmit={handleAddRule}>
                    {sourceTag ? (
                        <div className="flex flex-wrap items-center gap-1.5 text-sm">
                            If a photo has
                            <RemovableTagBadge
                                tag={sourceTag}
                                removeLabel={`Clear ${sourceTag}`}
                                onRemove={() => {
                                    setSourceTag("");
                                    setDraftTags([]);
                                }}
                            />
                            it also has
                            {draftTags.map((tag) => (
                                <RemovableTagBadge
                                    key={tag}
                                    tag={tag}
                                    removeLabel={`Remove ${tag}`}
                                    onRemove={() => {
                                        setDraftTags((current) =>
                                            current.filter((entry) => entry !== tag));
                                    }}
                                />
                            ))}
                        </div>
                    ) : (
                        <TagPickerSelect
                            choices={userTags}
                            emptyLabel="Create tags first"
                            placeholder="If a photo has…"
                            ariaLabel="Rule tag"
                            onPick={setSourceTag}
                        />
                    )}
                    {sourceTag ? (
                        <TagPickerSelect
                            choices={userTags.filter(
                                (tag) =>
                                    tag !== sourceTag &&
                                    !draftTags.includes(tag) &&
                                    !rules.get(sourceTag)?.includes(tag),
                            )}
                            emptyLabel="No other tags to add"
                            placeholder="…it also has"
                            ariaLabel="Implied tag"
                            onPick={(tag) => {
                                setDraftTags((current) => [...current, tag]);
                            }}
                        />
                    ) : null}
                    <Button
                        type="submit"
                        variant="outline"
                        size="sm"
                        className="self-start"
                        disabled={!sourceTag || draftTags.length === 0}
                    >
                        Add rule
                    </Button>
                </form>
                {ruleEntries.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No rules yet.</p>
                ) : (
                    <ul className="flex flex-col gap-2">
                        {ruleEntries.map(([tag, implied]) => (
                            <li
                                key={tag}
                                className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/60 p-3 text-sm"
                            >
                                <Badge>{tag}</Badge>
                                <span aria-label="implies">⇒</span>
                                {implied.map((impliedTag) => (
                                    <RemovableTagBadge
                                        key={impliedTag}
                                        tag={impliedTag}
                                        removeLabel={`Stop ${tag} implying ${impliedTag}`}
                                        onRemove={() => {
                                            setImpliedTags(
                                                tag,
                                                implied.filter(
                                                    (entry) => entry !== impliedTag,
                                                ),
                                            );
                                        }}
                                    />
                                ))}
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    className="ml-auto"
                                    onClick={() => {
                                        setImpliedTags(tag, []);
                                    }}
                                >
                                    Delete
                                </Button>
                            </li>
                        ))}
                    </ul>
                )}
            </CardContent>
        </Card>
    );
}
