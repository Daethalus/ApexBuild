import { RefreshCwIcon, TriangleAlertIcon } from "lucide-react";
import Link from "@/lib/link";
import { type ComponentType, type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { ClaudeLogo, OpenAILogo, OpenCodeLogo, VercelLogo } from "@/components/provider-logos";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Meter } from "@/components/ui/meter";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { request } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import {
  type ModelUsageList,
  type ProviderUsage,
  USAGE_PROVIDERS,
  type UsageProviderId,
  type UsageWindow,
} from "@apex/protocol/model-usage";

/** Dispatched on `window` when the signed-in user's model secrets change. */
export const MODEL_SECRETS_CHANGE = "apex-model-secrets-change";

/** How often the sidebar asks again while the tab is visible. The server caches for as long. */
const POLL_MS = 5 * 60_000;
/** A tab that comes back after this long asks again. */
const STALE_MS = 2 * 60_000;
/** How soon to ask again for a provider the server is still reading. */
const PENDING_MS = 1_000;
/** At or above, the window is nearly used up. */
const WARNING_PERCENT = 75;
const CRITICAL_PERCENT = 90;

type Level = "normal" | "warning" | "critical";

type ProviderMeta = {
  name: string;
  Logo: ComponentType<{ className?: string }>;
  /** It has no icon until the account has a secret for it. */
  optional?: boolean;
};

const PROVIDERS: Record<UsageProviderId, ProviderMeta> = {
  anthropic: { name: "Claude", Logo: ClaudeLogo },
  "opencode-go": { name: "OpenCode Go", Logo: OpenCodeLogo },
  openai: { name: "Codex", Logo: OpenAILogo },
  "vercel-token-pass": { name: "Vercel Token Pass", Logo: VercelLogo, optional: true },
};

export const level = (limit: Pick<UsageWindow, "percent"> & { limited?: boolean }): Level =>
  limit.limited || limit.percent >= CRITICAL_PERCENT
    ? "critical"
    : limit.percent >= WARNING_PERCENT
      ? "warning"
      : "normal";

/** The window closest to its limit: the one that stops runs first. */
function tightest(windows: UsageWindow[]): UsageWindow | null {
  let top: UsageWindow | null = null;
  for (const limit of windows) {
    if (!top || (limit.limited && !top.limited) || (limit.limited === top.limited && limit.percent > top.percent)) {
      top = limit;
    }
  }
  return top;
}

/** What a provider's icon shows of all its plans together. */
type Overall = {
  /** The average of how much of each plan's tightest limit is used. */
  percent: number;
  /** No plan has room. */
  limited: boolean;
  /** The plans' tightest windows. */
  windows: UsageWindow[];
};

/** `null` when no credential has a plan with limits. */
function overall(usages: ProviderUsage[]): Overall | null {
  const windows = usages.flatMap((usage) => (usage.state === "ok" ? (tightest(usage.windows) ?? []) : []));
  if (!windows.length) return null;
  return {
    percent: Math.round(windows.reduce((sum, limit) => sum + limit.percent, 0) / windows.length),
    limited: windows.every((limit) => limit.limited),
    windows,
  };
}

const STROKE: Record<Level, string> = {
  normal: "text-sidebar-foreground/70",
  warning: "text-amber-500 dark:text-amber-400",
  critical: "text-destructive",
};

export const FILL: Record<Level, string> = {
  normal: "bg-foreground/70",
  warning: "bg-amber-500 dark:bg-amber-400",
  critical: "bg-destructive",
};

/**
 * The sidebar's usage icons: one per model provider, each a ring showing how
 * much of the plan's tightest limit is used, with the details on hover or tap.
 * It shows what the signed-in user's runs use: their own model secrets, or in
 * the desktop app without one the computer's own sign-in. With several secrets
 * for a provider the ring is their average, and the details list each.
 */
export function ModelUsage() {
  const { usage, error, refreshing, refresh } = useModelUsage();
  const shown = USAGE_PROVIDERS.filter(
    (id) => !PROVIDERS[id].optional || usage[id]?.some(({ state }) => state !== "not-configured")
  );

  return (
    <div aria-label="Model usage" className="flex flex-wrap items-center gap-1 px-0.5 pb-1.5" role="group">
      {shown.map((id) => (
        <UsageIndicator
          canConfigure
          error={usage[id] ? null : error}
          key={id}
          meta={PROVIDERS[id]}
          onRefresh={refresh}
          refreshing={refreshing}
          usages={usage[id] ?? NOTHING}
        />
      ))}
    </div>
  );
}

