const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const SITEVERIFY_TIMEOUT_MS = 10_000;

export async function isHumanToken(secret: string, token: string, ip: string): Promise<boolean> {
  try {
    const response = await fetch(SITEVERIFY_URL, {
      method: "POST",
      body: new URLSearchParams({ secret, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.error("siteverify: unexpected status", response.status);
      return false;
    }
    const result = (await response.json()) as { success?: unknown; "error-codes"?: unknown };
    if (result.success !== true) {
      console.warn("siteverify: rejected", result["error-codes"]);
      return false;
    }
    return true;
  } catch (error) {
    console.error("siteverify: request failed", error instanceof Error ? error.message : error);
    return false;
  }
}
