import { CheckIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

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
import type { PairedDevice, PairingCode, RemoteAddress } from "@apex/protocol/remote-access";

import { spaced } from "./pair-screen";

/** Shows a code for another device, until one has used it. Closing it ends the code. */
export function PairDialog({
  addresses,
  known,
  onClose,
}: {
  addresses: RemoteAddress[];
  /** The devices from before. */
  known: PairedDevice[];
  onClose: () => void;
}) {
  const [before] = useState(() => new Set(known.map(({ id }) => id)));
  const [code, setCode] = useState<PairingCode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paired, setPaired] = useState<PairedDevice | null>(null);

  const newCode = useCallback(async () => {
    setCode(null);
    setError(null);
    try {
      setCode(await devicesApi.newCode());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't make a code.");
    }
  }, []);
  useEffect(() => void newCode(), [newCode]);

  const close = () => {
    if (code && !paired) void devicesApi.cancelCode().catch(() => {});
    onClose();
  };

  return (
    <Dialog onOpenChange={(open) => !open && close()} open>
      <DialogContent className="sm:max-w-md">
        {paired ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <CheckIcon className="size-4 text-emerald-600 dark:text-emerald-400" />
                {paired.name} is paired
              </DialogTitle>
              <DialogDescription>It can use ApexBuild on this computer now, until you remove it.</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button onClick={close}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Pair a device</DialogTitle>
              <DialogDescription>
                On the other device, open this address in the ApexBuild app or a browser. Then enter the code there.
              </DialogDescription>
            </DialogHeader>
            <ul className="space-y-1">
              {addresses.map(({ url, network }) => (
                <li className="flex flex-wrap items-baseline gap-x-2" key={url}>
                  <code className="break-all font-mono text-sm">{url}</code>
                  <span className="text-muted-foreground text-xs">
                    {network === "tailscale" ? "through Tailscale" : "in the local network"}
                  </span>
                </li>
              ))}
            </ul>
            {error ? (
              <p className="text-destructive text-sm" role="alert">
                {error}
              </p>
            ) : code ? (
              <Waiting before={before} code={code} key={code.code} onNewCode={() => void newCode()} onPaired={setPaired} />
            ) : (
              <p className="flex h-24 items-center justify-center">
                <Spinner />
              </p>
            )}
            <p className="text-muted-foreground text-xs">
              Enter it only on a device of your own: it can then start agents on this computer.
            </p>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** One code. It asks whether the code was used only after it was made, so an answer is always about this one. */
function Waiting({
  code: { code, expiresAt },
  before,
  onPaired,
  onNewCode,
}: {
  code: PairingCode;
  before: Set<string>;
  onPaired: (device: PairedDevice) => void;
  onNewCode: () => void;
}) {
  const { data } = usePoll(devicesApi.get, () => 1_500);
  const device = data?.devices.find(({ id }) => !before.has(id));
  useEffect(() => {
    if (device) onPaired(device);
  }, [device, onPaired]);

  const left = useSecondsUntil(expiresAt);
  const over = left <= 0 || (data !== null && data.pairing === null && !device);
  if (over) {
    return (
      <div className="flex h-24 flex-col items-center justify-center gap-3 rounded-lg border border-dashed">
        <p className="text-sm">
          {left <= 0 ? "This code has expired." : "This code no longer counts: it was entered wrong too often."}
        </p>
        <Button onClick={onNewCode} size="sm" variant="outline">
          New code
        </Button>
      </div>
    );
  }
  return (
    <div className="flex h-24 flex-col items-center justify-center gap-1 rounded-lg border bg-muted/40">
      <p aria-label={`Code ${spaced(code)}`} className="font-mono text-3xl tabular-nums tracking-widest" role="status">
        {spaced(code)}
      </p>
      <p className="text-muted-foreground text-xs tabular-nums">
        Valid for {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}, for one device
      </p>
    </div>
  );
}

function useSecondsUntil(iso: string): number {
  const seconds = () => Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / 1000));
  const [left, setLeft] = useState(seconds);
  useEffect(() => {
    const timer = setInterval(() => setLeft(seconds()), 500);
    return () => clearInterval(timer);
  });
  return left;
}
