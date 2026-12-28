// A proxy in a private network, which a sandbox's network rules keep it from
// (docs/runtimes.md §6). Only an address tells; a name may lead anywhere.
import { BlockList, isIPv4 } from "node:net";

import { BLOCKED_IPV4 } from "../host/network.ts";

/** Which of the worker's proxy settings no sandbox can use. */
export function privateProxies(env: Readonly<Record<string, string | undefined>>): string[] {
  const blocked = new BlockList();
  for (const range of BLOCKED_IPV4) {
    const [address, prefix] = range.split("/") as [string, string];
    blocked.addSubnet(address, Number(prefix), "ipv4");
  }
  return ["HTTP_PROXY", "HTTPS_PROXY"].filter((name) => {
    const host = URL.parse(env[name] ?? "")?.hostname ?? "";
    return host === "localhost" || (isIPv4(host) && blocked.check(host));
  });
}
