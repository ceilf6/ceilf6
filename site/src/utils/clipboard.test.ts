import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "./clipboard";

describe("copyText shared clipboard helper", () => {
  const originalClipboard = navigator.clipboard;
  const originalExecCommand = document.execCommand;

  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: originalClipboard,
    });
    document.execCommand = originalExecCommand;
    document.querySelectorAll("textarea").forEach((el) => el.remove());
    vi.restoreAllMocks();
  });

  it("uses navigator.clipboard.writeText directly when available", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    await expect(copyText("hello spark")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello spark");
    expect(document.querySelectorAll("textarea")).toHaveLength(0);
  });

  it("falls back to execCommand('copy') when clipboard API rejects and cleans up temporary textarea", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new Error("NotAllowedError")),
      },
    });
    const execSpy = vi.fn(() => true);
    document.execCommand = execSpy;

    await expect(copyText("fallback secret")).resolves.toBe(true);
    expect(execSpy).toHaveBeenCalledWith("copy");
    expect(document.querySelectorAll("textarea")).toHaveLength(0);
  });

  it("returns false and leaves zero textarea residue in document.body when execCommand throws or is missing", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    document.execCommand = vi.fn(() => {
      throw new Error("execCommand unsupported");
    });

    await expect(copyText("sensitive-token-123")).resolves.toBe(false);
    expect(document.querySelectorAll("textarea")).toHaveLength(0);
    expect(document.body.textContent ?? "").not.toContain("sensitive-token-123");

    // @ts-expect-error Simulate runtime without document.execCommand
    document.execCommand = undefined;
    await expect(copyText("sensitive-token-456")).resolves.toBe(false);
    expect(document.querySelectorAll("textarea")).toHaveLength(0);
    expect(document.body.textContent ?? "").not.toContain("sensitive-token-456");
  });

  it("skips execCommand fallback when shouldFallback returns false after late async rejection", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new Error("late rejection")),
      },
    });
    const execSpy = vi.fn(() => true);
    document.execCommand = execSpy;

    await expect(
      copyText("stale-prompt-A", { shouldFallback: () => false }),
    ).resolves.toBe(false);
    expect(execSpy).not.toHaveBeenCalled();
  });
});
