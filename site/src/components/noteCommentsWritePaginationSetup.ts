/**
 * 楼中楼分页测试的公共前后置。
 *
 * 三个分组测试文件（响应仲裁 / 写入重发 / 重建恢复）共用同一套重置逻辑，
 * 避免各文件重复维护写入 store 与会话存储的清理代码。
 */
import { afterEach, beforeEach, vi } from "vitest";
import { resetCommentWriteStore } from "./commentWriteStore";

/** 注册楼中楼分页用例的前后置：清空写入 store 与会话存储。 */
export function setupWritePaginationTestHooks(): void {
  beforeEach(() => {
    resetCommentWriteStore();
    globalThis.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    globalThis.sessionStorage.clear();
    resetCommentWriteStore();
  });
}