/** A provider whose usage hasn't been read yet. */
const NOTHING: ProviderUsage[] = [];

/** The signed-in account's usage by provider, one entry per secret, polled while the tab is visible and re-read when its secrets change. */
function useModelUsage() {
  const [usage, setUsage] = useState<Partial<Record<UsageProviderId, ProviderUsage[]>>>({});
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const loadedAt = useRef(0);
  /** The load that may still ask again: only the last one started, and none once unmounted. */
  const latest = useRef(0);

  const load = useCallback(
    async (refresh: boolean): Promise<void> => {
      loadedAt.current = Date.now();
      const mine = ++latest.current;
      const missing = new Set<UsageProviderId>(USAGE_PROVIDERS);
      // Each provider shows as soon as it is read: an answer has those that are
      // ready, and the next request asks for the rest.
      for (let first = true; missing.size && mine === latest.current; first = false) {
        if (!first) await new Promise((resolve) => setTimeout(resolve, PENDING_MS));
        try {
          const { providers } = await request<ModelUsageList>(
            `/api/account/model-usage?partial=1${refresh && first ? "&refresh=1" : ""}`
          );
          for (const { provider } of providers) missing.delete(provider);
          setUsage((last) => ({ ...last, ...Object.groupBy(providers, ({ provider }) => provider) }));
          setError(null);
        } catch (err) {
          // The last answers stay; a failed poll only matters when there's none.
          setError(err instanceof Error ? err.message : "Could not load the usage.");
          return;
        }
      }
    },
    []
  );

  useEffect(() => {
    void load(false);
    const visible = () => document.visibilityState === "visible";
    const timer = setInterval(() => {
      if (visible()) void load(false);
    }, POLL_MS);
    const onVisibility = () => {
      if (visible() && Date.now() - loadedAt.current > STALE_MS) void load(false);
    };
    const onSecretsChange = () => void load(true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener(MODEL_SECRETS_CHANGE, onSecretsChange);
    return () => {
      latest.current++;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener(MODEL_SECRETS_CHANGE, onSecretsChange);
    };
  }, [load]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await load(true);
    } finally {
      setRefreshing(false);
    }
  }, [load]);

  return { usage, error, refreshing, refresh };
}

function UsageIndicator({
  meta,
  usages,
  error,
  refreshing,
  onRefresh,
  canConfigure,
}: {
  meta: ProviderMeta;
  /** Empty while loading. */
  usages: ProviderUsage[];
  /** The usage couldn't be loaded at all. */
  error: string | null;
  refreshing: boolean;
  onRefresh: () => Promise<void>;
  canConfigure: boolean;
}) {
  const { name, Logo } = meta;
  const plans = overall(usages);
  const has = (state: ProviderUsage["state"]) => usages.some((usage) => usage.state === state);
  const [only] = usages;

  let summary: ReactNode | null;
  let label: string;
  if (plans) {
    const { percent, limited, windows } = plans;
    summary = `${percent}%`;
    label =
      windows.length === 1
        ? `${name}: ${percent}% of the ${windows[0].label.toLowerCase()} limit used${limited ? ", limit reached" : ""}`
        : `${name}: ${percent}% used on average across ${windows.length} plans${limited ? ", all limits reached" : ""}`;
  } else if (error || has("error")) {
    summary = <TriangleAlertIcon aria-hidden className="size-3 text-amber-600 dark:text-amber-400" />;
    label = `${name}: usage unavailable`;
  } else if (has("no-limits")) {
    summary = "API";
    label = `${name}: billed per token, no plan limits`;
  } else if (has("not-configured")) {
    // Show only the logo, not a dash beside it.
    summary = null;
    label = `${name}: ${only.source === "computer" ? "not signed in on this computer" : "not set up in Model secrets"}`;
  } else if (has("ok")) {
    summary = "—";
    label = `${name}: no limits reported`;
  } else {
    summary = "…";
    label = `${name}: loading usage`;
  }
  const inactive = !only || only.state === "not-configured";

  return (
    <Popover>
      <PopoverTrigger
        aria-label={`${label}. Show details`}
        className={cn(
          "flex min-w-0 items-center gap-1.5 rounded-md py-1 pl-1 text-xs transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-2 focus-visible:outline-ring data-popup-open:bg-sidebar-accent",
          summary !== null ? "pr-2" : "pr-1",
          inactive ? "text-muted-foreground" : "text-sidebar-foreground"
        )}
        closeDelay={100}
        delay={200}
        openOnHover
      >
        <UsageRing level={plans ? level(plans) : "normal"} percent={plans?.percent ?? null}>
          <Logo className={cn("size-3", inactive && "opacity-50")} />
        </UsageRing>
        {summary !== null && <span className="tabular-nums">{summary}</span>}
      </PopoverTrigger>
      <PopoverContent align="start" side="top" sideOffset={6}>
        <UsageDetails
          canConfigure={canConfigure}
          error={error}
          meta={meta}
          onRefresh={onRefresh}
          refreshing={refreshing}
          usages={usages}
        />
      </PopoverContent>
    </Popover>
  );
}

