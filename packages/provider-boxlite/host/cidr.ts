// Just enough IPv4 arithmetic to write "everything but these" as CIDRs.

/** An inclusive range of addresses, as unsigned 32-bit integers. */
export type Ipv4Range = { start: number; end: number };

const NUMBER = /^(0|[1-9][0-9]{0,2})$/;

function parseIpv4(value: string): number {
  const parts = value.split(".");
  if (parts.length !== 4 || !parts.every((part) => NUMBER.test(part) && Number(part) <= 255)) {
    throw new Error(`"${value}" is not an IPv4 address.`);
  }
  return parts.reduce((address, part) => address * 256 + Number(part), 0);
}

const formatIpv4 = (address: number) => [24, 16, 8, 0].map((shift) => (address >>> shift) & 0xff).join(".");

/** `a.b.c.d` (one address) or `a.b.c.d/n`. */
export function ipv4Range(value: string): Ipv4Range {
  const [address, prefix, ...rest] = value.split("/");
  const start = parseIpv4(address);
  if (prefix === undefined) return { start, end: start };
  if (rest.length || !NUMBER.test(prefix) || Number(prefix) > 32) throw new Error(`"${value}" is not an IPv4 range.`);
  const size = 2 ** (32 - Number(prefix));
  const first = Math.floor(start / size) * size;
  return { start: first, end: first + size - 1 };
}

/** Sort ranges and merge the ones that overlap or touch. */
function mergeRanges(ranges: readonly Ipv4Range[]): Ipv4Range[] {
  const merged: Ipv4Range[] = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && range.start <= last.end + 1) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

/** Every address that is in none of `holes`, sorted. */
export function complement(holes: readonly Ipv4Range[]): Ipv4Range[] {
  const result: Ipv4Range[] = [];
  let next = 0;
  for (const hole of mergeRanges(holes)) {
    if (hole.start > next) result.push({ start: next, end: hole.start - 1 });
    next = hole.end + 1;
  }
  if (next < 2 ** 32) result.push({ start: next, end: 2 ** 32 - 1 });
  return result;
}

/** The fewest CIDRs that cover exactly `range`. */
export function rangeToCidrs(range: Ipv4Range): string[] {
  const cidrs: string[] = [];
  let start = range.start;
  while (start <= range.end) {
    // The largest block aligned at `start` that stays within the range.
    let size = 1;
    while (size < 2 ** 32 && start % (size * 2) === 0 && start + size * 2 - 1 <= range.end) size *= 2;
    cidrs.push(`${formatIpv4(start)}/${32 - Math.log2(size)}`);
    start += size;
  }
  return cidrs;
}
