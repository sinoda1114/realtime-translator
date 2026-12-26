import { NextRequest } from "next/server";
import { ApiError } from "@/lib/api/errors";
import { jsonError, jsonSuccess } from "@/lib/api/responses";
import { translateRequestSchema } from "@/lib/api/validation";
import { isOpenAiConfigured } from "@/lib/env";
import { translateText } from "@/lib/openai/translate-text";
import { hashDeviceId } from "@/lib/security/device-hash";
import { assertMayUseOpenAi } from "@/lib/security/openai-guard";

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null);
    const parsed = translateRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ApiError("INVALID_REQUEST", "入力内容が不正です");
    }

    if (!isOpenAiConfigured) {
      return jsonSuccess({ translatedText: `[mock] ${parsed.data.text}`, mock: true });
    }

    await assertMayUseOpenAi(request, "translate");

    const safetyIdentifier = hashDeviceId(parsed.data.deviceId);

    let translatedText: string;
    try {
      translatedText = await translateText({
        text: parsed.data.text,
        sourceLanguage: parsed.data.sourceLanguage,
        targetLanguage: parsed.data.targetLanguage,
        safetyIdentifier,
      });
    } catch {
      throw new ApiError("TRANSLATE_FAILED", "翻訳に失敗しました");
    }

    return jsonSuccess({ translatedText, mock: false });
  } catch (error) {
    return jsonError(error);
  }
}
