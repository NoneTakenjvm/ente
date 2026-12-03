import type { JSX } from "react";
import { Badge } from "@/components/ui/badge";

/** Tag chip with a remove button. */
export function RemovableTagBadge({
    tag,
    removeLabel,
    onRemove,
}: {
    tag: string;
    removeLabel: string;
    onRemove: () => void;
}): JSX.Element {
    return (
        <Badge variant="secondary" className="gap-1">
            {tag}
            <button
                type="button"
                className="text-muted-foreground hover:text-foreground"
                aria-label={removeLabel}
                onClick={onRemove}
            >
                ×
            </button>
        </Badge>
    );
}

/** Dropdown that picks one of `choices`; resets after each pick. */
export function TagPickerSelect({
    choices,
    emptyLabel,
    placeholder = "Add a tag…",
    ariaLabel,
    onPick,
}: {
    choices: string[];
    emptyLabel: string;
    /** First option's label while there are choices. */
    placeholder?: string;
    ariaLabel: string;
    onPick: (tag: string) => void;
}): JSX.Element {
    return (
        <select
            className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
            value=""
            disabled={choices.length === 0}
            aria-label={ariaLabel}
            onChange={(event) => {
                if (event.target.value) {
                    onPick(event.target.value);
                }
            }}
        >
            <option value="">
                {choices.length === 0 ? emptyLabel : placeholder}
            </option>
            {choices.map((tag) => (
                <option key={tag} value={tag}>
                    {tag}
                </option>
            ))}
        </select>
    );
}
