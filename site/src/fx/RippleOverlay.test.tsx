import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { resetThemeStateForTests, setTheme } from "../theme/theme";
import { RIPPLE_FRAG, RippleOverlay } from "./RippleOverlay";
import { useFxQuality } from "./quality";
import { initQuadProgram } from "./webgl";
import type { QuadProgram } from "./webgl";

vi.mock(import("./quality"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, useFxQuality: vi.fn(actual.useFxQuality) };
});

vi.mock(import("./webgl"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, initQuadProgram: vi.fn(actual.initQuadProgram) };
});

function Host() {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref} className="gallery">
      <RippleOverlay containerRef={ref} />
    </div>
  );
}

afterEach(() => {
  vi.mocked(useFxQuality).mockReset();
  vi.mocked(initQuadProgram).mockReset();
  vi.restoreAllMocks();
  resetThemeStateForTests();
  document.documentElement.removeAttribute("style");
});

describe("RippleOverlay", () => {
  it("着色器源码不含颜色 vec3 字面量", () => {
    const vec3Calls = RIPPLE_FRAG.match(/\bvec3\s*\([^)]*\)/g) ?? [];
    const nonZeroVec3 = vec3Calls.filter((c) => c.replace(/\s+/g, "") !== "vec3(0.0)");
    expect(nonZeroVec3).toEqual([]);
  });

  it("挂载时从 --accent-gold-rgb 读取高光色并写入 uGold uniform3f", () => {
    document.documentElement.style.setProperty("--accent-gold-rgb", "0, 255, 0");
    const uniform3f = vi.fn();
    const gl = {
      TEXTURE_2D: 0,
      TEXTURE_MIN_FILTER: 0,
      TEXTURE_MAG_FILTER: 0,
      TEXTURE_WRAP_S: 0,
      TEXTURE_WRAP_T: 0,
      LINEAR: 0,
      CLAMP_TO_EDGE: 0,
      RGBA: 0,
      UNSIGNED_BYTE: 0,
      createTexture: () => ({}) as WebGLTexture,
      bindTexture() {},
      texParameteri() {},
      deleteTexture() {},
      viewport() {},
      uniform1f() {},
      uniform2f() {},
      uniform3f,
      texImage2D() {},
    } as unknown as WebGLRenderingContext;
    const prog: QuadProgram = {
      gl,
      uniform: (name) => ({ name }) as unknown as WebGLUniformLocation,
      draw() {},
      destroy() {},
    };
    vi.mocked(initQuadProgram).mockReturnValue(prog);

    render(<Host />);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uGold" }, 0, 1, 0);

    uniform3f.mockClear();
    document.documentElement.style.setProperty("--accent-gold-rgb", "232, 197, 106");
    setTheme("forest");
    expect(initQuadProgram).toHaveBeenCalledTimes(1);
    expect(uniform3f).toHaveBeenCalledWith(
      { name: "uGold" },
      232 / 255,
      197 / 255,
      106 / 255,
    );
  });

  it("prefers-reduced-motion: reduce 与 lite 档下不触碰 WebGL", () => {
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
    vi.mocked(useFxQuality).mockReturnValue("lite");
    const { unmount } = render(<Host />);
    expect(getContext).not.toHaveBeenCalled();
    unmount();

    vi.mocked(useFxQuality).mockReset();
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query.includes("prefers-reduced-motion"),
          media: query,
          addEventListener() {},
          removeEventListener() {},
          addListener() {},
          removeListener() {},
          onchange: null,
          dispatchEvent: () => false,
        }) as MediaQueryList,
    );
    render(<Host />);
    expect(getContext).not.toHaveBeenCalled();
  });
});
