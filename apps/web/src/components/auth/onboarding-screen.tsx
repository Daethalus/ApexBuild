import {
  ArrowRightIcon,
  CheckIcon,
  CpuIcon,
  GitBranchIcon,
  KeyRoundIcon,
  type LucideIcon,
  MonitorIcon,
  SparklesIcon,
} from "lucide-react";
import { useRouter } from "@/lib/navigation";
import { type ReactNode, useCallback, useState } from "react";

import { DirectorRuntimesForm } from "@/components/director/director-runtimes-form";
import { GitAccessSettings } from "@/components/git-access/git-access-settings";
import { ModelSecretsSettings } from "@/components/model-secrets/model-secrets-settings";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { RuntimeSetup } from "@/components/workers/runtime-setup";
import { request } from "@/lib/api-client";
import { useAppMode } from "@/lib/app-mode";
import type { AuthUser } from "@/lib/auth/types";
import type { WorkerRuntime } from "@apex/protocol/worker-settings";

/** A setup step's state while the embedded settings load and change. */
function StepState({ configured }: { configured: boolean | null }) {
  if (configured === null) return null;
  return configured ? (
    <Badge className="shrink-0" variant="secondary">
      <CheckIcon /> Configured
    </Badge>
  ) : (
    <Badge className="shrink-0" variant="outline">
      Not set up yet
    </Badge>
  );
}

function Step({
  id,
  icon: Icon,
  title,
  description,
  configured = null,
  children,
}: {
  id: string;
  icon: LucideIcon;
  title: string;
  description: string;
  /** Null while it isn't known, or when the step has no such state. */
  configured?: boolean | null;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={`${id}-heading`} className="space-y-4 rounded-xl border bg-card p-5 sm:p-6" id={id}>
      <div className="flex items-start gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold text-lg tracking-tight" id={`${id}-heading`}>
            {title}
          </h2>
          <p className="mt-1 text-muted-foreground text-sm">{description}</p>
        </div>
        <StepState configured={configured} />
      </div>
      {children}
    </section>
  );
}

const GIT_STEP = "onboarding-git";

/**
 * The welcome screen for a new account: configure a model secret, choose the
 * runtime and model your director starts with, and give git access, then
 * continue to the dashboard. In the desktop app it first asks where agents run.
 * Signing in leads here until it is done. Workspaces are created from the
 * dashboard instead, so an account with none still has somewhere to land.
 */
export function OnboardingScreen({ user }: { user: AuthUser }) {
  const router = useRouter();
  const local = useAppMode() === "local";
  const [runtime, setRuntime] = useState<WorkerRuntime | null>(null);
  const [modelConfigured, setModelConfigured] = useState<boolean | null>(null);
  const [directorConfigured, setDirectorConfigured] = useState<boolean | null>(null);
  const [gitConfigured, setGitConfigured] = useState<boolean | null>(null);
  const [leaving, setLeaving] = useState(false);

  const continueToDashboard = async () => {
    setLeaving(true);
    // If this fails, the next sign-in only shows the setup once more.
    await request("/api/account/setup", { method: "POST" }).catch(() => {});
    router.replace("/");
    router.refresh();
  };

  const signOut = async () => {
    await request("/api/auth/logout", { method: "POST" }).catch(() => {});
    router.replace("/login");
    router.refresh();
  };

  // The git step is the last: without this, someone back from GitHub sees the top of the page.
  const backFromGitHub = useCallback(() => document.getElementById(GIT_STEP)?.scrollIntoView(), []);

  return (
    <div className="w-full max-w-3xl space-y-8">
      <div className="space-y-2 text-center">
        <span className="mx-auto flex size-11 items-center justify-center rounded-xl bg-primary text-primary-foreground">
          <SparklesIcon className="size-5" />
        </span>
        <h1 className="font-semibold text-2xl tracking-tight">Welcome to ApexBuild</h1>
        <p className="mx-auto max-w-xl text-muted-foreground text-sm">
          {local
            ? "Set up ApexBuild before you start. Choose where agents run on this computer, "
            : "Set up your account before you start. "}
          {local ? "configure" : "Configure"} a model secret so your agents run with your own provider
          credentials, pick the runtime and model your director starts with, and give git access so they
          can clone and push your repositories. You can change all of these later in Settings.
        </p>
      </div>

      {local && (
        <Step
          description="In containers, agents can use every tool and are kept apart from your files. Directly on this computer nothing else has to be installed, but they are limited."
          icon={MonitorIcon}
          id="onboarding-runtime"
          title="Where agents run"
        >
          <RuntimeSetup onRuntimeChange={setRuntime} />
        </Step>
      )}

      <Step
        configured={modelConfigured}
        description={
          local
            ? `Add a key for at least one model provider. ${
                runtime === "container"
                  ? "Agents in containers need one: they can't use the Claude Code or Codex sign-in of this computer."
                  : "Without one, agents use the Claude Code or Codex sign-in of this computer, if there is one."
              }`
            : "Add a key for at least one model provider. Your runs use it in every workspace, in place of the worker's own credentials."
        }
        icon={KeyRoundIcon}
        id="onboarding-model"
        title="Configure a model secret"
      >
        <ModelSecretsSettings embedded onConfiguredChange={setModelConfigured} />
      </Step>

      <Step
        configured={directorConfigured}
        description="Choose the runtime and model your director starts with. It's the account-level agent you talk to from the dashboard, in every workspace."
        icon={CpuIcon}
        id="onboarding-director"
        title="Runtimes and model"
      >
        <DirectorRuntimesForm onConfiguredChange={setDirectorConfigured} />
      </Step>

      <Step
        configured={gitConfigured}
        description="Connect GitHub through this server's GitHub App, or add an access token for your git host. Your agents clone and push with it in every workspace."
        icon={GitBranchIcon}
        id={GIT_STEP}
        title="Give git access"
      >
        <GitAccessSettings
          embedded
          onConfiguredChange={setGitConfigured}
          onReturn={backFromGitHub}
          returnTo="/onboarding"
        />
      </Step>

      <div className="flex flex-col items-center gap-3">
        <Button
          className="h-10 w-full sm:w-auto"
          disabled={leaving}
          onClick={() => void continueToDashboard()}
          type="button"
        >
          Continue to dashboard
          {leaving ? <Spinner /> : <ArrowRightIcon />}
        </Button>
        <p className="text-muted-foreground text-xs">
          You can finish any step later in Settings.
        </p>
      </div>

      {!local && (
        <p className="text-center text-muted-foreground text-xs">
          Signed in as {user.email} ·{" "}
          <button
            className="underline underline-offset-4 hover:text-foreground"
            onClick={() => void signOut()}
            type="button"
          >
            Sign out
          </button>
        </p>
      )}
    </div>
  );
}
