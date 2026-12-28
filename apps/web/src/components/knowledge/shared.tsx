import { cn } from "@/lib/utils";

/** Marks one of ApexBuild's own articles: part of the app, read-only. */
export function ApexBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center rounded-full bg-sky-500/10 px-2 font-medium text-[11px] text-sky-700 dark:text-sky-400",
        className
      )}
      title="Part of ApexBuild: shipped with the app, read-only"
    >
      ApexBuild
    </span>
  );
}

/** Marks a director-level article: only the account's director can read it. */
export function DirectorBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center rounded-full bg-amber-500/10 px-2 font-medium text-[11px] text-amber-700 dark:text-amber-400",
        className
      )}
      title="Director level: workspace agents never see it; the account's director can read it"
    >
      Director
    </span>
  );
}
