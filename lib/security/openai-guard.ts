import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import type { NextRequest } from "next/server";
import { ApiError } from "@/lib/api/errors";
import { serverEnv } from "@/lib/env";
import { getClientNetwork } from "@/lib/security/client-key";
import { isValidPass, PASS_COOKIE } from "@/lib/security/visitor-pass";

export type OpenAiRoute = "token" | "translate";

const RATE_LIMIT_TIMEOUT_MS = 3_000;

// v1 mints a token for every direction switch, so an ordinary two-way
// conversation needs many tokens per hour.
const RATE_LIMITS = {
  token: [
    { name: "ip-minute", scope: "network", limiter: Ratelimit.slidingWindow(15, "60 s") },
    { name: "ip-day", scope: "network", limiter: Ratelimit.fixedWindow(400, "1 d") },
    { name: "app-day", scope: "app", limiter: Ratelimit.fixedWindow(1_000, "1 d") },
  ],
  translate: [
    { name: "ip-minute", scope: "network", limiter: Ratelimit.slidingWindow(60, "60 s") },
    { name: "ip-day", scope: "network", limiter: Ratelimit.fixedWindow(1_500, "1 d") },
    { name: "app-day", scope: "app", limiter: Ratelimit.fixedWindow(5_000, "1 d") },
  ],
} as const;

async function isWithinRateLimits(
  route: OpenAiRoute,
  network: string,
  store: { url: string; token: string },
): Promise<boolean> {
  const redis = new Redis({ ...store, retry: { retries: 1, backoff: () => 50 } });
  for (const { name, scope, limiter } of RATE_LIMITS[route]) {
    const ratelimit = new Ratelimit({
      redis,
      prefix: `rt:${route}:${name}`,
      limiter,
      ephemeralCache: false,
      timeout: RATE_LIMIT_TIMEOUT_MS,
    });
    const outcome = await ratelimit.limit(scope === "app" ? "all" : network);
    if (outcome.reason === "timeout") {
      // The library reports a timeout as success, which would fail open.
      throw new Error("rate limit store timed out");
    }
    if (!outcome.success) {
      return false;
    }
  }
  return true;
}

/** Throws an ApiError unless this request may spend OpenAI credit. */
export async function assertMayUseOpenAi(request: NextRequest, route: OpenAiRoute): Promise<void> {
  // Vercel builds always run with NODE_ENV=production; only `next dev` skips the guard.
  if (process.env.NODE_ENV === "development") {
    return;
  }

  const { TURNSTILE_SECRET_KEY: secret, KV_REST_API_URL: url, KV_REST_API_TOKEN: token } = serverEnv;
  if (!secret || !url || !token) {
    console.error("openai-guard: TURNSTILE_SECRET_KEY, KV_REST_API_URL or KV_REST_API_TOKEN is missing");
    throw new ApiError("GUARD_UNAVAILABLE", "現在ご利用いただけません");
  }

  const network = getClientNetwork(request);
  if (!isValidPass(request.cookies.get(PASS_COOKIE)?.value, secret, network)) {
    throw new ApiError("VERIFICATION_REQUIRED", "利用の確認が必要です");
  }

  let allowed: boolean;
  try {
    allowed = await isWithinRateLimits(route, network, { url, token });
  } catch (error) {
    console.error("openai-guard: rate limit check failed", error instanceof Error ? error.message : error);
    throw new ApiError("GUARD_UNAVAILABLE", "現在ご利用いただけません");
  }
  if (!allowed) {
    throw new ApiError("RATE_LIMITED", "利用回数の上限に達しました。時間をおいてお試しください");
  }
}
