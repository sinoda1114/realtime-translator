import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const failure = (status: number, code: string, message = "") =>
  Response.json({ success: false, data: null, error: { code, message } }, { status });

function stubServer(options: { verifyFails?: boolean } = {}) {
  let hasPass = false;
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    calls.push(input);
    if (input === "/api/verify") {
      if (options.verifyFails) {
        return failure(403, "VERIFICATION_FAILED", "確認できません");
      }
      hasPass = true;
      return Response.json({ data: { verified: true } });
    }
    return hasPass ? Response.json({ data: "ok" }) : failure(403, "VERIFICATION_REQUIRED");
  });
  return calls;
}

function stubTurnstile(outcome: "pass" | "error") {
  const render = vi.fn((_slot: HTMLElement, options: Parameters<NonNullable<Window["turnstile"]>["render"]>[1]) => {
    queueMicrotask(() => (outcome === "pass" ? options.callback("token") : options["error-callback"]("110200")));
    return "widget";
  });
  window.turnstile = { render, remove: vi.fn() };
  return render;
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "site-key");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  delete window.turnstile;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("guardedPost", () => {
  test("verifies once, retries, and leaves no widget behind", async () => {
    const calls = stubServer();
    const render = stubTurnstile("pass");
    const { guardedPost } = await import("@/lib/api/guarded-post");

    expect(await guardedPost("/api/translate", {})).toEqual({ data: "ok" });
    expect(await guardedPost("/api/translate", {})).toEqual({ data: "ok" });

    expect(calls).toEqual(["/api/translate", "/api/verify", "/api/translate", "/api/translate"]);
    expect(render).toHaveBeenCalledTimes(1);
    expect(document.body.children).toHaveLength(0);
  });

  test("shares one verification between concurrent requests", async () => {
    stubServer();
    const render = stubTurnstile("pass");
    const { guardedPost } = await import("@/lib/api/guarded-post");

    await Promise.all([guardedPost("/api/translate", {}), guardedPost("/api/realtime/token", {})]);

    expect(render).toHaveBeenCalledTimes(1);
  });

  test("reports a message for the user when the widget fails, and can try again", async () => {
    stubServer();
    stubTurnstile("error");
    const { guardedPost } = await import("@/lib/api/guarded-post");

    await expect(guardedPost("/api/translate", {})).rejects.toMatchObject({
      code: "VERIFICATION_FAILED",
      userMessage: expect.stringContaining("利用の確認が取れませんでした"),
    });

    stubTurnstile("pass");
    expect(await guardedPost("/api/translate", {})).toEqual({ data: "ok" });
  });

  test("does not loop when the server refuses the token", async () => {
    const calls = stubServer({ verifyFails: true });
    stubTurnstile("pass");
    const { guardedPost } = await import("@/lib/api/guarded-post");

    await expect(guardedPost("/api/translate", {})).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
    expect(calls).toEqual(["/api/translate", "/api/verify"]);
  });

  test("gives up when the widget never answers, and can try again", async () => {
    vi.useFakeTimers();
    try {
      stubServer();
      window.turnstile = { render: () => "widget", remove: vi.fn() };
      const { guardedPost } = await import("@/lib/api/guarded-post");

      const outcome = expect(guardedPost("/api/translate", {})).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
      await vi.advanceTimersByTimeAsync(90_000);
      await outcome;
      expect(document.body.children).toHaveLength(0);

      stubTurnstile("pass");
      expect(await guardedPost("/api/translate", {})).toEqual({ data: "ok" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("gives up when the Turnstile script never loads", async () => {
    vi.useFakeTimers();
    try {
      stubServer();
      const { guardedPost } = await import("@/lib/api/guarded-post");

      const outcome = expect(guardedPost("/api/translate", {})).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
      await vi.advanceTimersByTimeAsync(15_000);
      await outcome;
      expect(document.head.querySelector("script")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not resend a request that was cancelled while verifying", async () => {
    const calls = stubServer();
    const cancel = new AbortController();
    window.turnstile = {
      render: (_slot, options) => {
        cancel.abort();
        queueMicrotask(() => options.callback("token"));
        return "widget";
      },
      remove: vi.fn(),
    };
    vi.stubGlobal(
      "fetch",
      ((inner) => async (input: string, init?: RequestInit) => {
        init?.signal?.throwIfAborted();
        return inner(input as never);
      })(globalThis.fetch as (input: string) => Promise<Response>),
    );
    const { guardedPost } = await import("@/lib/api/guarded-post");

    await expect(guardedPost("/api/translate", {}, cancel.signal)).rejects.toThrow();
    expect(calls).toEqual(["/api/translate", "/api/verify"]);
  });
});
