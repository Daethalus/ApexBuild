import {
  ArrowRightIcon,
  CheckIcon,
  CpuIcon,
  GitBranchIcon,
  KeyRoundIcon,
  SparklesIcon,
} from "lucide-react";
import { useRouter } from "@/lib/navigation";
import { useState } from "react";

import { DirectorRuntimesForm } from "@/components/director/director-runtimes-form";
import { GitAccessSettings } from "@/components/git-access/git-access-settings";
import { ModelSecretsSettings } from "@/components/model-secrets/model-secrets-settings";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { request } from "@/lib/api-client";
import { useAppMode } from "@/lib/app-mode";
import type { AuthUser } from "@/lib/auth/types";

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

/**
 * The welcome screen for a new account: configure a model secret, choose the
 * runtime and model your director starts with, and give git access, then
 * continue to the dashboard. Workspaces are created from the dashboard
 * instead, so an account with none still has somewhere to land.
 */
export function OnboardingScreen({ user }: { user: AuthUser }) {
  const router = useRouter();
  const mode = useAppMode();
  const [modelConfigured, setModelConfigured] = useState<boolean | null>(null);
  const [directorConfigured, setDirectorConfigured] = useState<boolean | null>(null);
  const [gitConfigured, setGitConfigured] = useState<boolean | null>(null);

  const continueToDashboard = () => {
    router.replace("/");
    router.refresh();
  };

  const signOut = async () => {
    await request("/api/auth/logout", { method: "POST" }).catch(() => {});
    router.replace("/login");
    router.refresh();
  };

  return (
    <div className="w-full max-w-3xl space-y-8">
      <div className="space-y-2 text-center">
        <span className="mx-auto flex size-11 items-center justify-center rounded-xl bg-primary text-primary-foreground">
          <SparklesIcon className="size-5" />
        </span>
        <h1 className="font-semibold text-2xl tracking-tight">Welcome to ApexBuild</h1>
        <p className="mx-auto max-w-xl text-muted-foreground text-sm">
          Set up your account before you start. Configure a model secret so your agents run with
          your own provider credentials, pick the runtime and model your director starts with,
          and give git access so they can clone and push your repositories. You can change all
          of these later in Settings.
        </p>
      </div>

      <section
        aria-labelledby="onboarding-model-heading"
        className="space-y-4 rounded-xl border bg-card p-5 sm:p-6"
      >
        <div className="flex items-start gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <KeyRoundIcon className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="font-semibold text-lg tracking-tight" id="onboarding-model-heading">
              Configure a model secret
            </h2>
            <p className="mt-1 text-muted-foreground text-sm">
              Add a key for at least one model provider. Your runs use it in every workspace, in
              place of the worker&apos;s own credentials.
            </p>
          </div>
          <StepState configured={modelConfigured} />
        </div>
        <ModelSecretsSettings embedded onConfiguredChange={setModelConfigured} />
      </section>

      <section
        aria-labelledby="onboarding-director-heading"
        className="space-y-4 rounded-xl border bg-card p-5 sm:p-6"
      >
        <div className="flex items-start gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <CpuIcon className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="font-semibold text-lg tracking-tight" id="onboarding-director-heading">
              Runtimes and model
            </h2>
            <p className="mt-1 text-muted-foreground text-sm">
              Choose the runtime and model your director starts with. It&apos;s the account-level
              agent you talk to from the dashboard, in every workspace.
            </p>
          </div>
          <StepState configured={directorConfigured} />
        </div>
        <DirectorRuntimesForm onConfiguredChange={setDirectorConfigured} />
      </section>

      <section
        aria-labelledby="onboarding-git-heading"
        className="space-y-4 rounded-xl border bg-card p-5 sm:p-6"
      >
        <div className="flex items-start gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <GitBranchIcon className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="font-semibold text-lg tracking-tight" id="onboarding-git-heading">
              Give git access
            </h2>
            <p className="mt-1 text-muted-foreground text-sm">
              Connect GitHub through this server&apos;s GitHub App, or add an access token for your
              git host. Your agents clone and push with it in every workspace.
            </p>
          </div>
          <StepState configured={gitConfigured} />
        </div>
        <GitAccessSettings
          embedded
          onConfiguredChange={setGitConfigured}
          returnTo="/onboarding"
        />
      </section>

      <div className="flex flex-col items-center gap-3">
        <Button className="h-10 w-full sm:w-auto" onClick={continueToDashboard} type="button">
          Continue to dashboard
          <ArrowRightIcon />
        </Button>
        <p className="text-muted-foreground text-xs">
          You can finish any step later in Settings.
        </p>
      </div>

      {mode !== "local" && (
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
