// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const STORE = "https://store.test";
const IP = "198.51.100.7";

const GUARD_ENV = {
  OPENAI_API_KEY: "sk-test",
  TURNSTILE_SECRET_KEY: "test-secret",
  KV_REST_API_URL: STORE,
  KV_REST_API_TOKEN: "test-store-token",
};

type Command = (string | number)[];

function stubNetwork(options: { human?: boolean; storeDown?: boolean; storeHangs?: boolean } = {}) {
  const openAiCalls: string[] = [];
  const openAiBodies: unknown[] = [];
  const counts = new Map<string, number>();
  const run = (command: Command) => {
    const keyCount = Number(command[2]);
    const key = String(command[3]);
    const limit = Number(command[3 + keyCount]);
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return keyCount === 2 ? [limit - count, limit] : [count, limit];
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === SITEVERIFY) {
      return Response.json({ success: options.human ?? true });
    }
    if (new URL(url).origin === STORE) {
      if (options.storeDown) {
        throw new TypeError("fetch failed");
      }
      if (options.storeHangs) {
        return new Promise<Response>(() => {});
      }
      const body = JSON.parse(String(init?.body)) as Command | Command[];
      return Array.isArray(body[0])
        ? Response.json((body as Command[]).map((command) => ({ result: run(command) })))
        : Response.json({ result: run(body as Command) });
    }
    openAiCalls.push(url);
    openAiBodies.push(JSON.parse(String(init?.body)));
    return url.endsWith("/responses")
      ? Response.json({ output_text: "Hello" })
      : Response.json({ value: "ek_test", expires_at: 1 });
  });
  return { openAiCalls, openAiBodies };
}

