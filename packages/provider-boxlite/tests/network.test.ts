import assert from "node:assert/strict";
import { test } from "node:test";

import { complement, ipv4Range, rangeToCidrs } from "../host/cidr.ts";
import { BLOCKED_IPV4, buildAllowNet, ownNetworks, RELAY_ADDRESS } from "../host/network.ts";

// Repeatable: a failure names its seed.
function random(seed: number) {
  return (below: number) => {
    seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    return Math.floor((seed / 2 ** 32) * below);
  };
}
const text = (address: number) => [24, 16, 8, 0].map((shift) => (address >>> shift) & 255).join(".");
const address = (value: string) => ipv4Range(value).start;
const within = (cidrs: readonly string[], value: number) => cidrs.map(ipv4Range).some(({ start, end }) => value >= start && value <= end);

test("the complement and its CIDRs hold exactly what no range holds", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const next = random(seed);
    const holes = Array.from({ length: next(8) }, () => `${text(next(2 ** 32))}/${next(33)}`);
    const allowed = complement(holes.map(ipv4Range)).flatMap(rangeToCidrs);
    // Where it could be wrong: at the edges.
    const edges = [...holes, ...allowed].map(ipv4Range).flatMap(({ start, end }) => [start - 1, start, end, end + 1]);
    const probes = [...edges, 0, 2 ** 32 - 1, ...Array.from({ length: 50 }, () => next(2 ** 32))];
    for (const probe of probes.filter((value) => value >= 0 && value < 2 ** 32)) {
      assert.equal(within(allowed, probe), !within(holes, probe), `seed ${seed}: ${text(probe)} with ${holes}`);
    }
    // Aligned, disjoint and in order.
    let last = -1;
    for (const cidr of allowed) {
      const { start, end } = ipv4Range(cidr);
      assert.equal(cidr.split("/")[0], text(start), `seed ${seed}`);
      assert.ok(start > last, `seed ${seed}`);
      last = end;
    }
  }
});

test("nothing private can be reached, whatever else is blocked", () => {
  for (let seed = 1; seed <= 50; seed++) {
    const next = random(seed);
    const deny = Array.from({ length: next(5) }, () => `${text(next(2 ** 32))}/${20 + next(13)}`);
    const allowed = buildAllowNet(deny);
    for (const range of [...BLOCKED_IPV4, ...deny]) {
      const { start, end } = ipv4Range(range);
      for (const probe of [start, end, start + next(end - start + 1)]) {
        assert.equal(within(allowed, probe), text(probe) === RELAY_ADDRESS, `${text(probe)}, seed ${seed}`);
      }
    }
  }
});

test("the places that matter", () => {
  const allowed = buildAllowNet(["203.0.113.7", "198.51.100.0/24"]);
  const open = (value: string) => within(allowed, address(value));
  for (const value of ["1.1.1.1", "8.8.8.8", "140.82.121.4", "172.15.255.255", "172.32.0.0", "100.63.255.255", "203.0.113.8", RELAY_ADDRESS]) {
    assert.ok(open(value), value);
  }
  for (const value of ["127.0.0.1", "10.1.2.3", "172.17.0.1", "192.168.1.1", "100.100.100.200", "169.254.169.254", "168.63.129.16", "203.0.113.7", "198.51.100.9", "224.0.0.1", "255.255.255.255", "0.0.0.0", "192.168.127.253", "192.168.127.255"]) {
    assert.ok(!open(value), value);
  }
  // BoxLite takes addresses and CIDRs, and an empty list for "everything".
  assert.ok(allowed.length && allowed.every((rule) => /^\d+(\.\d+){3}\/\d+$/.test(rule)));
});

test("even when all is blocked the list isn't empty", () => {
  assert.deepEqual(buildAllowNet(["0.0.0.0/0"]), [`${RELAY_ADDRESS}/32`]);
});

test("the helper's own networks are blocked whole", () => {
  const network = ownNetworks({
    eth0: [
      { family: "IPv4", address: "203.0.113.9", cidr: "203.0.113.9/28" },
      { family: "IPv6", address: "fe80::1", cidr: "fe80::1/64" },
    ],
  } as never);
  assert.deepEqual(network, ["203.0.113.9/28"]);
  assert.ok(!within(buildAllowNet(network), address("203.0.113.1")));
});

test("what isn't an address is refused", () => {
  for (const value of ["", "1.2.3", "1.2.3.256", "01.2.3.4", "1.2.3.4/33", "1.2.3.4/", "1.2.3.4/1/2", "::1", "example.com"]) {
    assert.throws(() => ipv4Range(value), value);
  }
});
