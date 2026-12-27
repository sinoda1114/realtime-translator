"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiRequestError, guardedPost, refusalMessage } from "@/lib/api/guarded-post";
import { getTargetLanguage } from "@/lib/translation/direction";
import { formatAutoDetectNotice, t } from "@/lib/i18n/translate";
import { appendCompletedUtterance } from "@/lib/translation/completed-utterances";
import { isTranslationDeltaTooFarAhead } from "@/lib/translation/delta-lead-guard";
import {
  createAutoDetectState,
  detectLanguage,
  updateAutoDetectState,
  type AutoDetectState,
} from "@/lib/translation/language-detector";
import { MockTranslationClient } from "@/lib/translation/mock-translation-client";
import { RealtimeTranslationClient } from "@/lib/openai/realtime-client";
import { RealtimeTranscriptionClient } from "@/lib/openai/transcription-client";
import { createV2FinalizeHandler } from "@/lib/translation/finalize-v2";
import { requestTranslation } from "@/lib/translation/translate-api";
import {
  getTranscriptBufferCompleteness,
  snapshotTranscriptBuffer,
} from "@/lib/translation/transcript-buffer";
import { clientEnv } from "@/lib/env";
import { logger } from "@/lib/logger";
import type { FinalizeReason } from "@/lib/audio/silence-detector";
import { useDeviceId } from "@/hooks/use-device-id";
import { useMicrophone } from "@/hooks/use-microphone";
import { useSilenceDetector } from "@/hooks/use-silence-detector";
import { useTranscriptBuffer } from "@/hooks/use-transcript-buffer";
import type {
  CompletedUtterance,
  RealtimeConnectionState,
  SourceLanguage,
  TargetLanguage,
  TranslationClient,
  TranslationSessionState,
} from "@/types/translation";
import type { TranslationEngine, UiLanguage } from "@/types/settings";

const DEFAULT_SILENCE_DURATION_MS = 900;
// The realtime API has no turn/utterance concept of its own — it's a single
// continuous stream, and translation output can outrun the source transcript
// (see docs: "translation output and source transcripts may arrive at
// different speeds"). elapsed_ms is a coarse (~200ms-granularity) timing hint
// with no per-utterance id, so this can only be an approximate safety valve,
// not a precise fix: if a translation delta claims to be far ahead of the
// most recent source delta, it's more likely bleeding in from content we
// haven't transcribed yet than genuine simultaneous-interpretation lead.
const TRANSLATION_LEAD_LIMIT_MS = 3000;

export interface UseTranslationSessionOptions {
  silenceDurationMs?: number;
  autoDetectDefault?: boolean;
  uiLanguage?: UiLanguage;
  translationEngine?: TranslationEngine;
}

export interface UseTranslationSessionResult {
  state: TranslationSessionState;
  sourceLanguage: SourceLanguage;
  targetLanguage: TargetLanguage;
  autoDetect: boolean;
  isSpeaking: boolean;
  sourceText: string;
  translatedText: string;
  completedUtterances: CompletedUtterance[];
  errorMessage: string | null;
  autoDetectNotice: string | null;
  isMockMode: boolean;
  currentRms: number | null;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  setSourceLanguage: (language: SourceLanguage) => void;
  setAutoDetect: (value: boolean) => void;
}

function mapPermissionError(error: unknown): string {
  if (error instanceof DOMException && error.name === "NotAllowedError") {
    return "マイクの利用が許可されていません";
  }
  return "マイクを利用できません";
}

async function postJson(url: string, body: unknown, extraHeaders?: Record<string, string>) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`request failed: ${response.status}`);
  }
  return response.json();
}

