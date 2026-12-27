import { clientEnv } from "@/lib/env";
import { requestTurnstileToken } from "@/lib/security/turnstile-widget";

const VERIFY_TIMEOUT_MS = 20_000;
const VERIFICATION_FAILED_MESSAGE = "利用の確認が取れませんでした。もう一度お試しください";

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string | null;
  /** Japanese text from the API; also a key for t(). */
  readonly userMessage: string | null;

  constructor(status: number, code: string | null, userMessage: string | null) {
    super(`request failed: ${status}${code ? ` ${code}` : ""}`);
    this.status = status;
    this.code = code;
    this.userMessage = userMessage;
  }
}

/** The text to show when the server refused the request, where a retry cannot help. */
export function refusalMessage(error: unknown): string | null {
  const refused =
    error instanceof ApiRequestError &&
    (error.code === "RATE_LIMITED" || error.code === "VERIFICATION_FAILED" || error.code === "GUARD_UNAVAILABLE");
  return refused ? error.userMessage : null;
}

async function post<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error?: { code?: string; message?: string } | null;
    } | null;
    throw new ApiRequestError(response.status, payload?.error?.code ?? null, payload?.error?.message ?? null);
  }
  return (await response.json()) as T;
}

async function obtainPass(): Promise<void> {
  const siteKey = clientEnv.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  if (!siteKey) {
    throw new ApiRequestError(503, "GUARD_UNAVAILABLE", "現在ご利用いただけません");
  }
  let token: string;
  try {
    token = await requestTurnstileToken(siteKey);
  } catch {
    throw new ApiRequestError(403, "VERIFICATION_FAILED", VERIFICATION_FAILED_MESSAGE);
  }
  await post("/api/verify", { token }, AbortSignal.timeout(VERIFY_TIMEOUT_MS));
}

let pendingPass: Promise<void> | null = null;

function ensurePass(): Promise<void> {
  pendingPass ??= obtainPass().finally(() => {
    pendingPass = null;
  });
  return pendingPass;
}

/**
 * POSTs to an API route that spends OpenAI credit. When the visitor pass is
 * missing, expired, or bound to another network, it verifies once and retries.
 */
export async function guardedPost<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  try {
    return await post<T>(url, body, signal);
  } catch (error) {
    if (!(error instanceof ApiRequestError) || error.code !== "VERIFICATION_REQUIRED") {
      throw error;
    }
  }
  await ensurePass();
  return post<T>(url, body, signal);
}
