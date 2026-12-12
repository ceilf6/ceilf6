/**
 * Safe wrapper around `window.localStorage`.
 * Accessing the `window.localStorage` getter itself can throw `SecurityError`
 * in strict privacy modes or sandboxed documents, so every access is enclosed
 * inside `try/catch` and never throws outward.
 */

export function safeGet(key: string): string | null {
  try {
    if (typeof window === "undefined") {
      return null;
    }
    const storage = window.localStorage;
    if (!storage) {
      return null;
    }
    return storage.getItem(key);
  } catch {
    return null;
  }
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
