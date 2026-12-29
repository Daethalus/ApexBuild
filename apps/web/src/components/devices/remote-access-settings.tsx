// Other devices on the desktop app (docs/architecture.md §5.9): Settings → This
// computer → Other devices. Unlike the form above it, a change counts at once.
import { CheckIcon, CopyIcon, PlusIcon, SmartphoneIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { SettingsGroup, SettingsRow } from "@/components/settings/settings-page";
import { Toggle } from "@/components/settings/toggle";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { devicesApi } from "@/lib/devices/client";
import { usePoll } from "@/lib/use-poll";
import type {
  PairedDevice,
  RemoteAccess,
  RemoteAccessSettings as Settings,
  RemoteAddress,
  RemoteNetwork,
} from "@apex/protocol/remote-access";

import { PairDialog } from "./pair-dialog";

const EVERY_MS = 5_000;
const pause = () => EVERY_MS;
const messageOf = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);

export function RemoteAccessSettings() {
  const { data, error, reload, put } = usePoll(devicesApi.get, pause);
  const saving = useRef(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pairing, setPairing] = useState(false);
  const [removing, setRemoving] = useState<PairedDevice | null>(null);

  // The switches aren't disabled meanwhile: that would take the focus away.
  const change = async (patch: Partial<Settings>) => {
    if (saving.current) return;
    saving.current = true;
    setSaveError(null);
    try {
      const next = await devicesApi.change(patch);
      put(() => next);
    } catch (err) {
      setSaveError(messageOf(err, "Couldn't save the change."));
    } finally {
      saving.current = false;
    }
  };

  const problem = saveError ?? (error && `${data ? "Couldn't refresh" : "Couldn't load this"}: ${error}`);
  return (
    <SettingsGroup title="Other devices">
      {problem && (
        <div className="flex items-center gap-3 py-4 text-sm">
          <p className="min-w-0 flex-1 text-destructive" role="alert">
            {problem}
          </p>
          {!saveError && (
            <Button onClick={reload} size="sm" variant="outline">
              Try again
            </Button>
          )}
        </div>
      )}
      {!data ? (
        !error && (
          <p className="flex items-center gap-2 py-5 text-muted-foreground text-sm">
            <Spinner />
            Loading…
          </p>
        )
      ) : (
        <>
          <div className="py-4">
            <Toggle
              checked={data.settings.enabled}
              description="Use ApexBuild on this computer from your phone or another computer. This computer has to be on, with ApexBuild running; its window may be closed. Each device is paired with a code first. Changes here count at once."
              id="remote-access"
              label="Allow other devices to connect"
              onChange={(enabled) => void change({ enabled })}
            />
          </div>
          {data.settings.enabled && (
            <>
              <Networks data={data} onChange={(patch) => void change(patch)} />
              <Addresses addresses={data.addresses.filter(({ network }) => data.settings[network])} />
            </>
          )}
          {(data.settings.enabled || data.devices.length > 0) && (
            <SettingsRow
              description="A paired device can do what you can do here, such as starting agents on this computer. It can't change which devices connect, turn on full access or create API keys."
              label="Paired devices"
            >
              <div className="space-y-2">
                {data.settings.enabled && (
                  <Button
                    disabled={!data.addresses.some(({ open }) => open)}
                    onClick={() => setPairing(true)}
                    variant="outline"
                  >
                    <PlusIcon />
                    Pair a device
                  </Button>
                )}
                {data.devices.length === 0 ? (
                  <p className="text-muted-foreground text-sm">No device is paired.</p>
                ) : (
                  <ul className="divide-y">
                    {data.devices.map((device) => (
                      <DeviceRow device={device} key={device.id} onRemove={() => setRemoving(device)} />
                    ))}
                  </ul>
                )}
              </div>
            </SettingsRow>
          )}
        </>
      )}
      {pairing && data && (
        <PairDialog
          addresses={data.addresses.filter(({ open }) => open)}
          known={data.devices}
          onClose={() => {
            setPairing(false);
            reload();
          }}
        />
      )}
      <RemoveDialog
        device={removing}
        onClose={() => setRemoving(null)}
        onRemoved={(id) =>
          put((last) => last && { ...last, devices: last.devices.filter((device) => device.id !== id) })
        }
      />
    </SettingsGroup>
  );
}

