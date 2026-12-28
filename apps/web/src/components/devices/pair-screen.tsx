import { SmartphoneIcon } from "lucide-react";
import { type FormEvent, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { homePath } from "@/lib/auth/types";
import { devicesApi } from "@/lib/devices/client";
import { useRouter } from "@/lib/navigation";
import { PAIRING_CODE_DIGITS } from "@apex/protocol/remote-access";

const digitsOf = (text: string) => text.replace(/\D/g, "").slice(0, PAIRING_CODE_DIGITS);

/** The code in two halves, as the computer shows it. */
export const spaced = (digits: string) =>
  digits.length > PAIRING_CODE_DIGITS / 2
    ? `${digits.slice(0, PAIRING_CODE_DIGITS / 2)} ${digits.slice(PAIRING_CODE_DIGITS / 2)}`
    : digits;

/**
 * The sign-in of a device that opened the desktop app of another computer
 * (docs/architecture.md §5.9): there are no passwords, only the code it shows.
 */
export function PairScreen({ next }: { next: string | null }) {
  const router = useRouter();
  const [digits, setDigits] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const { user } = await devicesApi.pair(digits);
      const target = next ?? homePath(user);
      // Only pages are the router's.
      if (target.startsWith("/api/")) return window.location.assign(target);
      router.replace(target);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not pair this device.");
      setPending(false);
    }
  };

  return (
    <div className="w-full max-w-sm space-y-6">
      <div className="space-y-1 text-center">
        <span className="mx-auto mb-3 flex size-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
          <SmartphoneIcon className="size-5" />
        </span>
        <h1 className="font-semibold text-2xl tracking-tight">Pair this device</h1>
        <p className="text-muted-foreground text-sm">
          On the computer ApexBuild runs on, open the menu under your name, then Computer settings, and choose
          “Pair a device”. Enter the code it shows.
        </p>
      </div>

      <form className="space-y-4" onSubmit={submit}>
        <div className="space-y-1.5">
          <label className="font-medium text-sm" htmlFor="pair-code">
            Code
          </label>
          <Input
            autoComplete="one-time-code"
            autoFocus
            className="h-12 text-center font-mono text-xl tracking-widest"
            disabled={pending}
            id="pair-code"
            inputMode="numeric"
            onChange={(event) => {
              setDigits(digitsOf(event.target.value));
              setError(null);
            }}
            placeholder="0000 0000"
            value={spaced(digits)}
          />
        </div>
        {error && (
          <p className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive text-sm" role="alert">
            {error}
          </p>
        )}
        <Button className="h-10 w-full" disabled={pending || digits.length < PAIRING_CODE_DIGITS} type="submit">
          {pending && <Spinner />}
          Pair
        </Button>
      </form>
    </div>
  );
}
