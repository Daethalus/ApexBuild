// The pages outside the app's own chrome: sign-in, sign-up, invite links, the
// welcome setup and an MCP client's sign-in.
import { CircleXIcon, LaptopIcon } from "lucide-react";
import { type LoaderFunctionArgs, redirectDocument } from "react-router";

import { AuthScreen } from "@/components/auth/auth-screen";
import { AuthorizeAppScreen } from "@/components/auth/authorize-app-screen";
import { CurrentUserProvider } from "@/components/auth/current-user-provider";
import { OnboardingScreen } from "@/components/auth/onboarding-screen";
import { RegistrationInviteScreen } from "@/components/auth/registration-invite-screen";
import { PairScreen } from "@/components/devices/pair-screen";
import { buttonVariants } from "@/components/ui/button";
import {
  type AuthUser,
  type RegistrationInvitePreview,
  safeNextPath,
} from "@/lib/auth/types";
import Link from "@/lib/link";
import { useTitle } from "@/lib/page-title";
import { isPageHref, redirect, useParams, useSearchParams } from "@/lib/navigation";
import {
  type AuthOptions,
  type AuthorizationRequest,
  authOptions,
  authorizationRequest,
  currentUser,
  invitePreview,
  requireUser,
} from "@/router/data";
import { useRouteData } from "@/router/route-data";

const REGISTRATION_CLOSED_MESSAGE =
  "Registration is closed on this server. Ask a server admin for an invite link.";

const nextOf = (request: Request) => safeNextPath(new URL(request.url).searchParams.get("next"));

/** For login and register: someone already signed in skips the form. */
async function signInOptions(next: string | null): Promise<AuthOptions> {
  const [user, options] = await Promise.all([currentUser(), authOptions(next)]);
  if (!user) return options;
  if (next && !isPageHref(next)) throw redirectDocument(next);
  redirect(next ?? "/");
}

export const loginLoader = ({ request }: LoaderFunctionArgs) => signInOptions(nextOf(request));

export function LoginPage() {
  useTitle("Sign in");
  const { canRegister, mode, pairing, providers } = useRouteData<AuthOptions>();
  const params = useSearchParams();
  if (pairing) return <PairScreen next={safeNextPath(params.get("next"))} />;
  if (mode === "local") return <ReopenAppScreen />;
  return (
    <AuthScreen
      canRegister={canRegister}
      initialError={params.get("error")}
      key="login"
      mode="login"
      next={safeNextPath(params.get("next"))}
      providers={providers}
    />
  );
}

/** At the computer itself, the desktop app signs its one account in when it opens the window: there is no form to show. */
function ReopenAppScreen() {
  return (
    <div className="w-full max-w-sm space-y-4 text-center">
      <span className="mx-auto flex size-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
        <LaptopIcon className="size-5" />
      </span>
      <div className="space-y-1">
        <h1 className="font-semibold text-2xl tracking-tight">Reopen ApexBuild</h1>
        <p className="text-muted-foreground text-sm">
          This window is signed out. Quit the app and open it again: it signs you in by itself.
        </p>
      </div>
    </div>
  );
}

export async function registerLoader({ request }: LoaderFunctionArgs) {
  const next = nextOf(request);
  const options = await signInOptions(next);
  if (options.mode === "local") redirect("/login");
  if (!options.canRegister) {
    const login = new URLSearchParams({ error: REGISTRATION_CLOSED_MESSAGE });
    if (next) login.set("next", next);
    redirect(`/login?${login}`);
  }
  return options;
}

export function RegisterPage() {
  useTitle("Create your account");
  const { providers } = useRouteData<AuthOptions>();
  const next = safeNextPath(useSearchParams().get("next"));
  return <AuthScreen key="register" mode="register" next={next} providers={providers} />;
}

export async function inviteLoader({ params }: LoaderFunctionArgs) {
  const [user, preview] = await Promise.all([currentUser(), invitePreview(params.token!)]);
  // The link is only a way in, also once it is used up: anyone already signed
  // in, like the account that just signed up through it, belongs in the app.
  if (user) redirect("/");
  return { preview };
}

export function InvitePage() {
  useTitle("Invite link");
  const { preview } = useRouteData<{ preview: RegistrationInvitePreview | null }>();
  const { token } = useParams<{ token: string }>();
  if (preview) return <RegistrationInviteScreen preview={preview} token={token} />;
  return (
    <div className="w-full max-w-sm space-y-4 text-center">
      <span className="mx-auto flex size-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
        <CircleXIcon className="size-5" />
      </span>
      <div className="space-y-1">
        <h1 className="font-semibold text-2xl tracking-tight">Invite link unavailable</h1>
        <p className="text-muted-foreground text-sm">
          This link is invalid, was revoked, has expired, or has already been used. Ask a
          server admin for a new one.
        </p>
      </div>
      <Link className={buttonVariants({ variant: "outline" })} href="/login">
        Go to sign in
      </Link>
    </div>
  );
}

export const onboardingLoader = () => requireUser();

export function OnboardingPage() {
  useTitle("Welcome");
  const user = useRouteData<AuthUser>();
  return (
    <CurrentUserProvider initialUser={user}>
      <OnboardingScreen user={user} />
    </CurrentUserProvider>
  );
}

type AuthorizeData = { error: string } | { asked: AuthorizationRequest; user: AuthUser };

export async function authorizeLoader({ request }: LoaderFunctionArgs): Promise<AuthorizeData> {
  const [asked, user] = await Promise.all([
    authorizationRequest(new URL(request.url).search),
    currentUser(),
  ]);
  if ("error" in asked) return asked;
  if (!user) {
    const next = safeNextPath(`/oauth/authorize?${new URLSearchParams(asked.params)}`);
    redirect(next ? `/login?next=${encodeURIComponent(next)}` : "/login");
  }
  return { asked, user };
}

/**
 * `/oauth/authorize`: an MCP client sent the user here to sign in (docs/mcp.md
 * §7.3). Signed-out visitors sign in first and come back; then the page asks,
 * every time, whether the client may act as them.
 */
export function AuthorizeAppPage() {
  useTitle("Connect an app");
  const data = useRouteData<AuthorizeData>();
  if ("error" in data) {
    return (
      <div className="w-full max-w-sm space-y-4 text-center">
        <span className="mx-auto flex size-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
          <CircleXIcon className="size-5" />
        </span>
        <div className="space-y-1">
          <h1 className="font-semibold text-2xl tracking-tight">This app can&apos;t be connected</h1>
          <p className="break-words text-muted-foreground text-sm">{data.error}</p>
        </div>
      </div>
    );
  }
  const { asked, user } = data;
  return (
    <AuthorizeAppScreen
      account={{ name: user.name, email: user.email, serverAdmin: user.serverAdmin }}
      appName={asked.appName}
      params={asked.params}
      target={asked.target}
    />
  );
}