const NETWORKS: { network: RemoteNetwork; label: string; description: string; missing: string }[] = [
  {
    network: "tailscale",
    label: "Tailscale",
    description:
      "Only the devices in your tailnet reach this computer, from anywhere, and the connection is encrypted. Tailscale has to run on both.",
    missing: "Tailscale isn't running on this computer.",
  },
  {
    network: "lan",
    label: "Local network",
    description:
      "Devices in the same network, such as your Wi-Fi, reach this computer. The connection isn't encrypted, so others in that network could read what you do. It also counts in every other private network this computer joins.",
    missing: "This computer isn't in a private network now.",
  },
];

function Networks({
  data,
  onChange,
}: {
  data: RemoteAccess;
  onChange: (patch: Partial<Settings>) => void;
}) {
  return (
    <div className="space-y-2 py-4">
      {NETWORKS.map(({ network, label, description, missing }) => (
        <Toggle
          checked={data.settings[network]}
          description={description}
          id={`remote-access-${network}`}
          key={network}
          label={label}
          note={
            !data.addresses.some((address) => address.network === network) && (
              <span className="text-amber-700 dark:text-amber-400">{missing}</span>
            )
          }
          onChange={(on) => onChange({ [network]: on })}
        />
      ))}
    </div>
  );
}

function Addresses({ addresses }: { addresses: RemoteAddress[] }) {
  return (
    <SettingsRow
      description="Enter it on the other device, in the ApexBuild app or a browser. If nothing answers there, this computer's firewall may be blocking ApexBuild."
      label="This computer's address"
    >
      {addresses.length === 0 ? (
        <p className="text-muted-foreground text-sm">None yet. Choose a network this computer is in.</p>
      ) : (
        <ul className="space-y-2">
          {addresses.map((address) => (
            <AddressLine address={address} key={address.url} />
          ))}
        </ul>
      )}
    </SettingsRow>
  );
}

function AddressLine({ address: { url, error } }: { address: RemoteAddress }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      // Clipboard access can be denied; the address stays selectable as text.
    }
  };

  return (
    <li>
      <span className="flex items-center gap-1">
        <code className="min-w-0 break-all font-mono text-sm">{url}</code>
        <Button aria-label={copied ? "Copied" : `Copy ${url}`} onClick={() => void copy()} size="icon-sm" variant="ghost">
          {copied ? <CheckIcon className="text-emerald-600 dark:text-emerald-400" /> : <CopyIcon />}
        </Button>
      </span>
      {error && <p className="text-destructive text-xs">Doesn&apos;t work now: {error}</p>}
    </li>
  );
}

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

function DeviceRow({ device, onRemove }: { device: PairedDevice; onRemove: () => void }) {
  return (
    <li className="flex min-w-0 items-center gap-3 py-3">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <SmartphoneIcon className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-sm">{device.name}</p>
        <p className="text-muted-foreground text-xs">
          paired {day(device.pairedAt)} · last used {day(device.lastUsedAt)}
        </p>
      </div>
      <Button aria-label={`Remove ${device.name}`} onClick={onRemove} size="sm" variant="ghost">
        Remove
      </Button>
    </li>
  );
}

function RemoveDialog({
  device,
  onClose,
  onRemoved,
}: {
  device: PairedDevice | null;
  onClose: () => void;
  onRemoved: (id: string) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    setError(null);
    onClose();
  };
  const remove = async () => {
    if (!device || pending) return;
    setPending(true);
    setError(null);
    try {
      await devicesApi.remove(device.id);
      onRemoved(device.id);
      close();
    } catch (err) {
      setError(messageOf(err, "Couldn't remove the device."));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog onOpenChange={(open) => !open && close()} open={device !== null}>
      {device && (
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove “{device.name}”?</DialogTitle>
            <DialogDescription>
              It is signed out at once. To use it again, pair it with a new code. Agents it started go on.
            </DialogDescription>
          </DialogHeader>
          {error && (
            <p className="text-destructive text-sm" role="alert">
              {error}
            </p>
          )}
          <DialogFooter className="sm:justify-between">
            <Button onClick={close} variant="outline">
              Keep it
            </Button>
            <Button disabled={pending} onClick={() => void remove()} variant="destructive">
              {pending && <Spinner />}
              Remove device
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
