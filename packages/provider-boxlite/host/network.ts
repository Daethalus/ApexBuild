// Where a box may connect to: the public internet and the relay.
//
// BoxLite gives every box a network of its own, which ends in a process in this
// container that connects on the box's behalf. So without rules a box reaches
// whatever the helper reaches: the machine, its private networks, other
// containers. The rules are a list of what is allowed, checked for each TCP
// connection and UDP packet, on the address and not on the name:
//
// - Names are looked up by the helper's own resolvers, asked by BoxLite and not
//   by the box. A resolver in a private network therefore works without opening
//   that network. A box can look up internal names, it can't connect to them.
// - There is no IPv6 in a box's network, so there is nothing to filter.
// - Boxes don't share a network. The only way to another one would be through
//   the helper's addresses, which are blocked.
import { networkInterfaces } from "node:os";

import { complement, ipv4Range, rangeToCidrs } from "./cidr.ts";

/**
 * "This network", RFC 1918, carrier-grade NAT (also Tailscale), loopback,
 * link-local (cloud metadata), protocol assignments, benchmarking, multicast
 * and everything reserved above it. And Azure's machine agent, which gives a
 * machine its configuration on an address that looks public.
 */
export const BLOCKED_IPV4: readonly string[] = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/3",
  "168.63.129.16/32",
];

/**
 * The address BoxLite maps to the helper's 127.0.0.1. A rule can't name a port,
 * so this opens all of the helper's loopback to every box: **nothing but the
 * relay may listen there**. The daemon itself listens on a Unix socket.
 */
export const RELAY_ADDRESS = "192.168.127.254";
export const RELAY_PORT = 7080;
export const RELAY_URL = `http://${RELAY_ADDRESS}:${RELAY_PORT}`;

/** The networks this container is in: its own address and the machine's in each. */
export function ownNetworks(interfaces = networkInterfaces()): string[] {
  return Object.values(interfaces)
    .flatMap((addresses) => addresses ?? [])
    .filter((address) => address.family === "IPv4")
    .map((address) => address.cidr ?? address.address);
}

/** The allow list for every box. `deny`: more addresses and ranges, e.g. the machine's public ones. */
export function buildAllowNet(deny: readonly string[]): string[] {
  const allowed = complement([...BLOCKED_IPV4, ...deny].map(ipv4Range)).flatMap(rangeToCidrs);
  // BoxLite takes an empty list for "everything". The relay's rule keeps it from being empty.
  return [...allowed, `${RELAY_ADDRESS}/32`];
}
