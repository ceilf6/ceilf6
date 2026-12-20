/**
 * Cross-tab & tab-refocus unlock notification helper for `/creation/online/<slug>`
 * and `/creation/harness-study`.
 *
 * Security invariant: broadcasts carry ONLY `{ slug }` and NEVER include passcodes,
 * cookies, tokens, or confidential payloads. Receivers always re-verify unlock
 * authority by querying the backend over same-origin authenticated HTTP.
 */

const CHANNEL_NAME = "wjh_creation_unlock_v1";
const STORAGE_PING_KEY = "wjh_creation_unlock_ping";
const CUSTOM_EVENT_NAME = "wjh:creation-unlocked";
const DEDUPE_WINDOW_MS = 150;

export function notifyCreationSessionUnlocked(slug: string): void {
  const normalized = slug.trim();
  if (!normalized || typeof window === "undefined") return;

  if (typeof BroadcastChannel === "function") {
    try {
      const bc = new BroadcastChannel(CHANNEL_NAME);
      bc.postMessage({ type: "unlocked", slug: normalized });
      bc.close();
    } catch {
      // Ignore environments where BroadcastChannel construction is restricted.
    }
  }

  try {
    window.localStorage.setItem(
      STORAGE_PING_KEY,
      JSON.stringify({
        slug: normalized,
        ts: Date.now(),
        nonce: Math.random(),
      }),
    );
  } catch {
    // Ignore private-browsing / storage quota restrictions.
  }

  try {
    window.dispatchEvent(
      new CustomEvent(CUSTOM_EVENT_NAME, { detail: { slug: normalized } }),
    );
  } catch {
    // Ignore synthetic event errors.
  }
}

export function subscribeCreationSessionUnlock(
  slug: string,
  onShouldRevalidate: () => void,
): () => void {
  const normalized = slug.trim();
  if (!normalized || typeof window === "undefined") {
    return () => {};
  }

  let lastTriggerAt = 0;
  const fire = () => {
    const now = Date.now();
    if (now - lastTriggerAt < DEDUPE_WINDOW_MS) return;
    lastTriggerAt = now;
    onShouldRevalidate();
  };

  let bc: BroadcastChannel | null = null;
  if (typeof BroadcastChannel === "function") {
    try {
      bc = new BroadcastChannel(CHANNEL_NAME);
      bc.onmessage = (event: MessageEvent) => {
        const data = event.data as { type?: unknown; slug?: unknown } | null;
        if (data && data.type === "unlocked" && data.slug === normalized) {
          fire();
        }
      };
    } catch {
      bc = null;
    }
  }

  const handleStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_PING_KEY || !event.newValue) return;
    try {
      const parsed = JSON.parse(event.newValue) as { slug?: unknown };
      if (parsed && parsed.slug === normalized) {
        fire();
      }
    } catch {
      // Ignore malformed storage values.
    }
  };

  const handleCustom = (event: Event) => {
    const detail = (event as CustomEvent<{ slug?: unknown }>).detail;
    if (detail && detail.slug === normalized) {
      fire();
    }
  };

  const handleVisibility = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      fire();
    }
  };

  const handleFocus = () => {
    fire();
  };

  window.addEventListener("storage", handleStorage);
  window.addEventListener(CUSTOM_EVENT_NAME, handleCustom);
  window.addEventListener("focus", handleFocus);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibility);
  }

  return () => {
    if (bc) {
      try {
        bc.onmessage = null;
        bc.close();
      } catch {
        // Ignore close errors.
      }
    }
    window.removeEventListener("storage", handleStorage);
    window.removeEventListener(CUSTOM_EVENT_NAME, handleCustom);
    window.removeEventListener("focus", handleFocus);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibility);
    }
  };
}
