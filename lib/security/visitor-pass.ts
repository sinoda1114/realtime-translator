import { createHmac, timingSafeEqual } from "node:crypto";

export const PASS_COOKIE = "rt_pass";
// A conversation can outlast a typical 30-minute pass, and v1 fetches a new
// token on every direction switch.
export const PASS_TTL_SECONDS = 2 * 60 * 60;

const PASS_LABEL = "realtime-translator:visitor-pass:v1";
const PASS_PATTERN = /^(\d{1,12})\.([0-9a-f]{64})$/;

function sign(secret: string, expiresAt: number, network: string): string {
  return createHmac("sha256", secret).update(`${PASS_LABEL}|${expiresAt}|${network}`).digest("hex");
}

export function issuePass(secret: string, network: string, now: number = Date.now()): string {
  const expiresAt = Math.floor(now / 1000) + PASS_TTL_SECONDS;
  return `${expiresAt}.${sign(secret, expiresAt, network)}`;
}

export function isValidPass(
  value: string | undefined,
  secret: string,
  network: string,
  now: number = Date.now(),
): boolean {
  const match = PASS_PATTERN.exec(value ?? "");
  if (!match) {
    return false;
  }
  const expiresAt = Number(match[1]);
  if (expiresAt <= Math.floor(now / 1000)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(match[2], "hex"), Buffer.from(sign(secret, expiresAt, network), "hex"));
}
