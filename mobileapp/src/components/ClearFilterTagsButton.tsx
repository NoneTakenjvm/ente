import { useState, type JSX } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { countTagFilterClauses, type TagFilterSelection } from "@/lib/tag-filter";

interface ClearFilterTagsButtonProps {
    filter: TagFilterSelection;
    onClear: () => void;
    disabled?: boolean;
}

/**
 * Takes the tags, kits and types out of a filter once confirmed; its scopes
 * (favourites, media type, …) stay. Hidden while the filter has none of them.
 */
export function ClearFilterTagsButton({
    filter,
    onClear,
    disabled = false,
}: ClearFilterTagsButtonProps): JSX.Element | null {
    const [confirmOpen, setConfirmOpen] = useState<boolean>(false);

    if (countTagFilterClauses(filter.root) === 0) {
        return null;
    }

    return (
        <>
            <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={disabled}
                onClick={() => setConfirmOpen(true)}
            >
                Clear tags
            </Button>
            <ConfirmDialog
                open={confirmOpen}
                title="Clear the tags from this filter?"
                description="Other filters, like favourites or media type, stay on. Your photos keep their tags."
                confirmLabel="Clear tags"
                onCancel={() => setConfirmOpen(false)}
                onConfirm={() => {
                    setConfirmOpen(false);
                    onClear();
                }}
            />
        </>
    );
}
