import { CheckIcon, LayersIcon, PlusIcon, SparklesIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import {
  ModelSelector,
  ModelSelectorContent,
  ModelSelectorEmpty,
  ModelSelectorGroup,
  ModelSelectorInput,
  ModelSelectorItem,
  ModelSelectorList,
  ModelSelectorName,
  ModelSelectorSeparator,
  ModelSelectorTrigger,
} from "@/components/ai-elements/model-selector";
import { PromptInputButton } from "@/components/ai-elements/prompt-input";
import { Dialog } from "@/components/ui/dialog";
import { useAppMode } from "@/lib/app-mode";
import { workspaceGroups } from "@/lib/workspaces/groups";
import { DIRECTOR } from "@/lib/workspaces/workspace-choice";

import { CreateWorkspaceDialog } from "./create-workspace-dialog";
import { WorkspaceTile } from "./workspace-tile";
import { useWorkspaces } from "./workspaces-provider";

/** As wide as a workspace's tile, so the names line up. */
const RowIcon = ({ children }: { children: ReactNode }) => (
  <span className="flex size-5 shrink-0 items-center justify-center">{children}</span>
);

/** The option of a list's filter that is everything (`all`). */
export const ALL = "";

/**
 * Picks one of the user's workspaces, for a form or a list that isn't in one:
 * the parts of the composer's agent select. With `useWorkspaceChoice`, the
 * last choice is the next one's start.
 */
export function WorkspaceSelect({
  value,
  onChange,
  name,
  director = false,
  all,
  create = true,
  disabled = false,
  className,
}: {
  /** A workspace's slug, `DIRECTOR`, `ALL`, or `null` when nothing is chosen. */
  value: string | null;
  onChange: (value: string) => void;
  /** The chosen workspace's name, where it may not be one of the user's list. */
  name?: string;
  /** Offer the director. */
  director?: boolean;
  /** Offer `ALL`, under this name. */
  all?: string;
  /** Offer to create a workspace; the new one is then chosen. */
  create?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const mode = useAppMode();
  const { workspaces, error, refresh } = useWorkspaces();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);

  const pick = (next: string) => {
    onChange(next);
    setOpen(false);
  };
  const chosen = workspaces?.find((workspace) => workspace.slug === value)?.name ?? name;

  const row = (option: string, icon: ReactNode, label: string, description?: string) => (
    <ModelSelectorItem
      key={option}
      keywords={description ? [description] : undefined}
      onSelect={() => pick(option)}
      value={`${label} ${option}`}
    >
      <RowIcon>{icon}</RowIcon>
      <div className="min-w-0 flex-1">
        <ModelSelectorName className="block">{label}</ModelSelectorName>
        {description && <p className="truncate text-muted-foreground text-xs">{description}</p>}
      </div>
      {option === value && <CheckIcon aria-label="Selected" className="size-4 shrink-0" />}
    </ModelSelectorItem>
  );

  return (
    <>
      <ModelSelector
        onOpenChange={(next) => {
          setOpen(next);
          // One created or joined elsewhere meanwhile shows up.
          if (next) void refresh();
        }}
        open={open}
      >
        <ModelSelectorTrigger
          disabled={disabled}
          render={<PromptInputButton className={className} size="sm" tooltip="Workspace" />}
        >
          {value === DIRECTOR ? (
            <SparklesIcon className="size-4" />
          ) : value === ALL ? (
            <LayersIcon className="size-4" />
          ) : (
            chosen && <WorkspaceTile name={chosen} />
          )}
          <ModelSelectorName>
            {value === DIRECTOR
              ? "Director"
              : value === ALL
                ? all
                : (chosen ??
                  (workspaces || error ? "Select a workspace" : "Loading workspaces…"))}
          </ModelSelectorName>
        </ModelSelectorTrigger>
        <ModelSelectorContent className="sm:max-w-lg" title="Select a workspace">
          <ModelSelectorInput placeholder="Search workspaces..." />
          <ModelSelectorList>
            <ModelSelectorEmpty>No workspaces found.</ModelSelectorEmpty>
            {(all || director) && (
              <ModelSelectorGroup>
                {all && row(ALL, <LayersIcon className="size-4 text-muted-foreground" />, all)}
                {director &&
                  row(
                    DIRECTOR,
                    <SparklesIcon className="size-4" />,
                    "Director",
                    "Works across every workspace you can open"
                  )}
              </ModelSelectorGroup>
            )}
            {workspaceGroups(workspaces ?? [], mode).map(
              (group) =>
                group.workspaces.length > 0 && (
                  <ModelSelectorGroup heading={group.name} key={group.id}>
                    {group.workspaces.map((workspace) =>
                      row(
                        workspace.slug,
                        <WorkspaceTile name={workspace.name} />,
                        workspace.name,
                        workspace.description
                      )
                    )}
                  </ModelSelectorGroup>
                )
            )}
            {error && (
              <p className="px-3 py-2 text-destructive text-sm" role="alert">
                {error}
              </p>
            )}
            {create && (
              <>
                <ModelSelectorSeparator />
                <ModelSelectorGroup>
                  <ModelSelectorItem
                    onSelect={() => {
                      setOpen(false);
                      setCreating(true);
                    }}
                    value="create workspace"
                  >
                    <RowIcon>
                      <PlusIcon className="size-4 text-muted-foreground" />
                    </RowIcon>
                    <ModelSelectorName>Create workspace</ModelSelectorName>
                  </ModelSelectorItem>
                </ModelSelectorGroup>
              </>
            )}
          </ModelSelectorList>
        </ModelSelectorContent>
      </ModelSelector>
      {/* React passes the dialog's submit on to the form this select is in. */}
      <div className="contents" onSubmit={(event) => event.stopPropagation()}>
        <Dialog onOpenChange={setCreating} open={creating}>
          {creating && (
            <CreateWorkspaceDialog
              onClose={() => setCreating(false)}
              onCreated={(workspace) => {
                setCreating(false);
                onChange(workspace.slug);
              }}
            />
          )}
        </Dialog>
      </div>
    </>
  );
}