// Best effort: the end time only affects how the history shows the session.
function endConversation(conversationId: string, deviceId: string): Promise<unknown> {
  return fetch(`/api/conversations/${conversationId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "x-device-id": deviceId },
    body: JSON.stringify({ endedAt: Date.now() }),
    keepalive: true, // also sent while the page is being left
  }).catch(() => {});
}

export function useTranslationSession(
  options: UseTranslationSessionOptions = {},
): UseTranslationSessionResult {
  const silenceDurationMs = options.silenceDurationMs ?? DEFAULT_SILENCE_DURATION_MS;
  const uiLanguage: UiLanguage = options.uiLanguage ?? "ja";
  const [state, setState] = useState<TranslationSessionState>("idle");
  const [sourceLanguage, setSourceLanguageState] = useState<SourceLanguage>("ja");
  const [autoDetect, setAutoDetect] = useState(options.autoDetectDefault ?? false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [autoDetectNotice, setAutoDetectNotice] = useState<string | null>(null);
  const [isMockSession, setIsMockSession] = useState(clientEnv.NEXT_PUBLIC_ENABLE_MOCK_TRANSLATION);
  const [completedUtterances, setCompletedUtterances] = useState<CompletedUtterance[]>([]);

  const deviceId = useDeviceId();
  const { requestMicrophone, releaseMicrophone } = useMicrophone();
  const { buffer, appendSource, appendTranslation, reset } = useTranscriptBuffer();

  const clientRef = useRef<TranslationClient | null>(null);
  const conversationIdRef = useRef<string | null>(null);
  const sessionStartedAtRef = useRef<number>(0);
  const utteranceStartedAtRef = useRef<number | null>(null);
  const bufferRef = useRef(buffer);
  const sourceLanguageRef = useRef(sourceLanguage);
  const deviceIdRef = useRef(deviceId);
  const stateRef = useRef(state);
  const uiLanguageRef = useRef(uiLanguage);
  const autoDetectStateRef = useRef<AutoDetectState>(createAutoDetectState());
  const noticeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The realtime API keeps streaming transcript/translation deltas for the
  // audio it already received even after we've locally finalized on silence
  // and reset the buffer — there's no ack tying a delta to "the utterance
  // that just ended" vs "the next one". Without this guard, those late
  // deltas land in the freshly-reset buffer and get shown as if they belong
  // to whatever is spoken next, producing translations that don't match the
  // visible original text. Deltas are dropped from the moment we finalize
  // until the silence detector confirms a new utterance has actually begun.
  //
  // Known limitations (no per-utterance id/generation from the API to do
  // this precisely):
  // - A delta legitimately belonging to the utterance that just finalized
  //   can arrive after the drop window opens and gets discarded, not
  //   appended to the completed entry. Trades completeness for correctness
  //   of what's on screen — silently swallowing a mismatched translation
  //   was judged worse than occasionally trimming a trailing word.
  // - If the API's delay outlasts the silence gap, a stale delta arriving
  //   just after onSpeechStart re-opens the gate can still leak through.
  //   This isn't fully closable without a response/item id to match deltas
  //   against; treat as a residual risk, not a guarantee.
  const acceptDeltasRef = useRef(true);
  // Tracks the elapsed_ms of the most recent accepted source delta, so a
  // translation delta that's suspiciously far ahead can be held back — see
  // TRANSLATION_LEAD_LIMIT_MS above for why this is approximate.
  const lastSourceElapsedMsRef = useRef<number | null>(null);
  // Whether a source delta has been accepted for the current utterance yet,
  // tracked independently of elapsed_ms. elapsed_ms is optional on the wire
  // type — if it's ever absent (a future API change, a different client
  // implementation), lastSourceElapsedMsRef would stay null forever, and
  // gating solely on "is it null" would silently drop every translation
  // delta even though the original text is right there on screen. This flag
  // is what "have we seen a source delta at all" actually means; the
  // elapsed_ms comparison is an additional, best-effort check layered on
  // top only when timing data is actually available on both sides.
  const hasSourceDeltaRef = useRef(false);
  // start() can still be waiting for the microphone or a token when the page
  // is left; it must not open a session that nothing on screen can stop.
  const isUnmountedRef = useRef(false);
  // Set synchronously the moment stop() begins, before any await. The
  // "stopping" session state can't serve this purpose: setState is async, so
  // stateRef still holds the previous value during the same tick that stop()
  // flushes the silence detector and tears the client down — exactly the
  // window where the final utterance's commit fails and must not be
  // reported as an error.
  const isStoppingRef = useRef(false);
  // Aborted when the next session starts, not on stop: the last utterance is
  // still translated and saved after stop, but must not land in a new session.
  const sessionAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    bufferRef.current = buffer;
    sourceLanguageRef.current = sourceLanguage;
    deviceIdRef.current = deviceId;
    stateRef.current = state;
    uiLanguageRef.current = uiLanguage;
  });

  useEffect(() => {
    // useLocalSettings starts with a default (false) and only picks up the
    // real stored value after mount, so the useState initializer above
    // captures a stale default. Re-sync while idle so a saved "on" default
    // actually takes effect; never touch it mid-session.
    if (state === "idle" || state === "stopped" || state === "error") {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setAutoDetect(options.autoDetectDefault ?? false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.autoDetectDefault]);

  useEffect(() => {
    // Error/notice text is localized at the moment it's produced; if the UI
    // language changes while one is showing, clear it rather than leave a
    // stale-language message on screen.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setErrorMessage(null);
    setAutoDetectNotice(null);
  }, [uiLanguage]);

  const targetLanguage = getTargetLanguage(sourceLanguage);

  const closeConversation = useCallback(() => {
    const conversationId = conversationIdRef.current;
    conversationIdRef.current = null;
    if (conversationId && deviceIdRef.current) {
      void endConversation(conversationId, deviceIdRef.current);
    }
  }, []);

  const handleFinalizeV1 = useCallback((reason: FinalizeReason) => {
    const snapshot = snapshotTranscriptBuffer(bufferRef.current);
    const utteranceStartedAt = utteranceStartedAtRef.current;
    reset();
    utteranceStartedAtRef.current = null;
    // After a cap the speaker is still talking, and on a device whose volume
    // never registers as speech nothing would open the gate again.
    acceptDeltasRef.current = reason === "cap";
    lastSourceElapsedMsRef.current = null;
    hasSourceDeltaRef.current = false;

    const completeness = getTranscriptBufferCompleteness(snapshot);
    if (completeness === "empty") {
      setState((current) => (current === "speaking" ? "listening" : current));
      return;
    }
    if (completeness === "partial") {
      setErrorMessage(t(uiLanguageRef.current, "原文または翻訳が途中で終了しました"));
      setState((current) => (current === "speaking" ? "listening" : current));
      return;
    }

    // Surface the finished exchange in the on-screen log immediately — this
    // must not depend on the DB save below succeeding, since the whole point
    // is that both speakers can keep reading past turns without leaving the
    // live session.
    setCompletedUtterances((current) =>
      appendCompletedUtterance(current, {
        id: crypto.randomUUID(),
        sourceLanguage: sourceLanguageRef.current,
        sourceText: snapshot.sourceText,
        translatedText: snapshot.translatedText,
      }),
    );

    const conversationId = conversationIdRef.current;
    const currentDeviceId = deviceIdRef.current;
    if (!conversationId || !currentDeviceId) {
      setState((current) => (current === "speaking" ? "listening" : current));
      return;
    }

    setState("finalizing");
    const now = Date.now();
    const startedAtMs = utteranceStartedAt ?? now - 1;
    const startedOffsetMs = Math.max(0, startedAtMs - sessionStartedAtRef.current);
    const endedOffsetMs = Math.max(startedOffsetMs, now - sessionStartedAtRef.current);

    setState("saving");
    void postJson(`/api/conversations/${conversationId}/utterances`, {
      deviceId: currentDeviceId,
      sourceLanguage: sourceLanguageRef.current,
      targetLanguage: getTargetLanguage(sourceLanguageRef.current),
      sourceText: snapshot.sourceText,
      translatedText: snapshot.translatedText,
      startedOffsetMs,
      endedOffsetMs,
    })
      .catch(() => {
        setErrorMessage(t(uiLanguageRef.current, "履歴を保存できませんでした"));
      })
      .finally(() => {
        setState((current) => (current === "saving" || current === "finalizing" ? "listening" : current));
      });
  }, [reset]);

  // v2: the transcription client owns pairing source text to its
  // authoritative transcript (via item_id), so finalize here just clears the
  // live buffer and delegates to createV2FinalizeHandler for the
  // commit -> translate -> display/save sequence. Fire-and-forget from the
  // dispatcher below so a new utterance can start streaming immediately
  // while the previous one's translation is still in flight.
  const endWithErrorRef = useRef<(error: { message: string }) => void>(() => {});
  const handleFinalizeV2 = useCallback(async () => {
    const client = clientRef.current;
    if (!client?.commitUtterance) {
      // Diagnostic: if the client is already gone (torn down) when the
      // silence detector finalizes, the whole v2 flow is skipped silently and
      // no other log fires — which reads identically to "finalize never ran"
      // when reading the on-screen diagnostics.
      logger.warn("v2_finalize.skipped_no_client", {});
      return;
    }
    logger.info("v2_finalize.started", {});

    // Captured now: on stop, the last translation arrives after the session
    // has already let go of its conversation.
    const conversationId = conversationIdRef.current;
    const utteranceStartedAt = utteranceStartedAtRef.current;
    utteranceStartedAtRef.current = null;
    reset();

    const signal = sessionAbortRef.current?.signal;
    const finalize = createV2FinalizeHandler({
      commitUtterance: () => client.commitUtterance!(),
      translate: (text, sourceLang, targetLang) =>
        requestTranslation({
          text,
          sourceLanguage: sourceLang,
          targetLanguage: targetLang,
          deviceId: deviceIdRef.current ?? "",
          signal,
        }).catch((error: unknown) => {
          // Every later utterance would be refused too, so don't keep the
          // microphone and the paid transcription connection open.
          const refusal = refusalMessage(error instanceof Error ? error.cause : null);
          if (refusal && clientRef.current === client) {
            endWithErrorRef.current({ message: refusal });
          }
          throw error;
        }),
      getSourceLanguage: () => sourceLanguageRef.current,
      appendCompleted: (utterance) =>
        setCompletedUtterances((current) => appendCompletedUtterance(current, utterance)),
      saveUtterance: async ({ sourceLanguage: savedSourceLang, targetLanguage: savedTargetLang, sourceText, translatedText }) => {
        const currentDeviceId = deviceIdRef.current;
        if (!conversationId || !currentDeviceId) {
          return;
        }
        const now = Date.now();
        const startedAtMs = utteranceStartedAt ?? now - 1;
        const startedOffsetMs = Math.max(0, startedAtMs - sessionStartedAtRef.current);
        const endedOffsetMs = Math.max(startedOffsetMs, now - sessionStartedAtRef.current);
        await postJson(`/api/conversations/${conversationId}/utterances`, {
          deviceId: currentDeviceId,
          sourceLanguage: savedSourceLang,
          targetLanguage: savedTargetLang,
          sourceText,
          translatedText,
          startedOffsetMs,
          endedOffsetMs,
        });
      },
      isSessionActive: () => !isStoppingRef.current && clientRef.current !== null,
      onError: (messageKey) => {
        // stop() deliberately flushes the silence detector to finalize the
        // last utterance, then immediately tears the client down — so the
        // in-flight commit for that utterance fails by design, and the
        // finalize handler's retry (1.5s later) fails again against an
        // already-closed client. Reporting that as an error surfaced
        // "発話の確定に失敗しました" on a stopped session, which reads as a
        // bug to the user when it's just the normal consequence of pressing
        // stop. Suppress errors from a finalize whose session is no longer
        // running; a genuine mid-session failure still reports normally.
        if (isStoppingRef.current || clientRef.current === null) {
          return;
        }
        setErrorMessage(t(uiLanguageRef.current, messageKey));
      },
      setPhase: (phase) => {
        if (phase === "finalizing") {
          setState((current) => (current === "speaking" ? "finalizing" : current));
        } else if (phase === "saving") {
          // Only from a live session: a late save must not revive a stopped one.
          setState((current) => (current === "listening" || current === "finalizing" ? "saving" : current));
        } else {
          setState((current) => (current === "saving" || current === "finalizing" ? "listening" : current));
        }
      },
    });

    await finalize();
  }, [reset]);

  // Dispatches to the v2 flow when the connected client supports it
  // (capability check, not an engine-option check — MockTranslationClient
  // never implements commitUtterance, so mock mode always takes the v1 path
  // below regardless of the translationEngine setting).
  const handleFinalize = useCallback((reason: FinalizeReason) => {
    if (clientRef.current?.commitUtterance) {
      void handleFinalizeV2();
      return;
    }
    handleFinalizeV1(reason);
  }, [handleFinalizeV1, handleFinalizeV2]);

  const silenceDetector = useSilenceDetector({
    silenceDurationMs,
    onSpeechStart: () => {
      acceptDeltasRef.current = true;
      lastSourceElapsedMsRef.current = null;
      hasSourceDeltaRef.current = false;
      utteranceStartedAtRef.current = Date.now();
      setState("speaking");
    },
    onFinalize: handleFinalize,
    onError: (message) => {
      setErrorMessage(t(uiLanguageRef.current, message));
    },
  });

  const teardown = useCallback(async () => {
    silenceDetector.stop();
    // Cleared first: close() reports "disconnected" synchronously, and the
    // handler would otherwise treat it as a dropped connection.
    const client = clientRef.current;
    clientRef.current = null;
    await client?.close();
    releaseMicrophone();
  }, [releaseMicrophone, silenceDetector]);

  const start = useCallback(async () => {
    if (state !== "idle" && state !== "stopped" && state !== "error") {
      return;
    }
    if (!deviceId) {
      setErrorMessage(t(uiLanguageRef.current, "端末IDを準備中です。もう一度お試しください"));
      return;
    }

    // Defensively release any client/mic left over from a previous failed
    // attempt (e.g. retrying after an "error" state) before acquiring fresh ones.
    await teardown();
    sessionAbortRef.current?.abort();
    sessionAbortRef.current = new AbortController();

    setErrorMessage(null);
    setState("requesting_permission");
    reset();
    setCompletedUtterances([]);
    acceptDeltasRef.current = true;
    lastSourceElapsedMsRef.current = null;
    hasSourceDeltaRef.current = false;
    // Cleared here (not at the end of stop()) so a finalize still in flight
    // from the previous session — its retry can outlive stop() by ~1.5s —
    // stays suppressed right up until a new session actually begins.
    isStoppingRef.current = false;

    let stream: MediaStream;
    try {
      stream = await requestMicrophone();
    } catch (error: unknown) {
      setErrorMessage(t(uiLanguageRef.current, mapPermissionError(error)));
      setState("error");
      return;
    }
    if (isUnmountedRef.current) {
      releaseMicrophone();
      return;
    }

    setState("connecting");
    sessionStartedAtRef.current = Date.now();

    try {
      const created = await postJson("/api/conversations", {
        deviceId,
        mode: autoDetect ? "auto" : "manual",
      });
      conversationIdRef.current = (created as { data: { id: string } }).data.id;
    } catch {
      conversationIdRef.current = null;
      setErrorMessage(t(uiLanguageRef.current, "履歴を保存できませんでした"));
    }

    const translationEngine = options.translationEngine ?? "v1";
    const forceMock = clientEnv.NEXT_PUBLIC_ENABLE_MOCK_TRANSLATION;
    let clientSecret = "mock";
    let useMockClient = forceMock;

    if (!forceMock) {
      try {
        const tokenResult = (await guardedPost("/api/realtime/token", {
          targetLanguage,
          deviceId,
          engine: translationEngine,
        })) as { data: { clientSecret: string | null; mock: boolean } };
        useMockClient = tokenResult.data.mock;
        clientSecret = tokenResult.data.clientSecret ?? "mock";
      } catch (error: unknown) {
        const message = error instanceof ApiRequestError ? error.userMessage : null;
        setErrorMessage(t(uiLanguageRef.current, message ?? "翻訳セッションを開始できません"));
        setState("error");
        releaseMicrophone();
        return;
      }
    }

    if (isUnmountedRef.current) {
      closeConversation();
      releaseMicrophone();
      return;
    }

    setIsMockSession(useMockClient);

    const callbacks = {
      onSourceDelta: (delta: string, elapsedMs?: number) => {
        if (!acceptDeltasRef.current) {
          return;
        }
        hasSourceDeltaRef.current = true;
        // Clear (not just "leave stale") when this particular delta had no
        // elapsed_ms — otherwise a later source delta lacking the field
        // would leave an old timestamp in place, and a translation delta
        // for that newer content could be wrongly judged "too far ahead" of
        // stale timing data instead of skipping the lead-time check.
        lastSourceElapsedMsRef.current = typeof elapsedMs === "number" ? elapsedMs : null;
        appendSource(delta);
      },
      onTranslationDelta: (delta: string, elapsedMs?: number) => {
        if (!acceptDeltasRef.current) {
          return;
        }
        if (!hasSourceDeltaRef.current) {
          // Nothing has been transcribed for the current utterance yet, so
          // a translation delta arriving now can't legitimately be
          // translating anything on screen — it can only be stale content
          // from whatever utterance just finalized. Without this, the brief
          // window between onSpeechStart resetting the ref and the first
          // source delta actually arriving would let exactly the leak this
          // guard exists to prevent slip through. Deliberately independent
          // of elapsed_ms — that field is optional on the wire, and gating
          // on "is the timestamp null" here would drop every translation
          // whenever elapsed_ms happens to be absent even though the source
          // text is right there on screen.
          return;
        }
        if (
          isTranslationDeltaTooFarAhead(
            lastSourceElapsedMsRef.current,
            elapsedMs,
            TRANSLATION_LEAD_LIMIT_MS,
          )
        ) {
          // The translation claims to be far ahead of what we've actually
          // transcribed so far — more likely leaking in content from speech
          // we haven't caught up to yet than genuine lead. Drop it rather
          // than show a translation with no matching original text.
          return;
        }
        appendTranslation(delta);
      },
      onStateChange: (connectionState: RealtimeConnectionState) => {
        if (connectionState === "connected" && !isStoppingRef.current) {
          // Also guarded: teardown() stops the silence detector and releases
          // the mic, so a "connected" arriving after stop() began would
          // restart the detector on a stream about to be released and put a
          // stopped session back into "listening". The clients do check
          // their own isClosing before emitting this, but that flag is only
          // set once teardown() actually calls close() — this covers the
          // window between stop() starting and that call.
          setState("listening");
          silenceDetector.start(stream);
        } else if (connectionState === "reconnecting" && !isStoppingRef.current) {
          // v2 only: the WebRTC connection dropped mid-session and the
          // client is retrying with a fresh token before giving up. Distinct
          // from "disconnected", which is the final, no-more-retries state.
          setState("reconnecting");
        } else if (connectionState === "disconnected" && !isStoppingRef.current && clientRef.current) {
          // Guarded on isStoppingRef, NOT on stateRef.current !== "stopping":
          // stop() does setState("stopping") and then immediately awaits
          // teardown(), which closes the client and synchronously emits
          // "disconnected". setState is async, so stateRef is still holding
          // the pre-stop value at that moment and the old guard never fired
          // — every stop surfaced "接続が切れました", flipped the session to
          // "error", and re-entered teardown(). Same class of bug as the
          // commit-error suppression below; isStoppingRef is set
          // synchronously at the top of stop() precisely for this.
          setErrorMessage(t(uiLanguageRef.current, "接続が切れました"));
          setState("error");
          void teardown();
        }
      },
      onError: (error: { message: string }) => {
        if (isStoppingRef.current) {
          // Same reasoning as the "disconnected" branch above: tearing the
          // client down on stop can surface a client-level error that is
          // just the expected consequence of stopping.
          return;
        }
        setErrorMessage(t(uiLanguageRef.current, error.message));
        setState("error");
        void teardown();
      },
    };

    endWithErrorRef.current = callbacks.onError;

    const client = useMockClient
      ? new MockTranslationClient(callbacks)
      : translationEngine === "v2"
        ? new RealtimeTranscriptionClient(callbacks)
        : new RealtimeTranslationClient(callbacks);

    clientRef.current = client;

    // Ignored by the mock client. v2 uses this to reconnect after a dropped
    // connection (targetLanguage is irrelevant there — v2's session is
    // transcription-only). v1 uses it to reconnect with a brand-new session
    // whenever the user switches translation direction (targetLanguage IS
    // the point there — see RealtimeTranslationClient.updateTargetLanguage).
    // Either way, the initial clientSecret expires within seconds, so a
    // later connection needs a new one.
    const refreshClientSecret = async (forTargetLanguage: TargetLanguage): Promise<string> => {
      const tokenResult = (await guardedPost("/api/realtime/token", {
        targetLanguage: forTargetLanguage,
        deviceId,
        engine: translationEngine,
      })) as { data: { clientSecret: string | null; mock: boolean } };
      return tokenResult.data.clientSecret ?? "mock";
    };

    await client.connect({
      clientSecret,
      stream,
      targetLanguage,
      refreshClientSecret,
    });
  }, [
    appendSource,
    appendTranslation,
    autoDetect,
    closeConversation,
    deviceId,
    options.translationEngine,
    releaseMicrophone,
    reset,
    requestMicrophone,
    silenceDetector,
    teardown,
    state,
    targetLanguage,
  ]);

  const stop = useCallback(async () => {
    if (state === "idle" || state === "stopped") {
      return;
    }
    // Before flush(), which synchronously kicks off the final utterance's
    // finalize — that commit is expected to fail once teardown() closes the
    // client below, and must not surface as an error.
    isStoppingRef.current = true;
    setState("stopping");
    silenceDetector.flush();
    await teardown();

    const conversationId = conversationIdRef.current;
    if (conversationId && deviceId) {
      await endConversation(conversationId, deviceId);
    }
    conversationIdRef.current = null;

    setState("stopped");
  }, [deviceId, silenceDetector, state, teardown]);

  const switchLanguage = useCallback(
    (language: SourceLanguage) => {
      if (language === sourceLanguageRef.current) {
        return; // v1 would reconnect, with a new paid session, for nothing
      }
      setSourceLanguageState(language);
      // Finalize (and save) any in-progress utterance using the current
      // buffer *before* clearing it, per spec: "切り替え前に現在の発話を確定する".
      silenceDetector.flush();
      reset();
      clientRef.current?.updateTargetLanguage(getTargetLanguage(language));
    },
    [reset, silenceDetector],
  );

  const setSourceLanguage = useCallback(
    (language: SourceLanguage) => {
      setAutoDetect(false);
      switchLanguage(language);
    },
    [switchLanguage],
  );

  useEffect(() => {
    if (!autoDetect) {
      autoDetectStateRef.current = createAutoDetectState();
      return;
    }

    const detection = detectLanguage(buffer.sourceText);
    const result = updateAutoDetectState(autoDetectStateRef.current, detection);
    autoDetectStateRef.current = result.state;

    if (result.confirmed && result.confirmed !== sourceLanguageRef.current) {
      const fromLanguage = sourceLanguageRef.current;
      const toLanguage = result.confirmed;
      switchLanguage(toLanguage);
      setAutoDetectNotice(formatAutoDetectNotice(uiLanguageRef.current, fromLanguage, toLanguage));
      if (noticeTimeoutRef.current) {
        clearTimeout(noticeTimeoutRef.current);
      }
      noticeTimeoutRef.current = setTimeout(() => setAutoDetectNotice(null), 4000);
    }
  }, [autoDetect, buffer.sourceText, switchLanguage]);

  useEffect(() => {
    return () => {
      if (noticeTimeoutRef.current) {
        clearTimeout(noticeTimeoutRef.current);
      }
    };
  }, []);

  const teardownRef = useRef(teardown);
  useEffect(() => {
    teardownRef.current = teardown;
  });

  useEffect(() => {
    if (state === "error") {
      closeConversation();
    }
  }, [state, closeConversation]);

  useEffect(() => {
    isUnmountedRef.current = false;
    return () => {
      isUnmountedRef.current = true;
      closeConversation();
      void teardownRef.current();
    };
  }, [closeConversation]);

  return {
    state,
    sourceLanguage,
    targetLanguage,
    autoDetect,
    isSpeaking: silenceDetector.isSpeaking,
    sourceText: buffer.sourceText,
    translatedText: buffer.translatedText,
    completedUtterances,
    errorMessage,
    autoDetectNotice,
    isMockMode: isMockSession,
    currentRms: silenceDetector.currentRms,
    start,
    stop,
    setSourceLanguage,
    setAutoDetect,
  };
}
