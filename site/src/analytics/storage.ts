/**
 * Safe wrapper around `window.localStorage`.
 * Accessing the `window.localStorage` getter itself can throw `SecurityError`
 * in strict privacy modes or sandboxed documents, so every access is enclosed
 * inside `try/catch` and never throws outward.
 */

export type StorageReadResult =
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false; readonly value: null };

export function safeRead(key: string): StorageReadResult {
  try {
    if (typeof window === "undefined") {
      return { ok: false, value: null };
    }
    const storage = window.localStorage;
    if (!storage) {
      return { ok: false, value: null };
    }
    return { ok: true, value: storage.getItem(key) };
  } catch {
    return { ok: false, value: null };
  }
}

export function safeGet(key: string): string | null {
  return safeRead(key).value;
}

export function safeSet(key: string, value: string): boolean {
  try {
    if (typeof window === "undefined") {
      return false;
    }
    const storage = window.localStorage;
    if (!storage) {
      return false;
    }
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function safeRemove(key: string): boolean {
  try {
    if (typeof window === "undefined") {
      return false;
    }
    const storage = window.localStorage;
    if (!storage) {
      return false;
    }
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
