import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "../components/ToastProvider";
import CreationRandom from "./CreationRandom";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderRandomPage() {
  return render(
    <MemoryRouter initialEntries={["/creation/random"]}>
      <ToastProvider>
        <CreationRandom />
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe("CreationRandom 随机灵感工作台", () => {
  const originalClipboard = navigator.clipboard;
  const originalExecCommand = document.execCommand;

  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: originalClipboard,
    });
    document.execCommand = originalExecCommand;
    vi.restoreAllMocks();
  });

  it("首屏挂载零外部 fetch 请求、设置标题并常驻渲染可编辑文本框；点击抽卡展示出处且复制正文不含出处", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResp({
        type: "standard",
        title: "极光",
        extract: "极光是高能带电粒子沉降进入极区高层大气激发的发光现象。",
        content_urls: {
          desktop: { page: "https://zh.wikipedia.org/wiki/%E6%9E%81%E5%85%89" },
        },
        content: "极光是高能带电粒子沉降进入极区高层大气激发的发光现象。",
        hitokoto: "极光是高能带电粒子沉降进入极区高层大气激发的发光现象。",
        lines: ["极光是高能带电粒子沉降进入极区高层大气激发的发光现象。"],
      }),
    );

    renderRandomPage();

    expect(document.title).toBe("王景宏 · 随机灵感");
    expect(
      screen.getByRole("heading", { level: 1, name: "随机灵感" }),
    ).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();

    const textarea = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe("");
    expect(screen.getByTestId("creation-random-copy-btn")).toBeDisabled();

    // 未抽卡先选标签 -> 仅显示标签列表，零悬空 " — "
    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    fireEvent.click(screen.getByTestId("creation-random-tag-欢快"));
    expect(textarea.value).toBe("中文, 欢快");

    // 点击抽卡 -> 请求外部随机源并合成
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    await waitFor(() => {
      expect(textarea.value).toBe(
        "中文, 欢快 — 极光是高能带电粒子沉降进入极区高层大气激发的发光现象。",
      );
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const sourceBar = screen.getByTestId("creation-random-source-meta");
    expect(sourceBar).toBeInTheDocument();

    // 复制提示词 -> 仅复制文本框内容（不含出处栏文字），切换 .is-copied 并触发 ok Toast
    const copyBtn = screen.getByTestId("creation-random-copy-btn");
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(copyBtn).toHaveClass("is-copied");
    });
    expect(writeText).toHaveBeenCalledWith(
      "中文, 欢快 — 极光是高能带电粒子沉降进入极区高层大气激发的发光现象。",
    );
    const toast = await screen.findByTestId("site-toast");
    expect(toast).toHaveAttribute("data-toast-tone", "ok");
  });

  it("支持预设多选、纯音乐与语种互斥、自由自定义标签增删、超 500 字符提醒及复制失败错误 Toast", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new Error("denied")),
      },
    });
    document.execCommand = vi.fn(() => false);

    renderRandomPage();
    const textarea = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;

    // 中文 + 英文 并列；点纯音乐则自动取消中文与英文
    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    fireEvent.click(screen.getByTestId("creation-random-tag-英文"));
    expect(textarea.value).toBe("中文, 英文");

    fireEvent.click(screen.getByTestId("creation-random-tag-纯音乐"));
    expect(textarea.value).toBe("纯音乐");
    expect(screen.getByTestId("creation-random-tag-中文")).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    // 自由添加自定义标签并支持点击移除与超过 500 字符内联警告
    const customInput = screen.getByTestId("creation-random-custom-input");
    fireEvent.change(customInput, { target: { value: "唢呐" } });
    fireEvent.submit(customInput.closest("form")!);
    expect(textarea.value).toBe("纯音乐, 唢呐");

    fireEvent.click(screen.getByTestId("creation-random-custom-tag-唢呐"));
    expect(textarea.value).toBe("纯音乐");

    // 手动输入超 500 字符 -> 显示内联语义黄提醒
    fireEvent.change(textarea, { target: { value: "风".repeat(505) } });
    expect(screen.getByTestId("creation-random-limit-warn")).toBeInTheDocument();

    // 复制失败 -> 触发全局 error Toast
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    const toast = await screen.findByTestId("site-toast");
    expect(toast).toHaveAttribute("data-toast-tone", "error");
    expect(toast).toHaveTextContent("复制失败");
  });

  it("首次抽卡五路全败时展示内联重试横幅，文本框保持可编辑可复制且无悬空破折号，失败不破坏已有手改状态", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("upstream down", { status: 503 }),
    );

    renderRandomPage();
    const textarea = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;

    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));

    const banner = await screen.findByTestId("creation-random-error-banner");
    expect(banner).toHaveTextContent("无法连接开放世界随机源");
    expect(textarea.value).toBe("中文");
    expect(textarea.value).not.toContain("—");

    // 用户手动编辑后再抽卡依然失败 -> 保留用户手改文本与手改保护态
    fireEvent.change(textarea, { target: { value: "我自己手写的午夜火车灵感" } });
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    await screen.findByTestId("creation-random-error-banner");
    expect(textarea.value).toBe("我自己手写的午夜火车灵感");

    // 手改状态下切换标签不悄悄冲掉手改内容，而是给出显式重新合成入口
    fireEvent.click(screen.getByTestId("creation-random-tag-松弛"));
    expect(textarea.value).toBe("我自己手写的午夜火车灵感");
    expect(
      screen.getByTestId("creation-random-recompose-bar"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("中文, 松弛");
  });

  it("竞态保护：抽卡途中切换标签读取最新标签，抽卡途中手动编辑、恢复历史或卸载立即作废忽略取消的晚到响应", async () => {
    const pendingResolvers: Array<(resp: Response) => void> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          // 故意忽略 signal，模拟晚到响应
          pendingResolvers.push(resolve);
        }),
    );

    const view = renderRandomPage();
    const textarea = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;

    // 1. 先勾选「中文」发起第 1 次抽卡，等待期间切换为「纯音乐」-> 响应到达时必须使用最新「纯音乐」且与历史一致
    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    expect(pendingResolvers).toHaveLength(1);

    fireEvent.click(screen.getByTestId("creation-random-tag-纯音乐"));
    await act(async () => {
      pendingResolvers[0](
        jsonResp({
          content: "大漠孤烟直，长河落日圆。",
          hitokoto: "大漠孤烟直，长河落日圆。",
          extract: "大漠孤烟直，长河落日圆。",
          type: "standard",
          title: "使至塞上",
          author: "王维",
          origin: "使至塞上",
          from: "使至塞上",
          lines: ["大漠孤烟直，长河落日圆。"],
        }),
      );
    });
    expect(textarea.value).toBe("纯音乐 — 大漠孤烟直，长河落日圆。");

    // 2. 发起第 2 次成功抽卡以产生第 2 条历史记录
    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    expect(pendingResolvers).toHaveLength(2);
    await act(async () => {
      pendingResolvers[1](
        jsonResp({
          content: "海上生明月，天涯共此时。",
          hitokoto: "海上生明月，天涯共此时。",
          extract: "海上生明月，天涯共此时。",
          type: "standard",
          title: "望月怀远",
          author: "张九龄",
          origin: "望月怀远",
          from: "望月怀远",
          lines: ["海上生明月，天涯共此时。"],
        }),
      );
    });
    expect(textarea.value).toBe("海上生明月，天涯共此时。");
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "望月怀远",
    );

    // 3. 发起第 3 次抽卡，在途时用户手动编辑文本框 -> 晚到响应不得覆盖手改内容
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    expect(pendingResolvers).toHaveLength(3);
    fireEvent.change(textarea, { target: { value: "手改保护中的灵感文本" } });
    await act(async () => {
      pendingResolvers[2](
        jsonResp({
          content: "不应出现的晚到响应A",
          hitokoto: "不应出现的晚到响应A",
          extract: "不应出现的晚到响应A",
          type: "standard",
          lines: ["不应出现的晚到响应A"],
        }),
      );
    });
    expect(textarea.value).toBe("手改保护中的灵感文本");

    // 4. 发起第 4 次抽卡，在途时点击第 1 条历史胶囊恢复 -> 同步恢复第 1 条提示词与出处，且晚到失败响应不得挂出错误横幅
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    expect(pendingResolvers).toHaveLength(4);
    const historyButtons = screen
      .getByTestId("creation-random-history")
      .querySelectorAll("button");
    expect(historyButtons.length).toBe(2);
    fireEvent.click(historyButtons[1]);

    expect(textarea.value).toBe("纯音乐 — 大漠孤烟直，长河落日圆。");
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "使至塞上",
    );

    await act(async () => {
      pendingResolvers[3](new Response("late fail", { status: 500 }));
    });
    expect(
      screen.queryByTestId("creation-random-error-banner"),
    ).not.toBeInTheDocument();
    expect(textarea.value).toBe("纯音乐 — 大漠孤烟直，长河落日圆。");

    // 5. 复制 Promise 挂起期间卸载组件，迟到失败不向全局 Toast 弹过期错误
    let rejectCopy: ((e: Error) => void) | null = null;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(
          () =>
            new Promise<void>((_res, rej) => {
              rejectCopy = rej;
            }),
        ),
      },
    });
    document.execCommand = vi.fn(() => false);
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    view.unmount();
    await act(async () => {
      rejectCopy?.(new Error("late copy failure"));
    });
  });
});
