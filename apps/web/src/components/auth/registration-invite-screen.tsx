import { LogInIcon, UserPlusIcon } from "lucide-react";
import Link from "@/lib/link";

import { buttonVariants } from "@/components/ui/button";
import type { RegistrationInvitePreview } from "@/lib/auth/types";
import { cn } from "@/lib/utils";

const shortDate = (value: string) =>
  new Date(value).toLocaleDateString(undefined, {
    month: "long",
    day: "numeric",
    year: "numeric",
  });

/**
 * The landing screen of a registration invite: the link a server admin shares
 * when public registration is closed. It only lets someone create an account;
 * the new account then starts with the welcome setup.
 */
export function RegistrationInviteScreen({
  token,
  preview,
}: {
  token: string;
  preview: RegistrationInvitePreview;
}) {
  const next = `/invite/${encodeURIComponent(token)}`;
  return (
    <div className="w-full max-w-sm space-y-6">
      <div className="space-y-3 text-center">
        <span className="mx-auto flex size-11 items-center justify-center rounded-xl bg-primary text-primary-foreground">
          <UserPlusIcon className="size-5" />
        </span>
        <div className="space-y-1">
          <h1 className="font-semibold text-2xl tracking-tight">Join ApexBuild</h1>
          <p className="text-muted-foreground text-sm">
            {preview.invitedBy} invited you to create an account on this server.
          </p>
        </div>
      </div>

      <div className="rounded-xl border bg-card p-4 text-sm">
        <div className="flex items-center justify-between gap-4">
          <span className="text-muted-foreground">Link expires</span>
          <span>{shortDate(preview.expiresAt)}</span>
        </div>
      </div>

      <div className="space-y-3">
        <Link
          className={cn(buttonVariants({ variant: "default" }), "h-10 w-full justify-center")}
          href={`/register?next=${encodeURIComponent(next)}`}
        >
          <UserPlusIcon />
          Create an account
        </Link>
        <Link
          className={cn(buttonVariants({ variant: "outline" }), "h-10 w-full justify-center")}
          href={`/login?next=${encodeURIComponent(next)}`}
        >
          <LogInIcon />
          Sign in
        </Link>
        <p className="text-center text-muted-foreground text-xs">
          Already have an account? Sign in and the link takes you to your dashboard.
        </p>
      </div>
    </div>
  );
}
