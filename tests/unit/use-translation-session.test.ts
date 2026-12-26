import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { TranslationClientCallbacks } from "@/types/translation";

const LIMIT_MESSAGE = "利用回数の上限に達しました。時間をおいてお試しください";
const closeCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock("@/hooks/use-device-id", () => ({ useDeviceId: () => "device" }));
vi.mock("@/hooks/use-microphone", () => {
  const microphone = { requestMicrophone: async () => ({}) as MediaStream, releaseMicrophone: () => {} };
  return { useMicrophone: () => microphone };
});
vi.mock("@/hooks/use-silence-detector", () => {
  const detector = { start: () => {}, stop: () => {}, flush: () => {}, isSpeaking: false, currentRms: null };
  return { useSilenceDetector: () => detector };
});
vi.mock("@/lib/openai/realtime-client", () => ({
  RealtimeTranslationClient: class {
    constructor(private readonly callbacks: TranslationClientCallbacks) {}
    async connect() {
      this.callbacks.onStateChange("connected");
    }
    updateTargetLanguage() {
      this.callbacks.onError({ code: "REALTIME_API_ERROR", message: LIMIT_MESSAGE });
      this.callbacks.onStateChange("error");
    }
    async close() {
      closeCalls.count += 1;
      this.callbacks.onStateChange("disconnected");
    }
  },
}));

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_ENABLE_MOCK_TRANSLATION", "false");
  vi.stubGlobal("fetch", async () => Response.json({ data: { id: "c", clientSecret: "ek", mock: false } }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("a refused token during a language switch ends the session once and shows why", async () => {
  const { useTranslationSession } = await import("@/hooks/use-translation-session");
  const { result } = renderHook(() => useTranslationSession());
  await act(() => result.current.start());
  await waitFor(() => expect(result.current.state).toBe("listening"));

  await act(async () => result.current.setSourceLanguage("en"));

  expect(result.current.state).toBe("error");
  expect(result.current.errorMessage).toBe(LIMIT_MESSAGE);
  expect(closeCalls.count).toBe(1);
});
