import Link from "@/lib/link";
import { useRouter } from "@/lib/navigation";
import { type FormEvent, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { request } from "@/lib/api-client";
import {
  homePath,
  inviteTokenFromPath,
  type LoginResponse,
  type OAuthProvider,
  type RegisterResponse,
} from "@/lib/auth/types";

import { OAuthButtons } from "./oauth-buttons";

type Mode = "login" | "register";

export function AuthScreen({
  mode,
  providers,
  initialError = null,
  next = null,
  canRegister = true,
}: {
  mode: Mode;
  providers: OAuthProvider[];
  initialError?: string | null;
  /** Where to go after signing in, e.g. back to an invite link. */
  next?: string | null;
  /** False hides the login page's link to sign-up (registration is closed). */
  canRegister?: boolean;
}) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(initialError);
  const [pending, setPending] = useState(false);
  const isRegister = mode === "register";
  const switchHref = `${isRegister ? "/login" : "/register"}${
    next ? `?next=${encodeURIComponent(next)}` : ""
  }`;

  /**
   * Go to where sign-in was asked from. An API route there needs a full page
   * load: the router only knows pages.
   */
  const go = (target: string) => {
    if (target.startsWith("/api/")) {
      window.location.assign(target);
      return;
    }
    router.replace(target);
    router.refresh();
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      if (isRegister) {
        const { user } = await request<RegisterResponse>("/api/auth/register", {
          method: "POST",
          body: JSON.stringify({ name, email, password, invite: inviteTokenFromPath(next) }),
        });
        // Signing up used up the invite link, if there was one: a new account
        // starts with the welcome setup. Any other `next` path is kept.
        go(next && !inviteTokenFromPath(next) ? next : homePath(user));
        return;
      }
      const { user } = await request<LoginResponse>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      });
      go(next ?? homePath(user));
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not sign you in.");
      setPending(false);
    }
  };

  return (
    <div className="w-full max-w-sm space-y-6">
      <div className="space-y-1 text-center">
        <h1 className="font-semibold text-2xl tracking-tight">
          {isRegister ? "Create your account" : "Welcome back"}
        </h1>
        <p className="text-muted-foreground text-sm">
          {isRegister
            ? "Start with an email and a password."
            : "Sign in to your ApexBuild account."}
        </p>
      </div>

      <form className="space-y-4" onSubmit={submit}>
        {isRegister && (
          <div className="space-y-1.5">
            <label className="font-medium text-sm" htmlFor="auth-name">
              Name <span className="font-normal text-muted-foreground">(optional)</span>
            </label>
            <Input
              autoComplete="name"
              disabled={pending}
              id="auth-name"
              maxLength={80}
              onChange={(event) => setName(event.target.value)}
              placeholder="Ada Lovelace"
              value={name}
            />
          </div>
        )}
        <div className="space-y-1.5">
          <label className="font-medium text-sm" htmlFor="auth-email">Email</label>
          <Input
            autoComplete="email"
            autoFocus
            disabled={pending}
            id="auth-email"
            onChange={(event) => setEmail(event.target.value)}
            placeholder="you@example.com"
            required
            type="email"
            value={email}
          />
        </div>
        <div className="space-y-1.5">
          <label className="font-medium text-sm" htmlFor="auth-password">Password</label>
          <Input
            autoComplete={isRegister ? "new-password" : "current-password"}
            disabled={pending}
            id="auth-password"
            minLength={isRegister ? 8 : undefined}
            onChange={(event) => setPassword(event.target.value)}
            required
            type="password"
            value={password}
          />
          {isRegister && (
            <p className="text-muted-foreground text-xs">At least 8 characters.</p>
          )}
        </div>

        {error && (
          <p className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive text-sm" role="alert">
            {error}
          </p>
        )}

        <Button className="h-10 w-full" disabled={pending} type="submit">
          {pending && <Spinner />}
          {isRegister ? "Create account" : "Sign in"}
        </Button>
      </form>

      {providers.length > 0 && (
        <div className="relative">
          <div className="absolute inset-0 flex items-center">
            <span className="w-full border-t" />
          </div>
          <div className="relative flex justify-center text-xs uppercase">
            <span className="bg-background px-2 text-muted-foreground">or</span>
          </div>
        </div>
      )}
      <OAuthButtons next={next} providers={providers} />

      {(isRegister || canRegister) && (
        <p className="text-center text-muted-foreground text-sm">
          {isRegister ? "Already have an account? " : "New to ApexBuild? "}
          <Link
            className="font-medium text-foreground underline-offset-4 hover:underline"
            href={switchHref}
          >
            {isRegister ? "Sign in" : "Create an account"}
          </Link>
        </p>
      )}
    </div>
  );
}
