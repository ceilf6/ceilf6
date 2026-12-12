import { afterEach, describe, expect, it } from "vitest";
import { safeGet, safeRemove, safeSet } from "./storage";

describe("analytics/storage", () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    window,
    "localStorage",
  );

  afterEach(() => {
    if (originalDescriptor) {
      Object.defineProperty(window, "localStorage", originalDescriptor);
    }
    try {
      window.localStorage.clear();
    } catch {
      // ignore
    }
  });

  it("supports normal set/get/remove round-trip", () => {
    expect(safeSet("wjh.test.k", "v1")).toBe(true);
    expect(safeGet("wjh.test.k")).toBe("v1");
    expect(safeRemove("wjh.test.k")).toBe(true);
    expect(safeGet("wjh.test.k")).toBeNull();
  });

  it("swallows SecurityError when window.localStorage getter itself throws", () => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Access denied", "SecurityError");
      },
    });

    expect(() => safeGet("wjh.analytics.vid")).not.toThrow();
    expect(safeGet("wjh.analytics.vid")).toBeNull();
    expect(safeSet("wjh.analytics.vid", "123")).toBe(false);
    expect(safeRemove("wjh.analytics.vid")).toBe(false);
  });

  it("swallows exceptions thrown by getItem/setItem/removeItem", () => {
    const throwingStorage = {
      length: 0,
      clear() {},
      key: () => null,
      getItem() {
        throw new DOMException("Blocked", "SecurityError");
      },
      setItem() {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      },
      removeItem() {
        throw new DOMException("Blocked", "SecurityError");
      },
    } as unknown as Storage;

    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: throwingStorage,
    });

    expect(safeGet("k")).toBeNull();
    expect(safeSet("k", "v")).toBe(false);
    expect(safeRemove("k")).toBe(false);
  });
});
