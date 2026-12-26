const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

interface TurnstileOptions {
  sitekey: string;
  appearance: "interaction-only";
  callback: (token: string) => void;
  "error-callback": (code?: string) => boolean;
  "expired-callback": () => void;
  "timeout-callback": () => void;
}

interface TurnstileApi {
  render: (container: HTMLElement, options: TurnstileOptions) => string | null | undefined;
  remove: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let loading: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) {
    return Promise.resolve(window.turnstile);
  }
  loading ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    const fail = () => {
      script.remove();
      loading = null;
      reject(new Error("Turnstile did not load"));
    };
    script.src = SCRIPT_URL;
    script.async = true;
    script.addEventListener("load", () => (window.turnstile ? resolve(window.turnstile) : fail()));
    script.addEventListener("error", fail);
    document.head.append(script);
  });
  return loading;
}

/** Resolves with a single-use Turnstile token. The widget is visible only if Cloudflare asks for a click. */
export async function requestTurnstileToken(siteKey: string): Promise<string> {
  const api = await loadTurnstile();
  // Attached to <body> because the translator's control panel collapses mid-session.
  const slot = document.createElement("div");
  slot.className = "fixed inset-x-0 bottom-6 z-50 flex justify-center";
  document.body.append(slot);

  let widgetId: string | null | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      const fail = (reason: string) => reject(new Error(`Turnstile failed: ${reason}`));
      widgetId = api.render(slot, {
        sitekey: siteKey,
        appearance: "interaction-only",
        callback: resolve,
        "error-callback": (code) => {
          console.error("turnstile: widget error", code);
          fail(code ?? "error");
          return true;
        },
        "expired-callback": () => fail("expired"),
        "timeout-callback": () => fail("timeout"),
      });
      if (!widgetId) {
        fail("not rendered");
      }
    });
  } finally {
    if (widgetId) {
      api.remove(widgetId);
    }
    slot.remove();
  }
}
