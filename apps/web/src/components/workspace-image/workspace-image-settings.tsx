// Workspace → Image (docs/runtimes.md §4): what the workspace's
// agents start from, and how far each worker is with it. Members see it,
// admins change it.
import { FileCode2Icon, PackageIcon, RefreshCwIcon, ServerIcon, SparklesIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";

import { SaveBar, type SaveStatus, submitOnSave } from "@/components/settings/save-bar";
import { SettingsGroup, SettingsRow } from "@/components/settings/settings-page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { request } from "@/lib/api-client";
import { useAppMode } from "@/lib/app-mode";
import Link from "@/lib/link";
import { usePoll } from "@/lib/use-poll";
import { cn } from "@/lib/utils";
import { formatAgo } from "@/lib/workers/state";
import { useLocalRuntime } from "@/lib/workers/use-workers";
import { workspaceImageApi } from "@/lib/workspaces/image";
import { workspaceApi, workspaceHref } from "@/lib/workspaces/links";
import { isWorkspaceAdmin } from "@/lib/workspaces/types";
import { formatBytes } from "@apex/protocol/files";
import type { Repository } from "@apex/protocol/git";
import { IMAGE_REFERENCE } from "@apex/protocol/worker-settings";
import type { ImageSource, RebuildSchedule, WorkerImage, WorkspaceImage } from "@apex/protocol/workspace-image";

import { WorkspacePage } from "../workspaces/workspace-page";
import { useWorkspaces } from "../workspaces/workspaces-provider";
import { ImageLogDialog } from "./image-log-dialog";
import { ImageStateBadge, isGoing } from "./image-state";
import { RebuildScheduleFields, RebuildScheduleRow, sameSchedule, scheduleProblem } from "./rebuild-schedule";

/** Often while a worker makes the image, else now and then: a new commit starts it again. */
const pause = (image: WorkspaceImage | null) =>
  image?.workers.some(({ state }) => isGoing(state)) ? 3_000 : 10_000;

export function WorkspaceImageSettings() {
  const { workspace, role } = useWorkspaces();
  return (
    <WorkspacePage slug="image">
      {workspace && (
        <ImageSettings
          admin={role !== null && isWorkspaceAdmin(role)}
          key={workspace.id}
          workspace={workspace.slug}
        />
      )}
    </WorkspacePage>
  );
}

function ImageSettings({ workspace, admin }: { workspace: string; admin: boolean }) {
  const load = useCallback(() => workspaceImageApi.get(workspace), [workspace]);
  const { data: image, at, error, reload, put } = usePoll(load, pause);
  const runtime = useLocalRuntime();
  /** After a save or Rebuild: show the answer, and start asking often. */
  const changed = (next: WorkspaceImage) => {
    put(() => next);
    reload();
  };

  return (
    <>
      {error && (
        <div className="mb-6 flex items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {image ? "Couldn't refresh" : "Couldn't load the image"}: {error}
          </p>
          <Button onClick={reload} size="sm" variant="outline">
            Try again
          </Button>
        </div>
      )}
      {runtime === "local" && (
        <p className="mb-6 rounded-lg border bg-muted/40 p-3 text-sm">
          Agents run directly on this computer now, without an image. To use one, choose containers in{" "}
          <Link className="underline underline-offset-2" href="/settings/workers">
            This computer
          </Link>
          .
        </p>
      )}
      {image ? (
        <div className="space-y-10">
          {admin ? (
            <ImageForm image={image} onSaved={changed} workspace={workspace} />
          ) : (
            <ImageView image={image} />
          )}
          <Workers admin={admin} image={image} now={at} onRebuilt={changed} workspace={workspace} />
        </div>
      ) : (
        !error && (
          <p className="flex items-center gap-2 text-muted-foreground text-sm">
            <Spinner />
            Loading the image…
          </p>
        )
      )}
    </>
  );
}

const KINDS = {
  default: {
    icon: SparklesIcon,
    label: "Default",
    summary: "The one set for the worker. Unless an admin changed it, it has git, Node, Python and the usual tools.",
  },
  registry: {
    icon: PackageIcon,
    label: "From a registry",
    summary: "A finished image, from Docker Hub or any other registry.",
  },
  dockerfile: {
    icon: FileCode2Icon,
    label: "Dockerfile",
    summary: "Built from a Dockerfile in one of this workspace's repositories.",
  },
} as const;
type Kind = keyof typeof KINDS;

/** What every image needs, whoever made it. */
const REQUIREMENTS =
  "The image must be Linux with glibc, such as Debian or Ubuntu, and have git. Alpine doesn't work.";

type Draft = {
  kind: Kind;
  image: string;
  repository: string;
  dockerfile: string;
  context: string;
  branch: string;
};

const draftOf = (source: ImageSource): Draft => ({
  kind: source.kind,
  image: source.kind === "registry" ? source.image : "",
  ...(source.kind === "dockerfile"
    ? {
        repository: source.repository,
        dockerfile: source.dockerfile,
        context: source.context,
        branch: source.branch ?? "",
      }
    : { repository: "", dockerfile: "Dockerfile", context: ".", branch: "" }),
});

const sourceOf = (draft: Draft): ImageSource => {
  if (draft.kind === "default") return { kind: "default" };
  if (draft.kind === "registry") return { kind: "registry", image: draft.image.trim() };
  return {
    kind: "dockerfile",
    repository: draft.repository,
    dockerfile: draft.dockerfile.trim() || "Dockerfile",
    context: draft.context.trim() || ".",
    branch: draft.branch.trim() || null,
  };
};

function problemOf(source: ImageSource): string | null {
  if (source.kind === "registry" && !IMAGE_REFERENCE.test(source.image)) {
    return "Enter an image's name, like node:24 or ghcr.io/acme/agents:3.";
  }
  if (source.kind === "dockerfile" && !source.repository) return "Choose the repository with the Dockerfile.";
  return null;
}

/** Whether two sources are the same, whatever the order of their fields. */
const same = (a: ImageSource, b: ImageSource) => {
  const flat = (source: ImageSource) => JSON.stringify(Object.entries(source).sort(([x], [y]) => (x < y ? -1 : 1)));
  return flat(a) === flat(b);
};

function ImageForm({
  workspace,
  image,
  onSaved,
}: {
  workspace: string;
  image: WorkspaceImage;
  onSaved: (image: WorkspaceImage) => void;
}) {
  const { source } = image;
  // Only the edits are kept here: a refresh never changes what someone types.
  const [edits, setEdits] = useState<Partial<Draft>>({});
  /** Undefined: not edited. */
  const [scheduleEdit, setScheduleEdit] = useState<RebuildSchedule | null>();
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [repositories, setRepositories] = useState<Repository[] | null>(null);
  const [repositoriesError, setRepositoriesError] = useState<string | null>(null);

  const stored = draftOf(source);
  const draft = { ...stored, ...edits };
  // The only repository there is needs no choice.
  if (!draft.repository && repositories?.length === 1) draft.repository = repositories[0].name;
  const next = sourceOf(draft);
  const sourceDirty = !same(next, source);
  const schedule = scheduleEdit === undefined ? image.schedule : scheduleEdit;
  // The default image has none.
  const scheduleDirty = draft.kind !== "default" && !sameSchedule(schedule, image.schedule);
  const dirty = sourceDirty || scheduleDirty;
  const saving = status === "saving";

  useEffect(() => {
    let cancelled = false;
    request<{ repositories: Repository[] }>(workspaceApi(workspace, "/repositories")).then(
      (answer) => {
        if (cancelled) return;
        setRepositories(answer.repositories);
        setRepositoriesError(null);
      },
      (err) => {
        if (!cancelled) setRepositoriesError(err instanceof Error ? err.message : "Couldn't load the repositories.");
      }
    );
    return () => {
      cancelled = true;
    };
  }, [workspace]);

  const idle = useCallback(() => setStatus("idle"), []);
  const edited = () => {
    setError(null);
    if (status === "saved") setStatus("idle");
  };
  const edit = (change: Partial<Draft>) => {
    setEdits((current) => ({ ...current, ...change }));
    edited();
  };
  const discard = () => {
    setEdits({});
    setScheduleEdit(undefined);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !dirty) return;
    const problem = problemOf(next) ?? (scheduleDirty ? scheduleProblem(schedule) : null);
    if (problem) return setError(problem);
    setStatus("saving");
    setError(null);
    try {
      // Apart: saving the image starts a new version of it, and a schedule alone doesn't.
      if (sourceDirty) {
        onSaved(await workspaceImageApi.save(workspace, next));
        setEdits({});
      }
      if (scheduleDirty) onSaved(await workspaceImageApi.schedule(workspace, schedule));
      discard();
      setStatus("saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save the image.");
      setStatus("idle");
    }
  };

  const text = (name: "image" | "dockerfile" | "context" | "branch", label: string, description: string, placeholder: string) => (
    <SettingsRow description={description} htmlFor={`image-${name}`} label={label}>
      <Input
        aria-describedby={`image-${name}-description`}
        autoCapitalize="off"
        autoComplete="off"
        className="font-mono"
        disabled={saving}
        id={`image-${name}`}
        onChange={(event) => edit({ [name]: event.target.value })}
        placeholder={placeholder}
        spellCheck={false}
        value={draft[name]}
      />
    </SettingsRow>
  );

  return (
    <form className="space-y-6" noValidate onKeyDown={submitOnSave} onSubmit={submit}>
      <SettingsGroup title="What agents start from">
        <fieldset className="py-4" disabled={saving}>
          <legend className="sr-only">What agents start from</legend>
          <div className="grid gap-2 @2xl:grid-cols-3">
            {(Object.keys(KINDS) as Kind[]).map((kind) => {
              const { icon: Icon, label, summary } = KINDS[kind];
              const selected = draft.kind === kind;
              return (
                <label
                  className={cn(
                    "flex cursor-pointer gap-3 rounded-lg border p-3 transition-colors has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/50",
                    selected ? "border-primary bg-primary/5" : "hover:bg-muted/50"
                  )}
                  key={kind}
                >
                  <input
                    checked={selected}
                    className="sr-only"
                    name="image-kind"
                    onChange={() => edit({ kind })}
                    type="radio"
                    value={kind}
                  />
                  <Icon className={cn("mt-0.5 size-4 shrink-0", selected ? "text-primary" : "text-muted-foreground")} />
                  <span>
                    <span className="block font-medium text-sm">{label}</span>
                    <span className="block text-muted-foreground text-xs">{summary}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>

        {draft.kind === "registry" &&
          text(
            "image",
            "Image",
            "Its name, with the version after the colon. Private ones work when Docker on the worker's machine is signed in to their registry.",
            "node:24"
          )}

        {draft.kind === "dockerfile" &&
          (repositoriesError ? (
            <p className="py-5 text-destructive text-sm" role="alert">
              Couldn&apos;t load the repositories: {repositoriesError}
            </p>
          ) : repositories === null ? (
            <p className="flex items-center gap-2 py-5 text-muted-foreground text-sm">
              <Spinner />
              Loading repositories…
            </p>
          ) : repositories.length === 0 && !stored.repository ? (
            <p className="py-5 text-sm">
              This workspace has no repositories yet.{" "}
              <Link className="underline underline-offset-2" href={workspaceHref(workspace, "/repositories")}>
                Add the one with your Dockerfile
              </Link>{" "}
              first.
            </p>
          ) : (
            <>
              <RepositoryRow
                disabled={saving}
                onChange={(repository) => edit({ repository })}
                repositories={repositories}
                value={draft.repository}
              />
              {text("dockerfile", "Dockerfile", "Where it is in the repository.", "Dockerfile")}
              {text(
                "context",
                "Folder",
                "The folder the build may copy files from. A dot is the whole repository.",
                "."
              )}
              {text(
                "branch",
                "Branch",
                "Leave it empty for the default branch. A new commit on it is picked up by itself.",
                repositories.find(({ name }) => name === draft.repository)?.defaultBranch ?? "Default branch"
              )}
            </>
          ))}
      </SettingsGroup>

      {draft.kind !== "default" && (
        <>
          <div className="space-y-2 text-muted-foreground text-sm">
            <p>{REQUIREMENTS}</p>
            {draft.kind === "dockerfile" && (
              <p>
                It can also have your project cloned and built, so new sessions build only what changed since.{" "}
                <Link
                  className="text-foreground underline underline-offset-2"
                  href={workspaceHref(workspace, "/knowledge/apex-images")}
                >
                  How to write such a Dockerfile
                </Link>
              </p>
            )}
          </div>
          <RebuildScheduleFields
            disabled={saving}
            onChange={(changed) => {
              setScheduleEdit(changed);
              edited();
            }}
            pulls={draft.kind === "registry"}
            schedule={schedule}
            stored={image}
          />
        </>
      )}

      <SaveBar
        dirty={dirty}
        error={error}
        onDiscard={() => {
          discard();
          setError(null);
        }}
        onIdle={idle}
        status={status}
      />
    </form>
  );
}

function RepositoryRow({
  repositories,
  value,
  disabled,
  onChange,
}: {
  repositories: Repository[];
  value: string;
  disabled: boolean;
  onChange: (repository: string) => void;
}) {
  const items = repositories.map(({ name }) => ({ value: name, label: name }));
  // One that was removed since stays visible, or the form would show another choice than the saved one.
  if (value && !items.some((item) => item.value === value)) items.push({ value, label: `${value} (removed)` });
  return (
    <SettingsRow
      description="It is read with the git access of whoever saves this."
      htmlFor="image-repository"
      label="Repository"
    >
      <Select
        items={items}
        onValueChange={(next) => {
          if (typeof next === "string") onChange(next);
        }}
        value={value || null}
      >
        <SelectTrigger
          aria-describedby="image-repository-description"
          className="w-full"
          disabled={disabled}
          id="image-repository"
        >
          <SelectValue placeholder="Choose a repository" />
        </SelectTrigger>
        <SelectContent>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingsRow>
  );
}

/** The same for members, who can't change it. */
function ImageView({ image }: { image: WorkspaceImage }) {
  const { source, schedule, nextRebuildAt } = image;
  const { label, summary } = KINDS[source.kind];
  const value = (text: string) => <p className="break-all font-mono text-sm">{text}</p>;
  return (
    <div className="space-y-6">
      <SettingsGroup title="What agents start from">
        <SettingsRow label="Image">
          <p className="font-medium text-sm">{label}</p>
          <p className="text-muted-foreground text-sm">{summary}</p>
        </SettingsRow>
        {source.kind === "registry" && <SettingsRow label="Name">{value(source.image)}</SettingsRow>}
        {source.kind === "dockerfile" && (
          <>
            <SettingsRow label="Repository">{value(source.repository)}</SettingsRow>
            <SettingsRow label="Dockerfile">{value(source.dockerfile)}</SettingsRow>
            <SettingsRow label="Folder">
              {source.context === "." ? <p className="text-sm">The whole repository</p> : value(source.context)}
            </SettingsRow>
            <SettingsRow label="Branch">
              {source.branch ? value(source.branch) : <p className="text-sm">The default branch</p>}
            </SettingsRow>
          </>
        )}
        {source.kind !== "default" && schedule && <RebuildScheduleRow next={nextRebuildAt} schedule={schedule} />}
      </SettingsGroup>
      <p className="text-muted-foreground text-sm">Only workspace admins can change it.</p>
    </div>
  );
}

function Workers({
  workspace,
  image,
  admin,
  now,
  onRebuilt,
}: {
  workspace: string;
  image: WorkspaceImage;
  admin: boolean;
  /** When `image` was read. */
  now: number;
  onRebuilt: (image: WorkspaceImage) => void;
}) {
  const local = useAppMode() === "local";
  const [rebuilding, setRebuilding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [logOf, setLogOf] = useState<string | null>(null);
  const { source, workers } = image;
  const pulls = source.kind === "registry";
  const shown = workers.find(({ workerId }) => workerId === logOf);
  const nameOf = (id: string) => (id !== "local" ? id : local ? "This computer" : "Built-in worker");

  if (source.kind === "default") return null;

  const rebuild = async () => {
    setRebuilding(true);
    setError(null);
    try {
      onRebuilt(await workspaceImageApi.rebuild(workspace));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't start it again.");
    } finally {
      setRebuilding(false);
    }
  };

  return (
    <SettingsGroup title={local ? "On this computer" : "On the workers"}>
      <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-start">
        <p className="min-w-0 flex-1 text-muted-foreground text-sm">
          {local ? `It is ${pulls ? "pulled" : "built"} here.` : `Each worker ${pulls ? "pulls" : "builds"} it itself.`}{" "}
          Until the new image is ready, runs use the previous one, or wait if there is none.
          {pulls
            ? admin && " Rebuild pulls it again, for a new version with the same name."
            : " A new commit on the branch is picked up by itself within a few minutes."}
        </p>
        {admin && (
          <Button disabled={rebuilding} onClick={() => void rebuild()} size="sm" type="button" variant="outline">
            {rebuilding ? <Spinner /> : <RefreshCwIcon />}
            Rebuild
          </Button>
        )}
      </div>
      {error && (
        <p className="py-3 text-destructive text-sm" role="alert">
          {error}
        </p>
      )}
      {workers.length === 0 ? (
        <p className="py-5 text-muted-foreground text-sm">
          {local
            ? "Not started yet. It starts as soon as this computer can run containers."
            : "No worker for this workspace is online and runs agents in containers. It starts as soon as one does."}
        </p>
      ) : (
        <ul aria-label="The image on each worker" className="divide-y">
          {workers.map((worker) => (
            <WorkerRow
              image={worker}
              key={worker.workerId}
              name={nameOf(worker.workerId)}
              now={now}
              onLog={() => setLogOf(worker.workerId)}
              pulls={pulls}
            />
          ))}
        </ul>
      )}
      {shown && (
        <ImageLogDialog
          image={shown}
          imageId={image.id}
          onClose={() => setLogOf(null)}
          pulls={pulls}
          workerName={nameOf(shown.workerId)}
          workspace={workspace}
        />
      )}
    </SettingsGroup>
  );
}

function WorkerRow({
  image,
  name,
  pulls,
  now,
  onLog,
}: {
  image: WorkerImage;
  name: string;
  pulls: boolean;
  now: number;
  onLog: () => void;
}) {
  const { state, commit, sizeBytes, updatedAt, error } = image;
  const details: ReactNode[] = [
    commit && (
      <span key="commit" title={commit}>
        commit <span className="font-mono">{commit.slice(0, 7)}</span>
      </span>
    ),
    sizeBytes !== null && <span key="size">{formatBytes(sizeBytes)}</span>,
    <span key="when" title={new Date(updatedAt).toLocaleString()}>
      {formatAgo(Date.parse(updatedAt), now)}
    </span>,
  ].filter(Boolean);
  return (
    <li className="flex min-w-0 items-start gap-3 py-4">
      <ServerIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 truncate font-medium text-sm">{name}</span>
          <span aria-live="polite">
            <ImageStateBadge pulls={pulls} state={state} />
          </span>
        </div>
        <p className="flex flex-wrap gap-x-3 text-muted-foreground text-xs tabular-nums">{details}</p>
        {error && (
          <p className="break-words text-destructive text-xs">
            {state === "ready" && "The newest version couldn't be made, so runs go on with this one. "}
            {error}
          </p>
        )}
      </div>
      <Button aria-label={`Show the log of ${name}`} onClick={onLog} size="sm" type="button" variant="ghost">
        Log
      </Button>
    </li>
  );
}