const RING_SIZE = 22;
const RING_STROKE = 2.5;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

/** A ring filled to `percent` clockwise from the top, around the provider's logo. */
function UsageRing({ percent, level, children }: { percent: number | null; level: Level; children: ReactNode }) {
  return (
    <span className="relative flex shrink-0 items-center justify-center" style={{ height: RING_SIZE, width: RING_SIZE }}>
      <svg aria-hidden className="-rotate-90 absolute inset-0" height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`} width={RING_SIZE}>
        <circle
          className="text-sidebar-foreground/15"
          cx={RING_SIZE / 2}
          cy={RING_SIZE / 2}
          fill="none"
          r={RING_RADIUS}
          stroke="currentColor"
          strokeWidth={RING_STROKE}
        />
        {percent !== null && percent > 0 && (
          <circle
            className={cn("transition-[stroke-dasharray] duration-500", STROKE[level])}
            cx={RING_SIZE / 2}
            cy={RING_SIZE / 2}
            fill="none"
            r={RING_RADIUS}
            stroke="currentColor"
            strokeDasharray={`${(RING_LENGTH * Math.min(percent, 100)) / 100} ${RING_LENGTH}`}
            strokeLinecap="round"
            strokeWidth={RING_STROKE}
          />
        )}
      </svg>
      {children}
    </span>
  );
}

function UsageDetails({
  meta,
  usages,
  error,
  refreshing,
  onRefresh,
  canConfigure,
}: {
  meta: ProviderMeta;
  usages: ProviderUsage[];
  error: string | null;
  refreshing: boolean;
  onRefresh: () => Promise<void>;
  canConfigure: boolean;
}) {
  const now = useNow();
  const { name, Logo } = meta;
  const several = usages.length > 1;
  const plans = overall(usages);
  // The messages that advise a model secret name the page: as the fix, or in the
  // desktop app as the other way next to signing in on the computer.
  const needsSecret = usages.some(
    ({ state, message }) => state === "not-configured" || (state === "error" && /Model secrets/.test(message ?? ""))
  );
  const checkedAt = Math.min(...usages.map((usage) => Date.parse(usage.checkedAt)));

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Logo className="size-4 shrink-0" />
        <PopoverTitle className="text-sm">{name}</PopoverTitle>
        {several
          ? plans &&
            plans.windows.length > 1 && (
              <span className="ml-auto text-muted-foreground text-xs tabular-nums">{plans.percent}% used on average</span>
            )
          : usages[0]?.plan && (
              <Badge className="ml-auto" variant="secondary">
                {usages[0].plan}
              </Badge>
            )}
      </div>

      {several ? (
        <ul
          aria-label={`${name} model secrets`}
          className="-mx-3 max-h-[min(26rem,60vh)] divide-y overflow-y-auto border-t px-3"
        >
          {usages.map((usage) => (
            <li className="space-y-2.5 py-3 last:pb-0" key={usage.secret?.id}>
              <div className="flex items-center gap-2">
                <span className="min-w-0 truncate font-medium text-xs">{usage.secret?.label}</span>
                {usage.plan && (
                  <Badge className="ml-auto shrink-0" variant="secondary">
                    {usage.plan}
                  </Badge>
                )}
              </div>
              <CredentialUsage now={now} usage={usage} />
            </li>
          ))}
        </ul>
      ) : usages[0] ? (
        <CredentialUsage now={now} usage={usages[0]} />
      ) : (
        <p className={cn("text-xs", error ? "text-destructive" : "text-muted-foreground")}>{error ?? "Loading usage…"}</p>
      )}

      {needsSecret &&
        (canConfigure ? (
          <Link
            className="inline-block text-xs underline underline-offset-4"
            href="/settings/model-secrets"
          >
            Open model secrets
          </Link>
        ) : (
          <p className="text-muted-foreground text-xs">Ask a workspace admin to set it up.</p>
        ))}

      <div className="flex items-center gap-2 border-t pt-2 text-muted-foreground text-xs">
        <span className="min-w-0 flex-1 truncate">
          {usages.length && now !== null ? `Checked ${timeAgo(checkedAt, now)}` : " "}
        </span>
        <Button
          aria-label={`Check ${name} usage again`}
          disabled={refreshing}
          onClick={() => void onRefresh()}
          size="icon-xs"
          variant="ghost"
        >
          <RefreshCwIcon className={cn(refreshing && "animate-spin")} />
        </Button>
      </div>
    </div>
  );
}

/** One credential's windows, and what there is to say about them. */
function CredentialUsage({ usage, now }: { usage: ProviderUsage; now: number | null }) {
  return (
    <>
      {usage.state === "ok" && usage.windows.length > 0 && (
        <ul className="space-y-2.5">
          {usage.windows.map((limit) => (
            <WindowRow key={limit.id} limit={limit} now={now} />
          ))}
        </ul>
      )}
      {usage.message && (
        <p className={cn("text-xs", usage.state === "error" ? "text-destructive" : "text-muted-foreground")}>
          {usage.message}
        </p>
      )}
    </>
  );
}

function WindowRow({ limit, now }: { limit: UsageWindow; now: number | null }) {
  const status = level(limit);
  return (
    <li>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium">{limit.label}</span>
        <span className="text-muted-foreground tabular-nums">{limit.percent}% used</span>
      </div>
      <Meter
        className="mt-1"
        fillClassName={FILL[status]}
        label={`${limit.label} limit`}
        percent={limit.percent}
      />
      <p className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground">
        {status !== "normal" && (
          <TriangleAlertIcon
            aria-hidden
            className={cn("size-3", status === "critical" ? "text-destructive" : "text-amber-600 dark:text-amber-400")}
          />
        )}
        {status === "critical" && <span>{limit.limited ? "Limit reached" : "Nearly used up"}</span>}
        {status === "warning" && <span>Running low</span>}
        {status !== "normal" && limit.resetsAt && <span aria-hidden>·</span>}
        {limit.resetsAt && now !== null && (
          <span title={FULL_DATE.format(new Date(limit.resetsAt))}>
            Resets {resetLabel(Date.parse(limit.resetsAt), now)}
          </span>
        )}
      </p>
    </li>
  );
}

/** The current time, ticking every 30 seconds while mounted. `null` until then. */
function useNow() {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 30_000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, []);
  return now;
}

const FULL_DATE = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const WEEKDAY_TIME = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
const MONTH_DAY = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** "in 2 h 14 min", "Mon 9:00 AM", "Dec 12". */
function resetLabel(at: number, now: number) {
  const minutes = Math.ceil((at - now) / 60_000);
  if (minutes <= 0) return "now";
  if (minutes < 60) return `in ${minutes} min`;
  if (minutes < 24 * 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? `in ${hours} h ${rest} min` : `in ${hours} h`;
  }
  if (minutes < 6 * 24 * 60) return WEEKDAY_TIME.format(at);
  return MONTH_DAY.format(at);
}

/** "just now", "3 min ago", "2 h ago". */
function timeAgo(at: number, now: number) {
  const minutes = Math.round((now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.round(minutes / 60)} h ago`;
}
