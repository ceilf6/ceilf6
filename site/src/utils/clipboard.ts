export interface CopyTextOptions {
  /**
   * Optional staleness guard evaluated if async `navigator.clipboard.writeText`
   * fails (or is unavailable) right before running the synchronous DOM
   * `execCommand("copy")` fallback, preventing a late-rejecting stale copy
   * request from overwriting newer clipboard content or running after unmount.
   */
  readonly shouldFallback?: () => boolean;
}

/**
 * Copy text to the system clipboard with a hardened `execCommand("copy")` fallback.
 * Guarantees temporary DOM node cleanup and plaintext zeroing in `finally` even if
 * `document.execCommand` is absent or throws.
 */
export async function copyText(
  text: string,
  options?: CopyTextOptions,
): Promise<boolean> {
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === "function"
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to temporary read-only textarea selection below if still current
  }

  if (options?.shouldFallback && !options.shouldFallback()) {
    return false;
  }

  if (typeof document === "undefined" || !document.body) {
    return false;
  }

  const area = document.createElement("textarea");
  try {
    area.value = text;
    area.setAttribute("readonly", "true");
    area.style.position = "fixed";
    area.style.opacity = "0";
    area.style.pointerEvents = "none";
    document.body.appendChild(area);
    area.select();
    if (typeof document.execCommand !== "function") {
      return false;
    }
    return document.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    area.value = "";
    area.remove();
  }
}
