/**
 * 楼中楼分页测试的公共前后置与多页操作。
 *
 * 三个分组测试文件（响应仲裁 / 写入重发 / 重建恢复）共用同一套重置逻辑，
 * 避免各文件重复维护写入 store 与会话存储的清理代码。
 *
 * 多页用例的机械步骤（点击展开 → 等待请求 → 核对请求游标 → 交付响应）
 * 也收在这里：用例只保留自己真正不同的竞争顺序与最终断言。
 */
import { afterEach, beforeEach, expect, vi } from "vitest";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { resetCommentWriteStore } from "./commentWriteStore";
import type { CapturedReplyRequest } from "./noteCommentsWriteTestKit";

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

/**
 * 触发展开更多回复并取得指定游标的挂起请求。
 *
 * 点击、等待请求发出、核对请求游标这三步在这里统一；
 * 何时交付这份响应、交付顺序如何，仍由用例决定。
 */
export async function expandMoreReplies(
  dialog: HTMLElement,
  calls: CapturedReplyRequest[],
  expectedAfter: number,
): Promise<CapturedReplyRequest> {
  const before = calls.length;
  fireEvent.click(
    within(dialog).getByRole("button", { name: "展开更多回复" }),
  );
  await waitFor(() => {
    expect(calls.length).toBe(before + 1);
  });
  const request = calls[before];
  expect(request.after).toBe(expectedAfter);
  return request;
}

/**
 * 交付一次回复读取的响应：按请求时捕获的服务端快照派生并落定。
 *
 * 只负责把响应交给面板并刷完这一轮 React 更新；
 * 交付顺序与交付后要断言什么由用例自己写。
 *
 * rootOverrides：可选的根摘要覆盖。用于制造「这份响应的摘要与权威值不同」的探针
 * （例如核对读不得写回摘要时，用它证明摘要没有被这份响应改写）。
 */
export async function deliverReplyPage(
  request: CapturedReplyRequest,
  rootOverrides?: Record<string, unknown>,
): Promise<void> {
  await act(async () => {
    request.resolve(rootOverrides);
    await Promise.resolve();
  });
}
