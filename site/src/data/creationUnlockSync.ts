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
const FOCUS_DEDUPE_WINDOW_MS = 150;
const BROADCAST_DEDUPE_WINDOW_MS = 40;

export type UnlockSyncReason = "unlock_broadcast" | "focus";

export function notifyCreationSessionUnlocked(
  slug: string,
  senderId?: string,
): void {
  const normalized = slug.trim();
  if (!normalized || typeof window === "undefined") return;

  const eventId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  if (typeof BroadcastChannel === "function") {
    try {
      const bc = new BroadcastChannel(CHANNEL_NAME);
      bc.postMessage({ type: "unlocked", slug: normalized, eventId, senderId });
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
        eventId,
        senderId,
      }),
    );
  } catch {
    // Ignore private-browsing / storage quota restrictions.
  }

  try {
    window.dispatchEvent(
      new CustomEvent(CUSTOM_EVENT_NAME, {
        detail: { slug: normalized, eventId, senderId },
      }),
    );
  } catch {
    // Ignore synthetic event errors.
  }
}

export function subscribeCreationSessionUnlock(
  slug: string,
  onShouldRevalidate: (reason: UnlockSyncReason) => void,
  options?: { ignoreSenderId?: string },
): () => void {
  const normalized = slug.trim();
  if (!normalized || typeof window === "undefined") {
    return () => {};
  }

  const ignoreSenderId = options?.ignoreSenderId;
  let lastFocusAt = 0;
  let lastBroadcastAt = 0;
  let lastEventId = "";

  const fireBroadcast = (eventId?: unknown, senderId?: unknown) => {
    if (
      ignoreSenderId &&
      typeof senderId === "string" &&
      senderId === ignoreSenderId
    ) {
      return;
    }
    if (typeof eventId === "string" && eventId) {
      if (eventId === lastEventId) return;
      lastEventId = eventId;
      lastBroadcastAt = Date.now();
      onShouldRevalidate("unlock_broadcast");
      return;
    }
    const now = Date.now();
    if (now - lastBroadcastAt < BROADCAST_DEDUPE_WINDOW_MS) return;
    lastBroadcastAt = now;
    onShouldRevalidate("unlock_broadcast");
  };

  const fireFocus = () => {
    const now = Date.now();
    if (now - lastFocusAt < FOCUS_DEDUPE_WINDOW_MS) return;
    lastFocusAt = now;
    onShouldRevalidate("focus");
  };

  let bc: BroadcastChannel | null = null;
  if (typeof BroadcastChannel === "function") {
    try {
      bc = new BroadcastChannel(CHANNEL_NAME);
      bc.onmessage = (event: MessageEvent) => {
        const data = event.data as {
          type?: unknown;
          slug?: unknown;
          eventId?: unknown;
          senderId?: unknown;
        } | null;
        if (data && data.type === "unlocked" && data.slug === normalized) {
          fireBroadcast(data.eventId, data.senderId);
        }
      };
    } catch {
      bc = null;
    }
  }

  const handleStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_PING_KEY || !event.newValue) return;
    try {
      const parsed = JSON.parse(event.newValue) as {
        slug?: unknown;
        eventId?: unknown;
        senderId?: unknown;
      };
      if (parsed && parsed.slug === normalized) {
        fireBroadcast(parsed.eventId, parsed.senderId);
      }
    } catch {
      // Ignore malformed storage values.
    }
  };

  const handleCustom = (event: Event) => {
    const detail = (
      event as CustomEvent<{
        slug?: unknown;
        eventId?: unknown;
        senderId?: unknown;
      }>
    ).detail;
    if (detail && detail.slug === normalized) {
      fireBroadcast(detail.eventId, detail.senderId);
    }
  };

  const handleVisibility = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      fireFocus();
    }
  };

  const handleFocus = () => {
    fireFocus();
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
