import {
    memo,
    useCallback,
    useMemo,
    useState,
    type FormEvent,
    type JSX,
} from "react";
import { toast } from "sonner";
import { useJob } from "@/hooks/use-job";
import { jobPercent } from "@/lib/job-utils";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from "@/components/ui/card";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import {
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Switch } from "@/components/ui/switch";
import {
    DEFAULT_TAG_TYPE,
    isTagIncludedInEffectsPresence,
    isTagIncludedInKitNearness,
    normalizeTagTypeName,
    tagsGroupedByType,
    typeForTag,
} from "@/lib/tag-types";
import { useVisibleFileIdsByTag } from "@/hooks/use-visible-tag-index";
import {
    suggestTagKits,
    type TagKitSuggestion,
} from "@/lib/tag-presets";
import { normalizeTagName } from "@/lib/tag-writes";
import { isReservedTag } from "@/lib/tag-filter";
import {
    runKitNearnessTune,
    type KitNearnessTuneProgress,
} from "@/lib/kit-nearness-embedding-tune";
import { useEmbeddingIndexStore } from "@/stores/embedding-index-store";
import { useLibraryStore } from "@/stores/library-store";
import { useTagSpeedStore } from "@/stores/tag-speed-store";
import { useTagStore } from "@/stores/tag-store";
import { ChevronDown, ChevronRight, Tags, Plus } from "lucide-react";
import { RemovableTagBadge, TagPickerSelect } from "./TagPickerControls";
import { TagRulesCard } from "./TagRulesCard";
import { errorMessage, plural } from "@/lib/format";