function post(path: string, body: unknown, { ip = IP, pass }: { ip?: string; pass?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", "x-real-ip": ip };
  if (pass) {
    headers.cookie = `rt_pass=${pass}`;
  }
  return new NextRequest(`https://app.test${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}

async function loadRoutes() {
  const [token, translate, verify] = await Promise.all([
    import("@/app/api/realtime/token/route"),
    import("@/app/api/translate/route"),
    import("@/app/api/verify/route"),
  ]);
  const requestToken = (options?: { ip?: string; pass?: string }) =>
    token.POST(post("/api/realtime/token", { targetLanguage: "en", deviceId: "d" }, options));
  const requestTranslate = (options?: { ip?: string; pass?: string }) =>
    translate.POST(
      post("/api/translate", { deviceId: "d", text: "やあ", sourceLanguage: "ja", targetLanguage: "en" }, options),
    );
  const requestVerify = (ip?: string) => verify.POST(post("/api/verify", { token: "turnstile-token" }, { ip }));
  const passFor = async (ip?: string) => {
    const pass = (await requestVerify(ip)).cookies.get("rt_pass")?.value;
    if (!pass) {
      throw new Error("no pass issued");
    }
    return pass;
  };
  return { requestToken, requestTranslate, requestVerify, passFor };
}

async function errorCode(response: Response): Promise<string | undefined> {
  return ((await response.json()) as { error: { code: string } | null }).error?.code;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-27T03:00:00Z"));
  for (const [key, value] of Object.entries(GUARD_ENV)) {
    vi.stubEnv(key, value);
  }
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("routes that spend OpenAI credit", () => {
  test("reject a visitor without a pass and never reach OpenAI", async () => {
    const { openAiCalls } = stubNetwork();
    const { requestToken, requestTranslate } = await loadRoutes();

    for (const response of [await requestToken(), await requestTranslate()]) {
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe("VERIFICATION_REQUIRED");
    }
    expect(openAiCalls).toEqual([]);
  });

  test("serve a verified visitor", async () => {
    const { openAiCalls } = stubNetwork();
    const { requestToken, requestTranslate, passFor } = await loadRoutes();
    const pass = await passFor();

    expect((await requestToken({ pass })).status).toBe(200);
    expect((await requestTranslate({ pass })).status).toBe(200);
    expect(openAiCalls).toHaveLength(2);
  });

  test.each(["TURNSTILE_SECRET_KEY", "KV_REST_API_URL", "KV_REST_API_TOKEN"])(
    "stay closed when %s is missing",
    async (name) => {
      vi.stubEnv(name, "");
      const { openAiCalls } = stubNetwork();
      const { requestToken, requestTranslate } = await loadRoutes();

      expect((await requestToken()).status).toBe(503);
      expect((await requestTranslate()).status).toBe(503);
      expect(openAiCalls).toEqual([]);
    },
  );

  test("stay closed when the rate limit store is down", async () => {
    const { openAiCalls } = stubNetwork({ storeDown: true });
    const { requestToken, passFor } = await loadRoutes();

    expect((await requestToken({ pass: await passFor() })).status).toBe(503);
    expect(openAiCalls).toEqual([]);
  });

  test("stay closed when the rate limit store never answers", async () => {
    const { openAiCalls } = stubNetwork({ storeHangs: true });
    const { requestToken, passFor } = await loadRoutes();

    expect((await requestToken({ pass: await passFor() })).status).toBe(503);
    expect(openAiCalls).toEqual([]);
  });

  test("reject an expired, tampered, or borrowed pass", async () => {
    const { openAiCalls } = stubNetwork();
    const { requestToken, passFor } = await loadRoutes();
    const pass = await passFor();
    const [expiresAt, signature] = pass.split(".");

    expect((await requestToken({ pass: `${Number(expiresAt) + 3600}.${signature}` })).status).toBe(403);
    expect((await requestToken({ pass, ip: "203.0.113.50" })).status).toBe(403);
    vi.setSystemTime(new Date("2026-12-27T05:00:01Z"));
    expect((await requestToken({ pass })).status).toBe(403);
    expect(openAiCalls).toEqual([]);
  });

  test("accept a pass from another address in the same IPv6 /64", async () => {
    stubNetwork();
    const { requestToken, passFor } = await loadRoutes();
    const pass = await passFor("2001:db8:1:2::1");

    expect((await requestToken({ pass, ip: "2001:db8:1:2:aaaa::9" })).status).toBe(200);
    expect((await requestToken({ pass, ip: "2001:db8:1:3::1" })).status).toBe(403);
  });

  test("stop one network after 15 tokens a minute without blocking others", async () => {
    const { openAiCalls } = stubNetwork();
    const { requestToken, passFor } = await loadRoutes();
    const pass = await passFor();

    for (let i = 0; i < 15; i += 1) {
      expect((await requestToken({ pass })).status).toBe(200);
    }
    const limited = await requestToken({ pass });
    expect(limited.status).toBe(429);
    expect(await errorCode(limited)).toBe("RATE_LIMITED");
    expect(openAiCalls).toHaveLength(15);

    const other = "203.0.113.50";
    expect((await requestToken({ pass: await passFor(other), ip: other })).status).toBe(200);
  });

  const DAILY_LIMITS = [
    { route: "requestToken", perNetwork: 400, perApp: 1_000 },
    { route: "requestTranslate", perNetwork: 1_500, perApp: 5_000 },
  ] as const;

  test.each(DAILY_LIMITS)("$route stops one network after $perNetwork calls a day", async ({ route, perNetwork }) => {
    const { openAiCalls } = stubNetwork();
    const routes = await loadRoutes();

    for (let i = 0; i < perNetwork; i += 1) {
      expect((await routes[route]({ pass: await routes.passFor() })).status).toBe(200);
      vi.setSystemTime(Date.now() + 10_000);
    }
    expect((await routes[route]({ pass: await routes.passFor() })).status).toBe(429);
    expect(openAiCalls).toHaveLength(perNetwork);
  });

  test.each(DAILY_LIMITS)("$route stops everyone after $perApp calls a day", async ({ route, perApp }) => {
    const { openAiCalls } = stubNetwork();
    const routes = await loadRoutes();

    for (let i = 0; i < perApp; i += 1) {
      const ip = `10.0.${Math.floor(i / 2_500)}.${Math.floor(i / 10) % 250}`;
      expect((await routes[route]({ pass: await routes.passFor(ip), ip })).status).toBe(200);
      vi.setSystemTime(Date.now() + 5_000);
    }
    const ip = "192.0.2.1";
    expect((await routes[route]({ pass: await routes.passFor(ip), ip })).status).toBe(429);
    expect(openAiCalls).toHaveLength(perApp);
  });

  test("mint OpenAI secrets that expire within 30 seconds", async () => {
    const { openAiBodies } = stubNetwork();
    const { requestToken, passFor } = await loadRoutes();
    await requestToken({ pass: await passFor() });

    expect(openAiBodies[0]).toMatchObject({ expires_after: { seconds: 30 } });
  });
});

describe("POST /api/verify", () => {
  test("issues an HttpOnly, Secure, SameSite=Strict pass scoped to the API", async () => {
    stubNetwork();
    const { requestVerify } = await loadRoutes();
    const response = await requestVerify();

    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie")?.toLowerCase() ?? "";
    for (const attribute of ["httponly", "secure", "samesite=strict", "path=/api", "max-age=7200"]) {
      expect(cookie).toContain(attribute);
    }
  });

  test("issues nothing when Cloudflare rejects the token", async () => {
    stubNetwork({ human: false });
    const { requestVerify } = await loadRoutes();
    const response = await requestVerify();

    expect(response.status).toBe(403);
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});
