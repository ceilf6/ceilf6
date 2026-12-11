/**
 * 跨组件单实例互斥音频播放协调器：
 * 确保全站在任意时刻至多只有一个 HTMLAudioElement 处于播放态。
 */
let activeAudioElement: HTMLAudioElement | null = null;

export function claimExclusiveAudio(target: HTMLAudioElement): void {
  if (
    activeAudioElement &&
    activeAudioElement !== target &&
    !activeAudioElement.paused
  ) {
    activeAudioElement.pause();
  }
  activeAudioElement = target;
}

export function releaseExclusiveAudio(target: HTMLAudioElement | null): void {
  if (target && !target.paused) {
    target.pause();
  }
  if (target && activeAudioElement === target) {
    activeAudioElement = null;
  }
}

export function resetExclusiveAudioForTests(): void {
  activeAudioElement = null;
}

export function formatAudioTime(seconds: number): string {
  const safe =
    Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function isIgnorablePlayError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return "name" in error && (error as { name?: unknown }).name === "AbortError";
}