export function ManageTagsPanel(): JSX.Element {
    const tags = useTagStore((s) => s.tags);
    const fileIdsByTag = useTagStore((s) => s.fileIdsByTag);
    // Delete still counts archived files: it rewrites them too.
    const visibleFileIdsByTag = useVisibleFileIdsByTag();
    const tagTypes = useTagStore((s) => s.typeConfig.types);
    const tagTypeByName = useTagStore((s) => s.typeConfig.tagTypeByName);
    const includeInKitNearnessByName = useTagStore(
        (s) => s.typeConfig.includeInKitNearnessByName,
    );
    const includeInEffectsPresenceByName = useTagStore(
        (s) => s.typeConfig.includeInEffectsPresenceByName,
    );
    const setTagType = useTagStore((s) => s.setTagType);
    const setIncludeInKitNearness = useTagStore(
        (s) => s.setIncludeInKitNearness,
    );
    const setIncludeInEffectsPresence = useTagStore(
        (s) => s.setIncludeInEffectsPresence,
    );
    const ensureTagType = useTagStore((s) => s.ensureTagType);
    const registerTag = useTagStore((s) => s.registerTag);
    const renameTag = useLibraryStore((s) => s.renameTag);
    const deleteTag = useLibraryStore((s) => s.deleteTag);
    const mergeTags = useLibraryStore((s) => s.mergeTags);

    const presets = useTagSpeedStore((s) => s.presets);
    const addPreset = useTagSpeedStore((s) => s.addPreset);
    const updatePreset = useTagSpeedStore((s) => s.updatePreset);
    const deletePreset = useTagSpeedStore((s) => s.deletePreset);

    const hydrateEmbeddings = useEmbeddingIndexStore((s) => s.ensureHydrated);

    const [renameTarget, setRenameTarget] = useState<string | undefined>();
    const [mergeSources, setMergeSources] = useState<string[]>([]);
    const [mergeTarget, setMergeTarget] = useState<string>("");
    const [tunePresetId, setTunePresetId] = useState<string | undefined>();
    const tuneJob = useJob<KitNearnessTuneProgress>();
    const tuningPresetId =
        tuneJob.status === "running" ? tunePresetId : undefined;
    const [deleteTarget, setDeleteTarget] = useState<string | undefined>();
    const [progress, setProgress] = useState<string | undefined>();
    const [error, setError] = useState<string | undefined>();
    const [newTypeName, setNewTypeName] = useState<string>("");
    const [newTagName, setNewTagName] = useState<string>("");
    const [newTagType, setNewTagType] = useState<string>("");
    const [presetName, setPresetName] = useState<string>("");
    const [presetTags, setPresetTags] = useState<string[]>([]);
    const [renamingPresetId, setRenamingPresetId] = useState<string | undefined>(
        undefined,
    );
    const [renameDraft, setRenameDraft] = useState<string>("");
    const [suggestionsOpen, setSuggestionsOpen] = useState<boolean>(false);
    const [collapsedTypes, setCollapsedTypes] = useState<ReadonlySet<string>>(
        () => new Set(),
    );
    const [kitSuggestions, setKitSuggestions] = useState<TagKitSuggestion[]>(
        [],
    );

    const userTags = useMemo(
        (): string[] => tags.filter((tag) => !isReservedTag(tag)),
        [tags],
    );

    const tagGroups = useMemo(
        () =>
            tagsGroupedByType(
                userTags,
                tagTypes,
                tagTypeByName,
                visibleFileIdsByTag,
            ),
        [userTags, tagTypes, tagTypeByName, visibleFileIdsByTag],
    );

    /** Run {@link task}, surface failures as the panel error, and return whether every item succeeded. */
    const runWithProgress = useCallback(
        async (label: string, task: () => Promise<{ failed: number; errors: string[] }>): Promise<boolean> => {
            setError(undefined);
            setProgress(`${label}…`);
            try {
                const result = await task();
                if (result.failed > 0) {
                    setError(
                        `${result.failed} failed. ${result.errors.slice(0, 3).join("; ")}`,
                    );
                    return false;
                }
                return true;
            } catch (taskError) {
                setError(
                    errorMessage(taskError, "Operation failed"),
                );
                return false;
            } finally {
                setProgress(undefined);
            }
        },
        [],
    );

    // Handlers below are stable so memoized tag rows skip re-rendering.
    const handleRenameStart = useCallback((tag: string): void => {
        setRenameTarget(tag);
        setError(undefined);
    }, []);

    const handleRenameCancel = useCallback((): void => {
        setRenameTarget(undefined);
    }, []);

    const handleRenameSubmit = useCallback((tag: string, value: string): void => {
        const newName = normalizeTagName(value);
        if (!newName || newName === tag) {
            setRenameTarget(undefined);
            return;
        }
        void runWithProgress(`Renaming "${tag}"`, () => renameTag(tag, newName, (completed, total) => {
            setProgress(`Renaming… ${completed} / ${total}`);
        })).then((succeeded) => {
            if (succeeded) {
                setRenameTarget(undefined);
            }
        });
    }, [renameTag, runWithProgress]);

    const handleConfirmDelete = (): void => {
        if (!deleteTarget) {
            return;
        }
        const tag = deleteTarget;
        setDeleteTarget(undefined);
        void runWithProgress(`Removing "${tag}"`, () => deleteTag(tag, (completed, total) => {
            setProgress(`Removing… ${completed} / ${total}`);
        }));
    };

    const handleAddType = (event: FormEvent): void => {
        event.preventDefault();
        const type = normalizeTagTypeName(newTypeName);
        if (!type) {
            return;
        }
        ensureTagType(type);
        setNewTypeName("");
    };

    const handleCreateTag = (event: FormEvent): void => {
        event.preventDefault();
        setError(undefined);
        const type =
            normalizeTagTypeName(newTagType) ?? DEFAULT_TAG_TYPE;
        const created = registerTag(newTagName, type);
        if (!created) {
            const name = normalizeTagName(newTagName);
            if (!name) {
                setError("Enter a tag name.");
            } else if (isReservedTag(name)) {
                setError("That tag name is reserved.");
            } else {
                setError("That tag already exists.");
            }
            return;
        }
        setNewTagName("");
        setNewTagType("");
    };

    const handleMergeSubmit = (event: FormEvent): void => {
        event.preventDefault();
        const target = normalizeTagName(mergeTarget);
        if (!target || mergeSources.length < 2) {
            setError("Pick at least two tags and enter a target name.");
            return;
        }
        void runWithProgress(`Merging into "${target}"`, () => mergeTags(mergeSources, target, (completed, total) => {
            setProgress(`Merging… ${completed} / ${total}`);
        })).then((succeeded) => {
            if (succeeded) {
                setMergeSources([]);
                setMergeTarget("");
            }
        });
    };

    const handleCreatePreset = (event: FormEvent): void => {
        event.preventDefault();
        setError(undefined);
        const created = addPreset(presetName, presetTags);
        if (!created) {
            setError("Preset needs a name and at least one tag.");
            return;
        }
        setPresetName("");
        setPresetTags([]);
    };

    const beginRenamePreset = (id: string, currentName: string): void => {
        setRenamingPresetId(id);
        setRenameDraft(currentName);
    };

    const commitRenamePreset = (): void => {
        if (!renamingPresetId) {
            return;
        }
        const next = renameDraft.trim();
        if (next) {
            updatePreset(renamingPresetId, { name: next });
        }
        setRenamingPresetId(undefined);
        setRenameDraft("");
    };

    const cancelRenamePreset = (): void => {
        setRenamingPresetId(undefined);
        setRenameDraft("");
    };

    const handleCancelTune = (): void => {
        tuneJob.reset();
        toast.message("Tune cancelled");
    };

    const handleClearTune = (presetId: string): void => {
        updatePreset(presetId, { nearnessTune: null });
        toast.message("Cleared kit nearness tune — using global defaults");
    };

    const handleTunePreset = (presetId: string): void => {
        const preset = presets.find((entry) => entry.id === presetId);
        if (!preset || tuneJob.status === "running") {
            return;
        }
        setTunePresetId(presetId);
        tuneJob.start(
            async (signal, onProgress) => {
                onProgress({
                    phase: "setup",
                    label: "Starting…",
                    current: 0,
                    total: 1,
                });
                await hydrateEmbeddings();
                const embeddings = useEmbeddingIndexStore.getState().entries;
                if (embeddings.size < 20) {
                    toast.message(
                        "Run Manage → Settings → Scan CLIP embeddings before tuning",
                    );
                    return;
                }
                if (signal.aborted) {
                    return;
                }
                const result = await runKitNearnessTune({
                    libraryFiles: useLibraryStore.getState().allFiles,
                    kitTags: preset.tags,
                    kitId: preset.id,
                    embeddings,
                    rivalKits: presets.map((entry) => ({
                        id: entry.id,
                        tags: entry.tags,
                        genome: entry.nearnessTune?.genome,
                    })),
                    signal,
                    onProgress,
                });
                if (signal.aborted) {
                    return;
                }
                if (result) {
                    updatePreset(presetId, { nearnessTune: result });
                    toast.success(
                        `Tuned “${preset.name}” — fitness ${(result.fitness * 100).toFixed(1)}% (default ${(result.baselineFitness * 100).toFixed(1)}%)`,
                    );
                } else {
                    updatePreset(presetId, { nearnessTune: null });
                    toast.message(
                        `No clear gain for “${preset.name}” — keeping global defaults`,
                    );
                }
            },
            {
                onError: (error) => {
                    toast.error(errorMessage(error, "Tune failed"));
                },
            },
        );
    };

    const handleOpenSuggestions = (): void => {
        setError(undefined);
        setKitSuggestions(
            suggestTagKits(useLibraryStore.getState().allFiles, {
                existingPresets: presets,
                includeInKitNearnessByName,
            }),
        );
        setSuggestionsOpen(true);
    };

    const handleAddSuggestion = (suggestion: TagKitSuggestion): void => {
        const created = addPreset(suggestion.name, suggestion.tags);
        if (!created) {
            setError("Could not add that kit.");
            return;
        }
        setKitSuggestions((current) =>
            current.filter(
                (entry) =>
                    entry.tags.join("\0") !== suggestion.tags.join("\0"),
            ));
    };

    const presetTagChoices = useMemo((): string[] => {
        const chosen = new Set(presetTags);
        return userTags.filter((tag) => !chosen.has(tag));
    }, [userTags, presetTags]);

    /** Tags each preset can still add, built once per store change instead of per preset render. */
    const addableTagsByPresetId = useMemo(
        (): Map<string, string[]> =>
            new Map(
                presets.map((preset) => {
                    const owned = new Set(preset.tags);
                    return [
                        preset.id,
                        userTags.filter((tag) => !owned.has(tag)),
                    ] as const;
                }),
            ),
        [presets, userTags],
    );

    return (
        <div className="flex flex-col gap-4 px-4 py-4">
            {progress ? (
                <Alert>
                    <AlertDescription>{progress}</AlertDescription>
                </Alert>
            ) : null}
            {error ? (
                <Alert variant="destructive">
                    <AlertDescription>{error}</AlertDescription>
                </Alert>
            ) : null}

            <Card>
                <CardHeader>
                    <CardTitle>Your tags</CardTitle>
                    <CardDescription>
                        Create tags, assign types, rename, or remove tags
                        across your library.
                    </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                    <form
                        className="flex items-center gap-2"
                        onSubmit={handleCreateTag}
                    >
                        <Button
                            type="submit"
                            variant="outline"
                            size="icon-sm"
                            disabled={!newTagName.trim()}
                            aria-label="Create tag"
                        >
                            <Plus />
                        </Button>
                        <Input
                            placeholder="New tag name"
                            value={newTagName}
                            className="min-w-0 flex-1"
                            onChange={(event) => {
                                setNewTagName(event.target.value);
                            }}
                        />
                        <Input
                            placeholder="Type (optional)"
                            value={newTagType}
                            className="w-28 shrink-0"
                            onChange={(event) => {
                                setNewTagType(event.target.value);
                            }}
                        />
                    </form>
                    <form
                        className="flex items-center gap-2"
                        onSubmit={handleAddType}
                    >
                        <Input
                            placeholder="New type name"
                            value={newTypeName}
                            className="min-w-0 flex-1"
                            onChange={(event) => {
                                setNewTypeName(event.target.value);
                            }}
                        />
                        <Button
                            type="submit"
                            variant="outline"
                            size="sm"
                            disabled={!newTypeName.trim()}
                        >
                            Add type
                        </Button>
                    </form>
                    {userTags.length === 0 ? (
                        <Empty className="border-0 p-4">
                            <EmptyHeader>
                                <EmptyMedia variant="icon">
                                    <Tags />
                                </EmptyMedia>
                                <EmptyTitle>No tags yet</EmptyTitle>
                                <EmptyDescription>
                                    Create a tag above or add tags from a photo
                                    in the gallery.
                                </EmptyDescription>
                            </EmptyHeader>
                        </Empty>
                    ) : (
                        tagGroups.map((group) => (
                            <div
                                key={group.type}
                                className="flex flex-col gap-2"
                            >
                                <button
                                    type="button"
                                    className="flex items-center gap-1 self-start text-sm font-medium text-muted-foreground capitalize"
                                    aria-expanded={!collapsedTypes.has(group.type)}
                                    onClick={() => {
                                        setCollapsedTypes((current) => {
                                            const next = new Set(current);
                                            if (!next.delete(group.type)) {
                                                next.add(group.type);
                                            }
                                            return next;
                                        });
                                    }}
                                >
                                    {collapsedTypes.has(group.type) ?
                                        <ChevronRight className="size-4" /> :
                                        <ChevronDown className="size-4" />}
                                    {group.type}
                                    <span className="font-normal">
                                        {group.tags.length}
                                    </span>
                                </button>
                                {!collapsedTypes.has(group.type) && group.tags.map((tag) => (
                                    <ManageTagRow
                                        key={tag}
                                        tag={tag}
                                        fileCount={visibleFileIdsByTag.get(tag)?.size ?? 0}
                                        typeName={typeForTag(tag, tagTypeByName)}
                                        tagTypes={tagTypes}
                                        includedInKitNearness={isTagIncludedInKitNearness(
                                            tag,
                                            includeInKitNearnessByName,
                                        )}
                                        includedInEffectsPresence={isTagIncludedInEffectsPresence(
                                            tag,
                                            includeInEffectsPresenceByName,
                                        )}
                                        isRenaming={renameTarget === tag}
                                        onRenameStart={handleRenameStart}
                                        onRenameSubmit={handleRenameSubmit}
                                        onRenameCancel={handleRenameCancel}
                                        onDelete={setDeleteTarget}
                                        onTypeChange={setTagType}
                                        onKitNearnessChange={setIncludeInKitNearness}
                                        onEffectsPresenceChange={setIncludeInEffectsPresence}
                                    />
                                ))}
                            </div>
                        ))
                    )}
                </CardContent>
            </Card>

            <TagRulesCard userTags={userTags} />

            <Card>
                <CardHeader>
                    <CardTitle>Tag presets</CardTitle>
                    <CardDescription>
                        Named kits for stamp / nearness. Tune nearness runs a
                        short holdout grid on that kit’s CLIP embeddings and
                        keeps kit-specific params only when they beat the
                        global default.
                    </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                    <form
                        className="flex flex-col gap-2"
                        onSubmit={handleCreatePreset}
                    >
                        <Input
                            placeholder="Preset name (e.g. Vietnam trip)"
                            value={presetName}
                            onChange={(event) => {
                                setPresetName(event.target.value);
                            }}
                        />
                        {presetTags.length > 0 ? (
                            <div className="flex flex-wrap gap-1.5">
                                {presetTags.map((tag) => (
                                    <RemovableTagBadge
                                        key={tag}
                                        tag={tag}
                                        removeLabel={`Remove ${tag}`}
                                        onRemove={() => {
                                            setPresetTags((current) =>
                                                current.filter(
                                                    (entry) => entry !== tag,
                                                ));
                                        }}
                                    />
                                ))}
                            </div>
                        ) : null}
                        <TagPickerSelect
                            choices={presetTagChoices}
                            emptyLabel={
                                userTags.length === 0 ?
                                    "Create tags first" :
                                    "All tags already added"
                            }
                            ariaLabel="Add tag to preset"
                            onPick={(tag) => {
                                setPresetTags((current) =>
                                    current.includes(tag) ?
                                        current :
                                        [...current, tag]);
                            }}
                        />
                        <div className="flex flex-wrap gap-2">
                            <Button
                                type="submit"
                                variant="outline"
                                size="sm"
                                disabled={!presetName.trim() || presetTags.length === 0}
                            >
                                Add preset
                            </Button>
                            <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                onClick={handleOpenSuggestions}
                            >
                                View suggestions
                            </Button>
                        </div>
                    </form>
                    {presets.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                            No presets yet.
                        </p>
                    ) : (
                        <ul className="flex flex-col gap-2">
                            {presets.map((preset) => {
                                const addable =
                                    addableTagsByPresetId.get(preset.id) ?? [];
                                return (
                                    <li
                                        key={preset.id}
                                        className="flex flex-col gap-2 rounded-lg border border-border/60 p-3"
                                    >
                                        <div className="flex items-start justify-between gap-2">
                                            {renamingPresetId === preset.id ? (
                                                <Input
                                                    className="min-w-0 flex-1"
                                                    value={renameDraft}
                                                    autoFocus
                                                    aria-label={`Rename ${preset.name}`}
                                                    onChange={(event) => {
                                                        setRenameDraft(
                                                            event.target.value,
                                                        );
                                                    }}
                                                    onBlur={() => {
                                                        commitRenamePreset();
                                                    }}
                                                    onKeyDown={(event) => {
                                                        if (
                                                            event.key ===
                                                            "Enter"
                                                        ) {
                                                            event.preventDefault();
                                                            commitRenamePreset();
                                                        } else if (
                                                            event.key ===
                                                            "Escape"
                                                        ) {
                                                            event.preventDefault();
                                                            cancelRenamePreset();
                                                        }
                                                    }}
                                                />
                                            ) : (
                                                <button
                                                    type="button"
                                                    className="min-w-0 flex-1 truncate text-left font-medium hover:underline"
                                                    title="Rename kit"
                                                    onClick={() => {
                                                        beginRenamePreset(
                                                            preset.id,
                                                            preset.name,
                                                        );
                                                    }}
                                                >
                                                    {preset.name}
                                                </button>
                                            )}
                                            <Button
                                                type="button"
                                                variant="destructive"
                                                size="sm"
                                                onClick={() => {
                                                    deletePreset(preset.id);
                                                }}
                                            >
                                                Delete
                                            </Button>
                                        </div>
                                        <div className="flex flex-wrap gap-1.5">
                                            {preset.tags.map((tag) => (
                                                <RemovableTagBadge
                                                    key={tag}
                                                    tag={tag}
                                                    removeLabel={`Remove ${tag} from ${preset.name}`}
                                                    onRemove={() => {
                                                        const next =
                                                            preset.tags.filter(
                                                                (entry) =>
                                                                    entry !== tag,
                                                            );
                                                        if (next.length === 0) {
                                                            deletePreset(
                                                                preset.id,
                                                            );
                                                            return;
                                                        }
                                                        updatePreset(
                                                            preset.id,
                                                            { tags: next },
                                                        );
                                                    }}
                                                />
                                            ))}
                                        </div>
                                        <TagPickerSelect
                                            choices={addable}
                                            emptyLabel="No more tags to add"
                                            ariaLabel={`Add tag to ${preset.name}`}
                                            onPick={(tag) => {
                                                updatePreset(preset.id, {
                                                    tags: [
                                                        ...preset.tags,
                                                        tag,
                                                    ],
                                                });
                                            }}
                                        />
                                        {tuningPresetId === preset.id &&
                                        tuneJob.progress ? (
                                                <div className="flex flex-col gap-1.5">
                                                    <p className="text-xs text-muted-foreground">
                                                        {tuneJob.progress.label}
                                                    </p>
                                                    <Progress
                                                        value={jobPercent(
                                                            tuneJob.progress.current,
                                                            tuneJob.progress.total,
                                                        )}
                                                        className="h-1"
                                                    />
                                                    <Button
                                                        type="button"
                                                        variant="outline"
                                                        size="sm"
                                                        onClick={handleCancelTune}
                                                    >
                                                        Cancel tune
                                                    </Button>
                                                </div>
                                            ) : (
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <Button
                                                        type="button"
                                                        variant="outline"
                                                        size="sm"
                                                        disabled={
                                                            tuningPresetId !==
                                                        undefined
                                                        }
                                                        onClick={() => {
                                                            handleTunePreset(
                                                                preset.id,
                                                            );
                                                        }}
                                                    >
                                                        Tune nearness
                                                    </Button>
                                                    {preset.nearnessTune ? (
                                                        <>
                                                            <span className="text-xs text-muted-foreground">
                                                                Tuned · fitness{" "}
                                                                {(
                                                                    preset
                                                                        .nearnessTune
                                                                        .fitness *
                                                                100
                                                                ).toFixed(0)}
                                                                % (+
                                                                {(
                                                                    (preset
                                                                        .nearnessTune
                                                                        .fitness -
                                                                    preset
                                                                        .nearnessTune
                                                                        .baselineFitness) *
                                                                100
                                                                ).toFixed(1)}{" "}
                                                                pp)
                                                            </span>
                                                            <Button
                                                                type="button"
                                                                variant="ghost"
                                                                size="sm"
                                                                disabled={
                                                                    tuningPresetId !==
                                                                undefined
                                                                }
                                                                onClick={() => {
                                                                    handleClearTune(
                                                                        preset.id,
                                                                    );
                                                                }}
                                                            >
                                                                Clear tune
                                                            </Button>
                                                        </>
                                                    ) : (
                                                        <span className="text-xs text-muted-foreground">
                                                            Using global defaults
                                                        </span>
                                                    )}
                                                </div>
                                            )}
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </CardContent>
            </Card>

            <Card>
                <CardHeader>
                    <CardTitle>Merge tags</CardTitle>
                    <CardDescription>
                        Select two or more tags, then combine them under one
                        name.
                    </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                    <ScrollArea className="w-full whitespace-nowrap">
                        <ToggleGroup
                            multiple
                            value={mergeSources}
                            onValueChange={(next) => {
                                setMergeSources(
                                    Array.isArray(next) ? next : [],
                                );
                            }}
                            spacing={2}
                            className="w-max"
                        >
                            {userTags.map((tag) => (
                                <ToggleGroupItem
                                    key={tag}
                                    value={tag}
                                    size="sm"
                                >
                                    {tag}
                                </ToggleGroupItem>
                            ))}
                        </ToggleGroup>
                        <ScrollBar orientation="horizontal" />
                    </ScrollArea>
                    <Separator />
                    <form
                        className="flex flex-col gap-3"
                        onSubmit={handleMergeSubmit}
                    >
                        <FieldGroup>
                            <Field>
                                <FieldLabel htmlFor="merge-target">
                                    Merged tag name
                                </FieldLabel>
                                <Input
                                    id="merge-target"
                                    placeholder="Merged tag name"
                                    value={mergeTarget}
                                    onChange={(event) =>
                                        setMergeTarget(event.target.value)
                                    }
                                />
                            </Field>
                            <Button type="submit">Merge</Button>
                        </FieldGroup>
                    </form>
                </CardContent>
            </Card>

            <Dialog open={suggestionsOpen} onOpenChange={setSuggestionsOpen}>
                <DialogContent className="flex max-h-[85dvh] flex-col gap-3 sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>Suggested kits</DialogTitle>
                        <DialogDescription>
                            Exact tag sets shared by at least two photos (same
                            tags, nothing extra). Already-saved kits are hidden.
                        </DialogDescription>
                    </DialogHeader>
                    {kitSuggestions.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                            No suggestions yet. Tag more photos with overlapping
                            mixes, or your common kits are already saved.
                        </p>
                    ) : (
                        <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain pr-1">
                            {kitSuggestions.map((suggestion) => (
                                <li
                                    key={suggestion.tags.join("\0")}
                                    className="flex items-start justify-between gap-2 rounded-lg border border-border/60 p-3"
                                >
                                    <div className="min-w-0 flex-1">
                                        <p className="font-medium">
                                            {suggestion.name}
                                        </p>
                                        <p className="text-xs text-muted-foreground">
                                            On {plural(suggestion.count, "photo")}
                                        </p>
                                    </div>
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        onClick={() => {
                                            handleAddSuggestion(suggestion);
                                        }}
                                    >
                                        Add
                                    </Button>
                                </li>
                            ))}
                        </ul>
                    )}
                </DialogContent>
            </Dialog>

            <ConfirmDialog
                open={deleteTarget !== undefined}
                title="Remove tag?"
                description={
                    deleteTarget ?
                        `Remove "${deleteTarget}" from ${plural(fileIdsByTag.get(deleteTarget)?.size ?? 0, "photo")}?` :
                        ""
                }
                confirmLabel="Remove tag"
                destructive
                onCancel={() => setDeleteTarget(undefined)}
                onConfirm={handleConfirmDelete}
            />
        </div>
    );
}

interface ManageTagRowProps {
    tag: string;
    fileCount: number;
    typeName: string;
    tagTypes: string[];
    includedInKitNearness: boolean;
    includedInEffectsPresence: boolean;
    isRenaming: boolean;
    onRenameStart: (tag: string) => void;
    onRenameSubmit: (tag: string, name: string) => void;
    onRenameCancel: () => void;
    onDelete: (tag: string) => void;
    onTypeChange: (tag: string, typeName: string) => void;
    onKitNearnessChange: (tag: string, include: boolean) => void;
    onEffectsPresenceChange: (tag: string, include: boolean) => void;
}

/**
 * One tag in the "Your tags" list. Holds its own rename draft so typing only
 * re-renders this row, and is memoized so panel edits elsewhere skip it.
 */
const ManageTagRow = memo(function ManageTagRow({
    tag,
    fileCount,
    typeName,
    tagTypes,
    includedInKitNearness,
    includedInEffectsPresence,
    isRenaming,
    onRenameStart,
    onRenameSubmit,
    onRenameCancel,
    onDelete,
    onTypeChange,
    onKitNearnessChange,
    onEffectsPresenceChange,
}: ManageTagRowProps): JSX.Element {
    const [renameValue, setRenameValue] = useState<string>(tag);

    return (
        <div className="flex flex-col gap-2 rounded-lg border border-border/60 p-3 sm:flex-row sm:items-center sm:justify-between">
            {isRenaming ? (
                <form
                    className="flex flex-1 flex-col gap-2 sm:flex-row"
                    onSubmit={(event) => {
                        event.preventDefault();
                        onRenameSubmit(tag, renameValue);
                    }}
                >
                    <Input
                        value={renameValue}
                        onChange={(event) =>
                            setRenameValue(event.target.value)
                        }
                        autoFocus
                    />
                    <div className="flex gap-2">
                        <Button type="submit" size="sm">
                            Save
                        </Button>
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => onRenameCancel()}
                        >
                            Cancel
                        </Button>
                    </div>
                </form>
            ) : (
                <>
                    <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center">
                        <div className="flex min-w-0 items-center gap-2">
                            <span className="truncate font-medium">
                                {tag}
                            </span>
                            <Badge variant="secondary">{fileCount}</Badge>
                        </div>
                        <select
                            className="h-8 min-w-0 rounded-md border border-input bg-background px-2 text-sm"
                            value={typeName}
                            onChange={(event) => {
                                onTypeChange(tag, event.target.value);
                            }}
                        >
                            {tagTypes.map((type) => (
                                <option key={type} value={type}>
                                    {type}
                                </option>
                            ))}
                        </select>
                        <label className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                            <Switch
                                checked={includedInKitNearness}
                                onCheckedChange={(checked) => {
                                    onKitNearnessChange(tag, checked);
                                }}
                                aria-label={`Include ${tag} in kit nearness`}
                            />
                            Kit nearness
                        </label>
                        <label className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                            <Switch
                                checked={includedInEffectsPresence}
                                onCheckedChange={(checked) => {
                                    onEffectsPresenceChange(tag, checked);
                                }}
                                aria-label={`Include ${tag} in effects presence`}
                            />
                            Effects presence
                        </label>
                    </div>
                    <div className="flex gap-2">
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => {
                                setRenameValue(tag);
                                onRenameStart(tag);
                            }}
                        >
                            Rename
                        </Button>
                        <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            onClick={() => onDelete(tag)}
                        >
                            Delete
                        </Button>
                    </div>
                </>
            )}
        </div>
    );
});
