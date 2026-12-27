import type { NextRequest } from "next/server";

/**
 * Derives a best-effort client identifier for rate limiting.
 *
 * `x-forwarded-for` can contain client-supplied values prepended before the
 * proxy's own entry, so the raw header must not be trusted as-is. Vercel's
 * edge appends the real connecting IP as the last entry in the chain (and
 * also sets `x-real-ip` to the same value), so prefer that over the full
 * header.
 */
export function getClientKey(request: NextRequest): string {
  const realIp = request.headers.get("x-real-ip");
  if (realIp) {
    return realIp;
  }

  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) {
    const entries = forwardedFor.split(",").map((entry) => entry.trim());
    const last = entries[entries.length - 1];
    if (last) {
      return last;
    }
  }

  return "local";
}

const HEXTET = /^[0-9a-f]{1,4}$/;

/**
 * Groups a client IP into the unit one visitor controls: the address itself for
 * IPv4, the /64 for IPv6 (a single host can use any address in its /64).
 */
export function getClientNetwork(request: NextRequest): string {
  const ip = getClientKey(request);
  if (!ip.includes(":")) {
    return ip;
  }
  const address = ip.split("%")[0].toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (mapped) {
    return mapped[1];
  }
  const [head, tail, ...extra] = address.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  const missing = 8 - headParts.length - tailParts.length;
  if (extra.length > 0 || missing < 0 || (tail === undefined && missing !== 0)) {
    return address;
  }
  const prefix = [...headParts, ...Array<string>(missing).fill("0"), ...tailParts].slice(0, 4);
  if (!prefix.every((part) => HEXTET.test(part))) {
    return address;
  }
  return `${prefix.map((part) => parseInt(part, 16).toString(16)).join(":")}::/64`;
}
