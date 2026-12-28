import type { ReactNode } from "react";

import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { OAuthProvider } from "@/lib/auth/types";

function GitHubIcon() {
  return (
    <svg aria-hidden className="size-4" viewBox="0 0 24 24">
      <path
        d="M12 .7a11.3 11.3 0 0 0-3.57 22.02c.56.1.77-.24.77-.54v-2.1c-3.13.68-3.79-1.33-3.79-1.33-.51-1.3-1.25-1.65-1.25-1.65-1.02-.7.08-.68.08-.68 1.13.08 1.72 1.16 1.72 1.16 1 1.72 2.63 1.22 3.27.93.1-.72.39-1.22.71-1.5-2.5-.28-5.13-1.25-5.13-5.56 0-1.23.44-2.23 1.16-3.02-.12-.28-.5-1.43.11-2.98 0 0 .95-.3 3.1 1.15a10.8 10.8 0 0 1 5.65 0c2.15-1.45 3.1-1.15 3.1-1.15.61 1.55.23 2.7.11 2.98.72.79 1.16 1.79 1.16 3.02 0 4.32-2.64 5.28-5.15 5.55.4.35.76 1.03.76 2.08v3.08c0 .3.2.65.78.54A11.3 11.3 0 0 0 12 .7Z"
        fill="currentColor"
      />
    </svg>
  );
}

function GoogleIcon() {
  return (
    <svg aria-hidden className="size-4" viewBox="0 0 24 24">
      <path
        d="M21.6 12.23c0-.71-.06-1.4-.18-2.07H12v3.92h5.38a4.6 4.6 0 0 1-2 3.02v2.5h3.24c1.9-1.75 2.98-4.33 2.98-7.37Z"
        fill="#4285F4"
      />
      <path
        d="M12 22c2.7 0 4.97-.9 6.62-2.4l-3.24-2.5c-.9.6-2.05.96-3.38.96-2.6 0-4.8-1.76-5.59-4.12H3.07v2.58A10 10 0 0 0 12 22Z"
        fill="#34A853"
      />
      <path
        d="M6.41 13.94A6 6 0 0 1 6.1 12c0-.67.11-1.32.31-1.94V7.48H3.07A10 10 0 0 0 2 12c0 1.62.39 3.15 1.07 4.52l3.34-2.58Z"
        fill="#FBBC05"
      />
      <path
        d="M12 5.94c1.47 0 2.79.51 3.83 1.5l2.87-2.87A9.63 9.63 0 0 0 12 2a10 10 0 0 0-8.93 5.48l3.34 2.58C7.2 7.7 9.4 5.94 12 5.94Z"
        fill="#EA4335"
      />
    </svg>
  );
}

const providerMeta: Record<OAuthProvider, { label: string; icon: () => ReactNode }> = {
  github: { label: "Continue with GitHub", icon: () => <GitHubIcon /> },
  google: { label: "Continue with Google", icon: GoogleIcon },
};

export function OAuthButtons({
  providers,
  next = null,
}: {
  providers: OAuthProvider[];
  next?: string | null;
}) {
  if (!providers.length) return null;
  return (
    <div className="grid gap-2">
      {providers.map((provider) => {
        const meta = providerMeta[provider];
        const Icon = meta.icon;
        return (
          <a
            className={cn(buttonVariants({ variant: "outline" }), "h-10 w-full justify-center gap-2")}
            href={`/api/auth/oauth/${provider}${next ? `?next=${encodeURIComponent(next)}` : ""}`}
            key={provider}
          >
            <Icon />
            {meta.label}
          </a>
        );
      })}
    </div>
  );
}
