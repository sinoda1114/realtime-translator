import { NextRequest } from "next/server";
import { z } from "zod";
import { ApiError } from "@/lib/api/errors";
import { jsonError, jsonSuccess } from "@/lib/api/responses";
import { serverEnv } from "@/lib/env";
import { getClientKey, getClientNetwork } from "@/lib/security/client-key";
import { checkRateLimit } from "@/lib/security/rate-limit";
import { isHumanToken } from "@/lib/security/siteverify";
import { issuePass, PASS_COOKIE, PASS_TTL_SECONDS } from "@/lib/security/visitor-pass";

const TURNSTILE_TOKEN_MAX_LENGTH = 2_048;
const RATE_LIMIT = 20;
const RATE_LIMIT_WINDOW_MS = 60_000;

const requestSchema = z.object({ token: z.string().min(1).max(TURNSTILE_TOKEN_MAX_LENGTH) });

export async function POST(request: NextRequest) {
  try {
    const secret = serverEnv.TURNSTILE_SECRET_KEY;
    if (!secret) {
      throw new ApiError("GUARD_UNAVAILABLE", "現在ご利用いただけません");
    }

    const ip = getClientKey(request);
    if (!checkRateLimit(`verify:${ip}`, RATE_LIMIT, RATE_LIMIT_WINDOW_MS).allowed) {
      throw new ApiError("RATE_LIMITED", "リクエストが多すぎます。しばらくしてから再試行してください");
    }

    const parsed = requestSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      throw new ApiError("INVALID_REQUEST", "入力内容が不正です");
    }

    if (!(await isHumanToken(secret, parsed.data.token, ip))) {
      throw new ApiError("VERIFICATION_FAILED", "利用の確認が取れませんでした。もう一度お試しください");
    }

    const response = jsonSuccess({ verified: true });
    response.cookies.set(PASS_COOKIE, issuePass(secret, getClientNetwork(request)), {
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      path: "/api",
      maxAge: PASS_TTL_SECONDS,
    });
    return response;
  } catch (error) {
    return jsonError(error);
  }
}
