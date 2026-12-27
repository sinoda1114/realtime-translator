import { afterEach, expect, test, vi } from "vitest";
import { translateText } from "@/lib/openai/translate-text";

const input = {
  text: "こんにちは",
  sourceLanguage: "ja",
  targetLanguage: "en",
  safetyIdentifier: "id",
} as const;

function stubResponse(body: unknown) {
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => Response.json(body));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const output = [{ content: [{ type: "output_text", text: "Hello" }] }];

afterEach(() => {
  vi.unstubAllGlobals();
});

test("asks for a translation without reasoning", async () => {
  const fetchMock = stubResponse({ status: "completed", output });

  await expect(translateText(input)).resolves.toBe("Hello");
  expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toMatchObject({
    model: "gpt-6-luna",
    reasoning: { effort: "none" },
  });
});

test("rejects a translation that was cut off", async () => {
  stubResponse({ status: "incomplete", output });

  await expect(translateText(input)).rejects.toThrow("cut off");
});
