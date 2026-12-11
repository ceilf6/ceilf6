import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimExclusiveAudio,
  formatAudioTime,
  isIgnorablePlayError,
  releaseExclusiveAudio,
  resetExclusiveAudioForTests,
} from "./exclusiveAudio";

function createMockAudio(initiallyPaused = true) {
  let paused = initiallyPaused;
  const pause = vi.fn(() => {
    paused = true;
  });
  const el = {
    get paused() {
      return paused;
    },
    setPaused(next: boolean) {
      paused = next;
    },
    pause,
  };
  return el as unknown as HTMLAudioElement & {
    pause: ReturnType<typeof vi.fn>;
    setPaused: (next: boolean) => void;
  };
}

describe("exclusiveAudio 跨组件单实例互斥播放协调器", () => {
  afterEach(() => {
    resetExclusiveAudioForTests();
  });

  it("新音频宣称播放权时自动暂停上一个正在播放的音频实例，同实例重复宣称不误停", () => {
    const audioA = createMockAudio(false);
    const audioB = createMockAudio(false);

    claimExclusiveAudio(audioA);
    expect(audioA.pause).not.toHaveBeenCalled();

    // 同实例二次宣称（如同一单页面 <audio> 切歌或重播）不误调 pause
    claimExclusiveAudio(audioA);
    expect(audioA.pause).not.toHaveBeenCalled();

    // 另一实例宣称播放权 -> 立即暂停 audioA
    claimExclusiveAudio(audioB);
    expect(audioA.pause).toHaveBeenCalledTimes(1);
    expect(audioB.pause).not.toHaveBeenCalled();

    // 卸载释放当前实例 -> 暂停并清空登记
    releaseExclusiveAudio(audioB);
    expect(audioB.pause).toHaveBeenCalledTimes(1);
  });

  it("formatAudioTime 与 isIgnorablePlayError 正确处理边界输入", () => {
    expect(formatAudioTime(-5)).toBe("0:00");
    expect(formatAudioTime(Number.NaN)).toBe("0:00");
    expect(formatAudioTime(0)).toBe("0:00");
    expect(formatAudioTime(9.8)).toBe("0:09");
    expect(formatAudioTime(175)).toBe("2:55");
    expect(formatAudioTime(179)).toBe("2:59");

    expect(isIgnorablePlayError(new DOMException("interrupted", "AbortError"))).toBe(true);
    expect(isIgnorablePlayError(new DOMException("decode failed", "NotSupportedError"))).toBe(false);
    expect(isIgnorablePlayError(new Error("network failure"))).toBe(false);
  });
});
