import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FinalizeReason } from "@/lib/audio/silence-detector";
import type { TranscriptionCommitResult, TranslationClientCallbacks } from "@/types/translation";

const fake = vi.hoisted(() => ({
  finalize: (() => {}) as (reason: FinalizeReason) => void,
  callbacks: null as TranslationClientCallbacks | null,
  connects: 0,
  languageSwitches: 0,
  releases: 0,
  grantMicrophone: Promise.resolve() as Promise<void>,
  translation: Promise.resolve("Hello") as Promise<string>,
}));

vi.mock("@/hooks/use-device-id", () => ({ useDeviceId: () => "device" }));
vi.mock("@/hooks/use-microphone", () => {
  const microphone = {
    requestMicrophone: () => fake.grantMicrophone.then(() => ({}) as MediaStream),
    releaseMicrophone: () => {
      fake.releases += 1;
    },
  };
  return { useMicrophone: () => microphone };
});
vi.mock("@/hooks/use-silence-detector", () => {
  const detector = {
    start: () => {},
    stop: () => {},
    flush: () => fake.finalize("flush"),
    isSpeaking: false,
    currentRms: null,
  };
  return {
    useSilenceDetector: (options: { onFinalize: (reason: FinalizeReason) => void }) => {
      fake.finalize = options.onFinalize;
      return detector;
    },
  };
});

class FakeClient {
  constructor(private readonly callbacks: TranslationClientCallbacks) {
    fake.callbacks = callbacks;
  }
  async connect() {
    fake.connects += 1;
    this.callbacks.onStateChange("connected");
  }
  updateTargetLanguage() {
    fake.languageSwitches += 1;
  }
  async close() {
    this.callbacks.onStateChange("disconnected");
  }
}
vi.mock("@/lib/openai/realtime-client", () => ({ RealtimeTranslationClient: FakeClient }));
vi.mock("@/lib/openai/transcription-client", () => ({
  RealtimeTranscriptionClient: class extends FakeClient {
    async commitUtterance(): Promise<TranscriptionCommitResult> {
      return { transcript: "こんにちは", source: "fallback" };
    }
  },
}));
vi.mock("@/lib/translation/translate-api", () => ({ requestTranslation: () => fake.translation }));

let requests: { method: string; url: string; body: Record<string, unknown> }[];

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_ENABLE_MOCK_TRANSLATION", "false");
  requests = [];
  Object.assign(fake, { connects: 0, languageSwitches: 0, releases: 0 });
  fake.grantMicrophone = Promise.resolve();
  fake.translation = Promise.resolve("Hello");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests.push({ method: init.method ?? "GET", url, body: JSON.parse(String(init.body)) });
    return Response.json({ data: { id: "c1", clientSecret: "ek", mock: false } });
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function renderSession(translationEngine: "v1" | "v2" = "v1") {
  const { useTranslationSession } = await import("@/hooks/use-translation-session");
  return renderHook(() => useTranslationSession({ translationEngine }));
}

async function startSession(translationEngine: "v1" | "v2" = "v1") {
  const view = await renderSession(translationEngine);
  await act(() => view.result.current.start());
  await waitFor(() => expect(view.result.current.state).toBe("listening"));
  return view;
}

const savedUtterances = () => requests.filter((r) => r.url === "/api/conversations/c1/utterances");
const endedConversations = () => requests.filter((r) => r.method === "PATCH" && r.url === "/api/conversations/c1");

test("v2 saves the last utterance when its translation arrives after stop, and stays stopped", async () => {
  let finishTranslation: (text: string) => void = () => {};
  fake.translation = new Promise((resolve) => {
    finishTranslation = resolve;
  });
  const { result } = await startSession("v2");

  await act(() => result.current.stop());
  expect(result.current.state).toBe("stopped");
  await act(async () => finishTranslation("Hello"));

  await waitFor(() => expect(savedUtterances()).toHaveLength(1));
  expect(savedUtterances()[0].body).toMatchObject({ sourceText: "こんにちは", translatedText: "Hello" });
  expect(result.current.state).toBe("stopped");
});

test("leaving the page while the microphone prompt is open never opens a session", async () => {
  let grant = () => {};
  fake.grantMicrophone = new Promise((resolve) => {
    grant = resolve;
  });
  const { result, unmount } = await renderSession();
  let starting: Promise<void> | undefined;
  await act(async () => {
    starting = result.current.start();
  });

  unmount();
  const releasesBeforeGrant = fake.releases;
  grant();
  await starting;

  expect(fake.connects).toBe(0);
  expect(requests).toHaveLength(0);
  expect(fake.releases).toBeGreaterThan(releasesBeforeGrant);
});

test("a session that ends in an error or by leaving the page is closed in the history", async () => {
  const failed = await startSession();
  await act(async () => fake.callbacks?.onError({ code: "REALTIME_API_ERROR", message: "x" }));
  expect(failed.result.current.state).toBe("error");
  expect(failed.result.current.errorMessage).toBe("x");
  expect(endedConversations()).toHaveLength(1);

  failed.unmount();
  expect(endedConversations()).toHaveLength(1);

  const left = await startSession();
  left.unmount();
  expect(endedConversations()).toHaveLength(2);
});

test("v1 keeps showing speech after the time cap, but drops late text after a pause", async () => {
  const { result } = await startSession();

  await act(async () => fake.finalize("cap"));
  await act(async () => fake.callbacks?.onSourceDelta("続き"));
  expect(result.current.sourceText).toBe("続き");

  await act(async () => fake.finalize("silence"));
  await act(async () => fake.callbacks?.onSourceDelta("遅れ"));
  expect(result.current.sourceText).toBe("");
});

test("choosing the language already in use does not reconnect", async () => {
  const { result } = await startSession();

  await act(async () => result.current.setSourceLanguage("ja"));
  expect(fake.languageSwitches).toBe(0);

  await act(async () => result.current.setSourceLanguage("en"));
  expect(fake.languageSwitches).toBe(1);
});
