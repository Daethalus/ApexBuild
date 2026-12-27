import { initials } from "@/components/landing/format";

/** A workspace's initials on a small tile, beside its name or in place of it. */
export function WorkspaceTile({ name }: { name: string }) {
  return (
    <span
      aria-hidden
      className="flex size-5 shrink-0 items-center justify-center rounded bg-muted font-medium text-[9px]"
    >
      {initials(name)}
    </span>
  );
}
