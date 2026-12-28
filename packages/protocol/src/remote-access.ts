// Other devices on the desktop app's server (docs/architecture.md §5.9):
// `/api/remote-access`, which only the computer itself may ask.

/** Where other devices can come from: a tailnet, or the network the computer is in. */
export const REMOTE_NETWORKS = ["tailscale", "lan"] as const;
export type RemoteNetwork = (typeof REMOTE_NETWORKS)[number];

/** `PATCH /api/remote-access` takes only what changes. */
export type RemoteAccessSettings = { enabled: boolean } & Record<RemoteNetwork, boolean>;

/** One of the computer's addresses. */
export type RemoteAddress = {
  network: RemoteNetwork;
  /** What to enter on the other device, e.g. `http://192.168.1.20:47800`. */
  url: string;
  /** The server answers there. False while the network isn't chosen, or when `error` says why. */
  open: boolean;
  error: string | null;
};

/** A device that was paired, until it is removed or `expiresAt`. */
export type PairedDevice = {
  id: string;
  name: string;
  pairedAt: string;
  lastUsedAt: string;
  expiresAt: string;
};

export type RemoteAccess = {
  settings: RemoteAccessSettings;
  /** Every address a network has now, also of networks that aren't chosen. */
  addresses: RemoteAddress[];
  /** The code that is waiting for a device. Null without one: used, expired or guessed wrong too often. */
  pairing: { expiresAt: string } | null;
  devices: PairedDevice[];
};

export const PAIRING_CODE_DIGITS = 8;

/** `POST /api/remote-access/pairing`: the one time the code is told. */
export type PairingCode = { code: string; expiresAt: string };
