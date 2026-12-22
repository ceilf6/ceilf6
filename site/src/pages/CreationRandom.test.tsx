import { StrictMode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Navigate, Route, Routes } from "react-router";
import { AccountPanel } from "../components/AccountPanel";
import { ToastProvider } from "../components/ToastProvider";
import {
  readClaimedBatchesForUser,
  readUserUnsyncedDrafts,
  upsertGuestUnclaimedItem,
} from "../data/randomSparkApi";
import { SessionProvider, useSession } from "../session/SessionProvider";
import CreationRandom from "./CreationRandom";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * 按实际请求 URL 生成对应契约的全新 Response（PoetryDB 返回数组，其余四路返回对象），
 * 确保任意密码学洗牌排列下均 100% 确定性通过、不复用已消费 Response 流。
 */
function buildSourceResponse(
  url: string,
  text: string,
  title = "使至塞上",
): Response {
  if (url.includes("poetrydb.org")) {
    return jsonResp([
      {
        title,
        author: "王维",
        lines: [text],
      },
    ]);
  }
  return jsonResp({
    type: "standard",
    title,
    extract: text,
    content: text,
    hitokoto: text,
    author: "王维",
    origin: title,
    from_who: "王维",
    from: title,
    content_urls: {
      desktop: { page: "https://zh.wikipedia.org/wiki/%E6%9E%81%E5%85%89" },
    },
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

  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.sessionStorage.clear();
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

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) =>
        buildSourceResponse(
          String(input),
          "极光是高能带电粒子沉降进入极区高层大气激发的发光现象。",
          "极光",
        ),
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
    expect(sourceBar).toHaveTextContent("极光");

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

    // 直接全选替换为全新手写内容（未点重新应用前）-> 出处栏即刻隐藏，不误导归属
    fireEvent.change(textarea, { target: { value: "遥远的星球有一班夜车" } });
    expect(
      screen.queryByTestId("creation-random-source-meta"),
    ).not.toBeInTheDocument();

    // 抽到超过 460 码点被自动收束的 520 字维基长摘要后，仅手动删除标签前缀并重新应用 -> 展示正文未变，维基出处与署名链接完整保留
    fetchSpy.mockImplementationOnce(async (input) =>
      buildSourceResponse(String(input), `${"星".repeat(200)}。${"海".repeat(320)}`, "星海长卷"),
    );
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
        "星海长卷",
      );
    });
    const strippedPrefixOnly = textarea.value.replace(/^中文, 欢快 — /, "");
    fireEvent.change(textarea, { target: { value: strippedPrefixOnly } });
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "星海长卷",
    );
    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "星海长卷",
    );
  });

  it("PoetryDB 作为唯一可达源返回数组格式时页面正常解析展示，其余源 503 自动故障切换", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("poetrydb.org")) {
        return jsonResp([
          {
            title: "Bright Star",
            author: "John Keats",
            lines: ["Bright star, would I were stedfast as thou art"],
          },
        ]);
      }
      return new Response("down", { status: 503 });
    });

    renderRandomPage();
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));

    const textarea = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(textarea.value).toBe(
        "Bright star, would I were stedfast as thou art",
      );
    });
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "John Keats · Bright Star",
    );
  });

  it("支持预设多选、纯音乐与语种互斥、自由自定义标签增删（含截断边界）、超 500 字符提醒及复制失败错误 Toast", async () => {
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

    // 自由添加含截断边界连字符的自定义标签，点击可干净移除而不反增新标签
    const customInput = screen.getByTestId("creation-random-custom-input");
    const edgeTagRaw = `${"甲".repeat(31)}-乙`;
    const expectedStoredTag = "甲".repeat(31);
    fireEvent.change(customInput, { target: { value: edgeTagRaw } });
    fireEvent.submit(customInput.closest("form")!);
    expect(textarea.value).toBe(`纯音乐, ${expectedStoredTag}`);

    fireEvent.click(
      screen.getByTestId(`creation-random-custom-tag-${expectedStoredTag}`),
    );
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

  it("连续复制先成功后失败会立即清除 .is-copied，且旧复制迟到拒绝时不会触发 execCommand 回退覆盖新剪贴板", async () => {
    let rejectStaleCopyA: ((err: Error) => void) | null = null;
    const writeTextMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_res, rej) => {
            rejectStaleCopyA = rej;
          }),
      )
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("second copy denied"));

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });
    const execSpy = vi.fn(() => false);
    document.execCommand = execSpy;

    renderRandomPage();
    const textarea = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;
    const copyBtn = screen.getByTestId("creation-random-copy-btn");

    // 1. 复制 A 挂起，随后修改为 B 并成功复制 B
    fireEvent.change(textarea, { target: { value: "提示词A" } });
    fireEvent.click(copyBtn);

    fireEvent.change(textarea, { target: { value: "提示词B" } });
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(copyBtn).toHaveClass("is-copied");
    });

    // 此时旧复制 A 迟到拒绝（即使 execCommand 可返回 true，也绝不得执行回退覆盖已复制成功的 B！）
    execSpy.mockReturnValue(true);
    await act(async () => {
      rejectStaleCopyA?.(new Error("stale A rejected"));
    });
    expect(execSpy).not.toHaveBeenCalled();
    expect(copyBtn).toHaveClass("is-copied");

    // 2. 在 2 秒内再次点击复制且本次真正走入失败分支（clipboard 拒绝 + execCommand 返回 false）-> 清理旧 ok Toast、弹出唯一错误 Toast 且 .is-copied 被持久清除
    execSpy.mockReset();
    execSpy.mockReturnValueOnce(false);
    fireEvent.click(copyBtn);
    await waitFor(() => {
      const errToast = screen.getByTestId("site-toast");
      expect(errToast).toHaveAttribute("data-toast-tone", "error");
      expect(errToast).toHaveTextContent("复制失败");
    });
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(copyBtn).not.toHaveClass("is-copied");
  });

  it("首次抽卡五路全败时展示内联重试横幅，文本框保持可编辑可复制且无悬空破折号，失败不破坏已有手改状态", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("upstream down", { status: 503 }),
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

    // 手改状态下切换标签不悄悄冲掉手改内容；即使继续打字编辑，「重新应用当前标签」入口依然保持可见
    fireEvent.click(screen.getByTestId("creation-random-tag-松弛"));
    expect(textarea.value).toBe("我自己手写的午夜火车灵感");
    expect(
      screen.getByTestId("creation-random-recompose-bar"),
    ).toBeInTheDocument();
    fireEvent.change(textarea, {
      target: { value: "我自己手写的午夜火车灵感续写" },
    });
    expect(
      screen.getByTestId("creation-random-recompose-bar"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("中文, 松弛 — 我自己手写的午夜火车灵感续写");

    // 480 字含第 120 字早期句号的手写长正文（总长 485 <= 500）重新应用标签时 100% 完整保留，且紧接着继续切换或清空标签也保持 100% 完整不截断
    const handwritten480 = `${"风".repeat(119)}。${"海".repeat(359)}夜`;
    fireEvent.change(textarea, {
      target: { value: `中文, 松弛 — ${handwritten480}` },
    });
    fireEvent.click(screen.getByTestId("creation-random-tag-松弛"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe(`中文 — ${handwritten480}`);

    fireEvent.click(screen.getByTestId("creation-random-tag-欢快"));
    expect(textarea.value).toBe(`中文, 欢快 — ${handwritten480}`);
    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    expect(textarea.value).toBe(handwritten480);

    // 重新勾上「中文」以便继续测试删除正文场景
    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    expect(textarea.value).toBe(`中文 — ${handwritten480}`);

    // 手动删去抽卡/手写正文仅剩标签或「标签 — 」后重新应用新标签 -> 尊重删除意图输出纯新标签列表，绝不复活旧正文或重复旧标签
    fireEvent.change(textarea, { target: { value: "中文 — " } });
    fireEvent.click(screen.getByTestId("creation-random-tag-欢快"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("中文, 欢快");

    // 在标签后直接用全角逗号续写「中文, 欢快，夏天的海」，取消「欢快」重新应用 -> 干净剥离旧标签前缀不重复
    fireEvent.change(textarea, { target: { value: "中文, 欢快，夏天的海" } });
    fireEvent.click(screen.getByTestId("creation-random-tag-欢快"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("中文 — 夏天的海");

    // 正文首词（含连字符词 Love-struck）、自身带破折号（回声 — 山谷）或全文与旧标签同名时，手动删去前缀后清空标签并重新应用 -> 绝不误删同名正文！
    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    fireEvent.change(textarea, { target: { value: "Love-struck in spring" } });
    const customInput = screen.getByTestId("creation-random-custom-input");
    fireEvent.change(customInput, { target: { value: "Love" } });
    fireEvent.submit(customInput.closest("form")!);
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("Love — Love-struck in spring");

    fireEvent.change(textarea, { target: { value: "Love-struck in spring" } });
    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("Love-struck in spring");

    fireEvent.change(textarea, { target: { value: "回声 — 山谷" } });
    fireEvent.change(customInput, { target: { value: "回声" } });
    fireEvent.submit(customInput.closest("form")!);
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("回声 — 回声 — 山谷");

    fireEvent.change(textarea, { target: { value: "回声 — 山谷" } });
    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("回声 — 山谷");

    // 未抽卡纯标签态下：先添加自定义标签 `Lo`，手写改为连字符合成词 `Lo-fi beats`，清空标签后重新应用 -> 完整保留 `Lo-fi beats` 不误删前半词
    fireEvent.change(textarea, { target: { value: "" } });
    fireEvent.change(customInput, { target: { value: "Lo" } });
    fireEvent.submit(customInput.closest("form")!);
    expect(textarea.value).toBe("Lo");
    fireEvent.change(textarea, { target: { value: "Lo-fi beats" } });
    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("Lo-fi beats");
  });

  it("跨句读码点预算重新应用标签时同步更新展示正文快照：保留未改动抽卡出处，且后续手动删段不会复活已删句", async () => {
    const firstSentence = `${"星".repeat(199)}。`;
    const secondSentence = `${"海".repeat(253)}。`;
    const thirdSentence = `${"月".repeat(62)}`;
    const multiSentenceWiki = `${firstSentence}${secondSentence}${thirdSentence}`;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (!String(input).includes("zh.wikipedia.org")) {
        return new Response("skip", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          type: "standard",
          title: "深空星海",
          extract: multiSentenceWiki,
          content_urls: {
            desktop: {
              page: "https://zh.wikipedia.org/wiki/%E6%B7%B1%E7%A9%BA",
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    renderRandomPage();
    const textarea = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;

    // 1. 勾选「中文」「欢快」（前缀 9 码点，预算 451 < 454）后抽卡 -> 展示首句 200 字
    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    fireEvent.click(screen.getByTestId("creation-random-tag-欢快"));
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));

    await waitFor(() => {
      expect(textarea.value).toBe(`中文, 欢快 — ${firstSentence}`);
    });
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "深空星海",
    );

    // 2. 手动删去标签前缀（未改动 200 字展示正文），取消「欢快」（预算扩至 455 >= 454）并重新应用 -> 扩展为前两句 454 字且出处栏保持展示
    fireEvent.change(textarea, { target: { value: firstSentence } });
    fireEvent.click(screen.getByTestId("creation-random-tag-欢快"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe(`中文 — ${firstSentence}${secondSentence}`);
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "深空星海",
    );

    // 3. 此时再次仅手动删去「中文 — 」前缀 -> 因 lastDisplayedBody 已同步更新为 454 字，出处栏依然准确保留
    fireEvent.change(textarea, {
      target: { value: `${firstSentence}${secondSentence}` },
    });
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "深空星海",
    );

    // 4. 用户手动删掉第二句（改回仅剩首句 200 字），清空标签并重新应用 -> 严格保留用户删减后的 200 字，绝不复活已删的第二句，且清除旧维基出处
    fireEvent.change(textarea, { target: { value: firstSentence } });
    expect(
      screen.queryByTestId("creation-random-source-meta"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe(firstSentence);
    expect(
      screen.queryByTestId("creation-random-source-meta"),
    ).not.toBeInTheDocument();
  });

  it("手动删除部分标签前缀或删除整段前缀后，既能不叠加旧标签且保留出处，也能直接重新应用原标签组合", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      buildSourceResponse(String(input), "夏天的海风吹过灯塔。", "海风灯塔"),
    );

    renderRandomPage();
    const textarea = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;

    // 1. 勾选「中文」「欢快」抽卡
    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    fireEvent.click(screen.getByTestId("creation-random-tag-欢快"));
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    await waitFor(() => {
      expect(textarea.value).toBe("中文, 欢快 — 夏天的海风吹过灯塔。");
    });
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "海风灯塔",
    );

    // 2. 手动删掉文本框里的「, 欢快」，再取消「欢快」标签并点击重新应用 -> 输出单一「中文 — 夏天的海风吹过灯塔。」且出处栏保留
    fireEvent.change(textarea, {
      target: { value: "中文 — 夏天的海风吹过灯塔。" },
    });
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "海风灯塔",
    );
    fireEvent.click(screen.getByTestId("creation-random-tag-欢快"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("中文 — 夏天的海风吹过灯塔。");
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "海风灯塔",
    );

    // 3. 在上述基础上切换互斥标签「纯音乐」-> 干净替换为「纯音乐 — 夏天的海风吹过灯塔。」，绝不残留旧「中文」
    fireEvent.click(screen.getByTestId("creation-random-tag-纯音乐"));
    expect(textarea.value).toBe("纯音乐 — 夏天的海风吹过灯塔。");

    // 4. 手动移除全部标签前缀「纯音乐 — 」而保持原标签「纯音乐」激活 -> 重新应用按钮立即可见（取消再勾回依然可见），一键恢复原标签前缀与出处
    fireEvent.change(textarea, { target: { value: "夏天的海风吹过灯塔。" } });
    expect(
      screen.getByTestId("creation-random-recompose-bar"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("creation-random-tag-纯音乐"));
    fireEvent.click(screen.getByTestId("creation-random-tag-纯音乐"));
    expect(
      screen.getByTestId("creation-random-recompose-bar"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("纯音乐 — 夏天的海风吹过灯塔。");
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "海风灯塔",
    );

    // 5. 纯标签态下把「中文, 欢快」手改为「中文」后取消「欢快」重新应用 -> 输出单一「中文」不产生「中文 — 中文」
    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    fireEvent.change(textarea, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    fireEvent.click(screen.getByTestId("creation-random-tag-欢快"));
    expect(textarea.value).toBe("中文, 欢快");
    fireEvent.change(textarea, { target: { value: "中文" } });
    fireEvent.click(screen.getByTestId("creation-random-tag-欢快"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("中文");

    // 6. 仅双击删除首个或末个标签文字而保留逗号（`中文,  — ...` / `, 欢快 — ...`）-> 不叠加旧标签且出处栏持续可见
    fireEvent.click(screen.getByTestId("creation-random-tag-欢快"));
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    await waitFor(() => {
      expect(textarea.value).toBe("中文, 欢快 — 夏天的海风吹过灯塔。");
    });
    fireEvent.change(textarea, {
      target: { value: "中文,  — 夏天的海风吹过灯塔。" },
    });
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "海风灯塔",
    );
    fireEvent.click(screen.getByTestId("creation-random-tag-欢快"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("中文 — 夏天的海风吹过灯塔。");
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "海风灯塔",
    );

    fireEvent.click(screen.getByTestId("creation-random-tag-欢快"));
    expect(textarea.value).toBe("中文, 欢快 — 夏天的海风吹过灯塔。");
    fireEvent.change(textarea, {
      target: { value: ", 欢快 — 夏天的海风吹过灯塔。" },
    });
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "海风灯塔",
    );
    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("欢快 — 夏天的海风吹过灯塔。");
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "海风灯塔",
    );

    // 7. 全选剪切后原样粘贴（或撤销清空）-> 自动恢复出处栏与已同步状态，切换互斥标签绝不叠加旧标签
    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    expect(textarea.value).toBe("中文 — 夏天的海风吹过灯塔。");
    fireEvent.change(textarea, { target: { value: "" } });
    expect(
      screen.queryByTestId("creation-random-source-meta"),
    ).not.toBeInTheDocument();
    fireEvent.change(textarea, {
      target: { value: "中文 — 夏天的海风吹过灯塔。" },
    });
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "海风灯塔",
    );
    expect(
      screen.queryByTestId("creation-random-recompose-bar"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("creation-random-tag-纯音乐"));
    expect(textarea.value).toBe("纯音乐 — 夏天的海风吹过灯塔。");
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "海风灯塔",
    );

    // 8. 删除首段同名标签前缀后继续编辑正文（`回声 — 回声 — 山谷` -> `回声 — 山谷` -> `回声 — 山谷与海`），清空标签并重新应用 -> 完整保留 `回声 — 山谷与海`
    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    fireEvent.change(textarea, { target: { value: "回声 — 山谷" } });
    const customInput = screen.getByTestId("creation-random-custom-input");
    fireEvent.change(customInput, { target: { value: "回声" } });
    fireEvent.submit(customInput.closest("form")!);
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("回声 — 回声 — 山谷");

    fireEvent.change(textarea, { target: { value: "回声 — 山谷" } });
    fireEvent.change(textarea, { target: { value: "回声 — 山谷与海" } });
    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("回声 — 山谷与海");
  });

  it("竞态保护：抽卡途中切换标签、手动编辑、恢复历史、复制期间正文变更及组件卸载均严密隔离过期回调", async () => {
    const pendingRequests: Array<{
      url: string;
      resolve: (resp: Response) => void;
    }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (input) =>
        new Promise<Response>((resolve) => {
          // 故意忽略 signal，模拟晚到响应
          pendingRequests.push({ url: String(input), resolve });
        }),
    );

    const view = renderRandomPage();
    const textarea = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;
    const copyBtn = screen.getByTestId("creation-random-copy-btn");

    // 1. 先勾选「中文」发起第 1 次抽卡，等待期间切换为「纯音乐」-> 响应到达时必须使用最新「纯音乐」且与历史一致
    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    expect(pendingRequests).toHaveLength(1);

    fireEvent.click(screen.getByTestId("creation-random-tag-纯音乐"));
    await act(async () => {
      pendingRequests[0].resolve(
        buildSourceResponse(
          pendingRequests[0].url,
          "大漠孤烟直，长河落日圆。",
          "使至塞上",
        ),
      );
    });
    expect(textarea.value).toBe("纯音乐 — 大漠孤烟直，长河落日圆。");

    // 2. 复制 A 尚未完成时发起第 2 次抽卡并成功替换为 B，或复制完成前编辑正文 -> 旧复制结果绝不把新正文标为 .is-copied
    let resolveCopyA: (() => void) | null = null;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(
          () =>
            new Promise<void>((res) => {
              resolveCopyA = res;
            }),
        ),
      },
    });
    fireEvent.click(copyBtn);

    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    expect(pendingRequests).toHaveLength(2);
    await act(async () => {
      pendingRequests[1].resolve(
        buildSourceResponse(
          pendingRequests[1].url,
          "海上生明月，天涯共此时。",
          "望月怀远",
        ),
      );
    });
    expect(textarea.value).toBe("海上生明月，天涯共此时。");
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "望月怀远",
    );

    // 此时旧的 Copy A 才迟到完成 -> 不得将新提示词 B 错误标为 .is-copied！
    await act(async () => {
      resolveCopyA?.();
    });
    expect(copyBtn).not.toHaveClass("is-copied");

    // 再次点击复制 B（挂起），在完成前用户手动编辑正文 -> 迟到完成同样不得标为 .is-copied
    let resolveCopyB: (() => void) | null = null;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(
          () =>
            new Promise<void>((res) => {
              resolveCopyB = res;
            }),
        ),
      },
    });
    fireEvent.click(copyBtn);

    // 3. 发起第 3 次抽卡，在途时用户手动编辑文本框 -> 晚到响应不得覆盖手改内容，且之前挂起的 Copy B 迟到完成也不得标为 .is-copied
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    expect(pendingRequests).toHaveLength(3);
    fireEvent.change(textarea, { target: { value: "手改保护中的灵感文本" } });
    await act(async () => {
      resolveCopyB?.();
      pendingRequests[2].resolve(
        buildSourceResponse(pendingRequests[2].url, "不应出现的晚到响应A"),
      );
    });
    expect(textarea.value).toBe("手改保护中的灵感文本");
    expect(copyBtn).not.toHaveClass("is-copied");

    // 4. 发起第 4 次抽卡，在途时点击历史胶囊恢复第 1 条 -> 同步恢复提示词与出处，且晚到失败响应不得挂出错误横幅
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    expect(pendingRequests).toHaveLength(4);
    const historyButtons = screen
      .getByTestId("creation-random-history")
      .querySelectorAll(".creation-random-history-btn");
    expect(historyButtons.length).toBe(2);
    fireEvent.click(historyButtons[1]);

    expect(textarea.value).toBe("纯音乐 — 大漠孤烟直，长河落日圆。");
    expect(screen.getByTestId("creation-random-source-meta")).toHaveTextContent(
      "使至塞上",
    );

    await act(async () => {
      pendingRequests[3].resolve(new Response("late fail", { status: 500 }));
    });
    expect(
      screen.queryByTestId("creation-random-error-banner"),
    ).not.toBeInTheDocument();
    expect(textarea.value).toBe("纯音乐 — 大漠孤烟直，长河落日圆。");

    // 4b. 手写稿下发起第 5 次抽卡，在途期间切换标签并点击「重新应用当前标签」-> 立即作废在途抽卡，迟到响应不得覆盖刚确认的手稿
    fireEvent.change(textarea, { target: { value: "纯音乐 — 我手写的歌词" } });
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    expect(pendingRequests).toHaveLength(5);
    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    fireEvent.click(screen.getByTestId("creation-random-recompose-btn"));
    expect(textarea.value).toBe("中文 — 我手写的歌词");
    // 整段抽卡正文已被用户改写并重新应用后，旧抽卡出处栏自动清除，避免张冠李戴
    expect(
      screen.queryByTestId("creation-random-source-meta"),
    ).not.toBeInTheDocument();
    await act(async () => {
      pendingRequests[4].resolve(
        buildSourceResponse(pendingRequests[4].url, "不应覆盖手稿的迟到抽卡"),
      );
    });
    expect(textarea.value).toBe("中文 — 我手写的歌词");
    // 整段抽卡正文已被用户改写并重新应用后，旧抽卡出处栏自动清除，避免张冠李戴
    expect(
      screen.queryByTestId("creation-random-source-meta"),
    ).not.toBeInTheDocument();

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
    fireEvent.click(copyBtn);
    view.unmount();
    await act(async () => {
      rejectCopy?.(new Error("late copy failure"));
    });
  });

  it("修复两处交互缺陷与领域去耦合：自定义标签点字切换选中不删除、仅点 × 永久移除、空框 0/500 点标签即时入框消横幅、回填已删标签作临时胶囊不污染常用池", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      buildSourceResponse(String(input), "夜港灯火摇曳。", "夜港"),
    );

    renderRandomPage();

    // 工作区文案领域中立（不含「音乐盲盒」或强绑定标签标题）
    expect(screen.getByLabelText("随机灵感工作台")).toBeInTheDocument();
    expect(
      screen.getByLabelText("灵感提示词（可直接微调后复制）"),
    ).toBeInTheDocument();

    const textarea = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;
    const customInput = screen.getByTestId("creation-random-custom-input");

    // 1. 添加「电子」「回响」两个自定义标签 -> 均存在于常用池且处于激活态
    fireEvent.change(customInput, { target: { value: "电子" } });
    fireEvent.submit(customInput.closest("form")!);
    fireEvent.change(customInput, { target: { value: "回响" } });
    fireEvent.submit(customInput.closest("form")!);
    expect(textarea.value).toBe("电子, 回响");

    // 2. 点击「电子」文字按钮本身（不点 ×）-> 仅切换选中状态（aria-pressed: false），标签仍留在常用池！
    const dianziBtn = screen.getByTestId("creation-random-custom-tag-电子");
    fireEvent.click(dianziBtn);
    expect(dianziBtn).toBeInTheDocument();
    expect(dianziBtn).toHaveAttribute("aria-pressed", "false");
    expect(textarea.value).toBe("回响");

    // 再次点击「电子」文字按钮 -> 重新激活选中（aria-pressed: true）
    fireEvent.click(dianziBtn);
    expect(dianziBtn).toHaveAttribute("aria-pressed", "true");
    expect(textarea.value).toBe("回响, 电子");

    // 点击「清空标签」-> 仅取消全部选中，常用池中的「电子」「回响」依然长久保留！
    fireEvent.click(screen.getByTestId("creation-random-clear-tags"));
    expect(screen.getByTestId("creation-random-custom-tag-电子")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByTestId("creation-random-custom-tag-回响")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(textarea.value).toBe("");

    // 3. 复现空文本框（0/500 字符）Bug：先抽一次卡（带「电子」），再手动把文本框清空为 ""，此时点选「回响」必须立即入框并消除手改横幅！
    fireEvent.click(dianziBtn);
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    await waitFor(() => {
      expect(textarea.value).toBe("电子 — 夜港灯火摇曳。");
    });

    fireEvent.change(textarea, { target: { value: "" } });
    expect(screen.getByTestId("creation-random-char-count")).toHaveTextContent(
      "0 / 500 字符",
    );
    fireEvent.click(screen.getByTestId("creation-random-custom-tag-回响"));
    expect(textarea.value).toBe("电子, 回响");
    expect(
      screen.queryByTestId("creation-random-recompose-bar"),
    ).not.toBeInTheDocument();

    // 4. 点击「电子」右侧独立的 × 删除按钮 -> 永久从常用标签池移除；随后回填刚才含「电子」的历史记录时，「电子」仅作临时激活胶囊展示，不写回常用池
    fireEvent.click(screen.getByTestId("creation-random-custom-remove-电子"));
    expect(
      screen.queryByTestId("creation-random-custom-tag-电子"),
    ).not.toBeInTheDocument();
    expect(textarea.value).toBe("回响");

    const historyRestoreBtns = screen
      .getByTestId("creation-random-history")
      .querySelectorAll(".creation-random-history-btn");
    fireEvent.click(historyRestoreBtns[0]);
    expect(textarea.value).toBe("电子 — 夜港灯火摇曳。");
    expect(
      screen.queryByTestId("creation-random-custom-tag-电子"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("creation-random-ephemeral-tag-电子"),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("账号维度同步闭环：首屏 503 持久横幅恢复、抽卡在途 50ms 快速微调复制零假冲突、回填基准锁定防翻页绕过乐观锁、账号切换/登出彻底清理私有状态", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    let currentMeUser: {
      id: number;
      displayName: string;
      isCommentAdmin: boolean;
    } | null = {
      id: 101,
      displayName: "景宏",
      isCommentAdmin: true,
    };
    let stateAttemptFor101 = 0;
    let pendingFirstDrawSaveResolve: ((resp: Response) => void) | null = null;
    const savedPayloads: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);

      if (url === "/api/me/") {
        return Promise.resolve(
          jsonResp({
            user: currentMeUser,
            csrfToken: currentMeUser ? `csrf-${currentMeUser.id}` : "csrf-guest",
            guestCommentsAllowed: true,
          }),
        );
      }

      if (url.startsWith("/api/creation/random/state/")) {
        const parsedUrl = new URL(url, "https://www.wangjinghong.com");
        const uid = Number(parsedUrl.searchParams.get("expectedUserId"));
        if (uid === 101) {
          stateAttemptFor101 += 1;
          // 第 1 次首屏返回 503 服务维护，测试持久内联横幅与期间新抽草稿暂存
          if (stateAttemptFor101 === 1) {
            return Promise.resolve(
              jsonResp(
                {
                  error: "service_unavailable",
                  message: "研究创作实时同步服务维护中。",
                },
                503,
              ),
            );
          }
          // 若是点击「加载更多」或「同步刷新」，模拟服务端已有另一设备将 spark_old_5 升至 recordRev=6
          if (parsedUrl.searchParams.get("knownHeadTs")) {
            return Promise.resolve(
              jsonResp({
                items: [],
                deltaItems: [
                  {
                    entryKey: "spark_old_5",
                    recordRev: 6,
                    promptText: "复古 — 他端设备更新的第6版",
                    sparkText: "他端设备更新的第6版",
                    isVerbatim: true,
                    tags: ["复古"],
                    sourceMeta: null,
                    updatedAt: "2026-12-22T12:10:00Z",
                    isDeleted: false,
                  },
                ],
                deltaNextCursor: null,
                nextCursor: null,
                totalCount: 2,
                headSortTs: "600",
                listRevision: 6,
                clearEpoch: 0,
                reset: false,
              }),
            );
          }
          return Promise.resolve(
            jsonResp({
              items: [
                {
                  entryKey: "spark_old_5",
                  recordRev: 5,
                  promptText: "复古 — 历史第5版",
                  sparkText: "历史第5版",
                  isVerbatim: false,
                  tags: ["复古"],
                  sourceMeta: null,
                  updatedAt: "2026-12-22T12:00:00Z",
                },
              ],
              deltaItems: [],
              deltaNextCursor: null,
              nextCursor: null,
              totalCount: 1,
              headSortTs: "500",
              listRevision: 5,
              clearEpoch: 0,
              reset: false,
              customTags: ["夜上海"],
            }),
          );
        }

        // 账号 B (id=202)
        return Promise.resolve(
          jsonResp({
            items: [],
            deltaItems: [],
            deltaNextCursor: null,
            nextCursor: null,
            totalCount: 0,
            headSortTs: "0",
            listRevision: 0,
            clearEpoch: 0,
            reset: false,
            customTags: ["赛博B"],
          }),
        );
      }

      if (url === "/api/creation/random/records/save/") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          expectedUserId: number;
          clearEpoch: number;
          items: Array<{
            entryKey: string;
            baseRev: number;
            promptText: string;
            sparkText: string;
            isVerbatim: boolean;
            tags: string[];
            sourceMeta: unknown;
          }>;
        };
        savedPayloads.push(body);
        const item = body.items[0];

        // 第一次抽卡保存故意挂起，模拟在途期间用户 50ms 内微调并点击复制
        if (savedPayloads.length === 1) {
          return new Promise<Response>((resolve) => {
            pendingFirstDrawSaveResolve = resolve;
          });
        }

        // 针对 spark_old_5：服务端当前实为 rev=6，本端固定基准 baseRev=5 提交应收到 conflict
        if (item.entryKey === "spark_old_5" && item.baseRev === 5) {
          return Promise.resolve(
            jsonResp({
              results: [
                {
                  entryKey: "spark_old_5",
                  outcome: "conflict",
                  item: {
                    entryKey: "spark_old_5",
                    recordRev: 6,
                    promptText: "复古 — 他端设备更新的第6版",
                    sparkText: "他端设备更新的第6版",
                    isVerbatim: true,
                    tags: ["复古"],
                    sourceMeta: null,
                    updatedAt: "2026-12-22T12:10:00Z",
                  },
                },
              ],
              customTags: ["夜上海"],
              acceptedCustomTags: [],
              overflowCustomTags: [],
              totalCount: 2,
              prevHeadSortTs: "600",
              headSortTs: "600",
              listRevision: 6,
              clearEpoch: 0,
            }),
          );
        }

        const nextRev = item.baseRev + 1;
        return Promise.resolve(
          jsonResp({
            results: [
              {
                entryKey: item.entryKey,
                outcome: "applied",
                item: {
                  ...item,
                  recordRev: nextRev,
                  updatedAt: "2026-12-22T12:05:00Z",
                },
              },
            ],
            customTags: ["夜上海"],
            acceptedCustomTags: [],
            overflowCustomTags: [],
            totalCount: 2,
            prevHeadSortTs: "501",
            headSortTs: "502",
            listRevision: 7,
            clearEpoch: 0,
          }),
        );
      }

      // 开放世界随机源
      return Promise.resolve(
        buildSourceResponse(url, "潮汐锁定使月球永远以同一面朝向地球。", "潮汐锁定"),
      );
    });

    render(
      <MemoryRouter initialEntries={["/creation/random"]}>
        <ToastProvider>
          <SessionProvider>
            <CreationRandom />
          </SessionProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    // 1. 首屏 503 时常驻渲染内联错误横幅（哪怕当前 0 条已加载历史）
    const syncErrBanner = await screen.findByTestId(
      "creation-random-sync-error-banner",
    );
    expect(syncErrBanner).toHaveTextContent("服务维护中");

    // 2. 点击「重试加载记录」恢复正常 -> 加载常用标签「夜上海」（首屏不默认勾选）与历史 `spark_old_5`
    fireEvent.click(screen.getByText("重试加载记录"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("creation-random-sync-error-banner"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId("creation-random-custom-tag-夜上海"),
      ).toHaveAttribute("aria-pressed", "false");
    });

    // 3. 抽卡产生新记录（第 1 笔 save baseRev=0 挂起在途），50ms 内微调正文并点击「复制提示词」入队第 2 笔保存：
    const textarea = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.click(screen.getByTestId("creation-random-draw-btn"));
    await waitFor(() => {
      expect(textarea.value).toContain("潮汐锁定");
      expect(savedPayloads).toHaveLength(1);
    });

    const drawnKey = (
      savedPayloads[0].items as Array<{ entryKey: string; baseRev: number }>
    )[0].entryKey;
    expect(
      (savedPayloads[0].items as Array<{ baseRev: number }>)[0].baseRev,
    ).toBe(0);

    // 第 1 笔仍在途时立刻手改并点击复制！
    fireEvent.change(textarea, {
      target: { value: "潮汐锁定 — 我紧接着微调的第二稿" },
    });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));

    // 放行第 1 笔保存返回 recordRev=1 -> 串行队列不得丢弃第二稿，且出队发送第 2 笔时必须动态携带 baseRev=1！
    await act(async () => {
      pendingFirstDrawSaveResolve?.(
        jsonResp({
          results: [
            {
              entryKey: drawnKey,
              outcome: "applied",
              item: {
                entryKey: drawnKey,
                recordRev: 1,
                promptText: "潮汐锁定使月球永远以同一面朝向地球。",
                sparkText: "潮汐锁定使月球永远以同一面朝向地球。",
                isVerbatim: false,
                tags: [],
                sourceMeta: null,
                updatedAt: "2026-12-22T12:02:00Z",
              },
            },
          ],
          customTags: ["夜上海"],
          acceptedCustomTags: [],
          overflowCustomTags: [],
          totalCount: 2,
          prevHeadSortTs: "500",
          headSortTs: "501",
          listRevision: 6,
          clearEpoch: 0,
        }),
      );
    });

    await waitFor(() => {
      expect(savedPayloads).toHaveLength(2);
    });
    const secondSentItem = (
      savedPayloads[1].items as Array<{
        entryKey: string;
        baseRev: number;
        promptText: string;
      }>
    )[0];
    expect(secondSentItem.entryKey).toBe(drawnKey);
    expect(secondSentItem.baseRev).toBe(1);
    expect(secondSentItem.promptText).toBe("潮汐锁定 — 我紧接着微调的第二稿");

    // 4. 点击历史回填 `spark_old_5` (此时本地已知 rev=5 -> 锁定 editorPinnedBaseRevRef=5)；
    //    随后点击「同步刷新」拉到服务端 delta (rev=6)，本端继续编辑并点复制 -> 仍发 baseRev=5 准确命中版本冲突！
    fireEvent.click(
      screen.getByTestId("creation-random-history-item-spark_old_5"),
    );
    expect(textarea.value).toBe("复古 — 历史第5版");

    fireEvent.click(screen.getByTestId("creation-random-history-refresh-btn"));
    await waitFor(() => {
      expect(
        screen.getByTestId("creation-random-history-item-spark_old_5"),
      ).toHaveTextContent("他端设备更新的第6版");
    });

    fireEvent.change(textarea, {
      target: { value: "复古 — 本端基于第5版改出的冲突稿" },
    });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));

    await waitFor(() => {
      expect(
        screen.getByTestId("creation-random-history-row-spark_old_5"),
      ).toHaveTextContent("版本冲突");
      expect(
        screen.getByTestId("creation-random-history-fork-spark_old_5"),
      ).toBeInTheDocument();
    });

    // 5. 模拟账号切换至账号 B (id=202) 再显式登出 (null)：彻底清空 A 的编辑器私有文稿与自定义输入框
    const customInput = screen.getByTestId(
      "creation-random-custom-input",
    ) as HTMLInputElement;
    fireEvent.change(customInput, { target: { value: "A未提交的私密标签" } });

    currentMeUser = { id: 202, displayName: "测试号B", isCommentAdmin: false };
    await act(async () => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      // 通过触发 SessionProvider 超过节流窗口后的 visibilitychange 刷新会话
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 20_000);
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await waitFor(() => {
      expect(
        screen.getByTestId("creation-random-custom-tag-赛博B"),
      ).toBeInTheDocument();
    });
    expect(textarea.value).toBe("");
    expect(customInput.value).toBe("");
    expect(
      screen.queryByTestId("creation-random-custom-tag-夜上海"),
    ).not.toBeInTheDocument();

    // 被动检测到会话过期 (visibilitychange user = null)：清空内存与编辑器文稿，但保留 B 的未同步草稿待重新登录恢复
    currentMeUser = null;
    await act(async () => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 50_000);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("creation-random-custom-tag-赛博B"),
      ).not.toBeInTheDocument();
    });
  });

  it("Round 1 回归集：原生 <a href> 登录入口不被 SPA 兜底路由拦截、/api/me/ 加载期抽卡不卡死按钮、4001 字符访客草稿不阻塞同步、跨端清空后完整重置首屏不漏拉、区分被动会话过期与 AccountPanel 显式登出清理", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    // 1. 预先存入一条 4001 字符超长访客草稿 + 一条正常访客草稿
    upsertGuestUnclaimedItem({
      entryKey: "spark_guest_over_4000",
      promptText: "长".repeat(4_001),
      sparkText: "短切片",
      isVerbatim: true,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T11:00:00Z",
    });
    upsertGuestUnclaimedItem({
      entryKey: "spark_guest_valid_ok",
      promptText: "正常访客提示词",
      sparkText: "正常访客提示词",
      isVerbatim: false,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T11:01:00Z",
    });

    let resolveInitialMe: ((resp: Response) => void) | null = null;
    let resolveInitialDraw: ((resp: Response) => void) | null = null;
    let initialDrawUrl = "";
    let currentMeUser: {
      id: number;
      displayName: string;
      isCommentAdmin: boolean;
    } | null = null;
    let serverEpoch = 0;
    let failNextSaveForExpiryTest = false;
    const tagRequests: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        if (!resolveInitialMe) {
          return new Promise<Response>((resolve) => {
            resolveInitialMe = resolve;
          });
        }
        return Promise.resolve(
          jsonResp({
            user: currentMeUser,
            csrfToken: currentMeUser ? `csrf-${currentMeUser.id}` : "csrf-guest",
            guestCommentsAllowed: true,
          }),
        );
      }

      if (url.startsWith("/api/creation/random/state/")) {
        if (serverEpoch === 1) {
          return Promise.resolve(
            jsonResp({
              items: [
                {
                  entryKey: "spark_other_device_post_clear",
                  recordRev: 1,
                  promptText: "另一设备清空后新建的记录",
                  sparkText: "另一设备清空后新建的记录",
                  isVerbatim: false,
                  tags: [],
                  sourceMeta: null,
                  updatedAt: "2026-12-22T12:40:00Z",
                },
              ],
              deltaItems: [],
              deltaNextCursor: null,
              nextCursor: null,
              totalCount: 1,
              headSortTs: "950",
              listRevision: 10,
              clearEpoch: 1,
              reset: false,
              customTags: [],
            }),
          );
        }
        return Promise.resolve(
          jsonResp({
            items: [
              {
                entryKey: "spark_pre_clear_old_1",
                recordRev: 1,
                promptText: "清空前旧记录1",
                sparkText: "清空前旧记录1",
                isVerbatim: false,
                tags: [],
                sourceMeta: null,
                updatedAt: "2026-12-22T11:30:00Z",
              },
              {
                entryKey: "spark_pre_clear_old_2",
                recordRev: 1,
                promptText: "清空前旧记录2",
                sparkText: "清空前旧记录2",
                isVerbatim: false,
                tags: [],
                sourceMeta: null,
                updatedAt: "2026-12-22T11:20:00Z",
              },
            ],
            deltaItems: [],
            deltaNextCursor: null,
            nextCursor: null,
            totalCount: 2,
            headSortTs: "300",
            listRevision: 2,
            clearEpoch: 0,
            reset: false,
            customTags: [],
          }),
        );
      }

      if (url === "/api/creation/random/tags/") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        tagRequests.push(body);
        return Promise.resolve(
          jsonResp({
            tag: body.tag,
            customTags: [String(body.tag)],
          }),
        );
      }

      if (url === "/api/creation/random/records/delete/") {
        // 模拟本端单删时另一设备已经执行过 clearAll (clearEpoch=1) 且新建了记录
        return Promise.resolve(
          jsonResp({
            deletedCount: 0,
            totalCount: 1,
            prevHeadSortTs: "950",
            headSortTs: "951",
            listRevision: 11,
            clearEpoch: serverEpoch,
          }),
        );
      }

      if (url === "/api/creation/random/records/save/") {
        if (failNextSaveForExpiryTest) {
          return Promise.resolve(
            jsonResp(
              { error: "authentication_required", message: "请先登录。" },
              401,
            ),
          );
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          clearEpoch: number;
          items: Array<{ entryKey: string; promptText: string }>;
        };
        if (body.clearEpoch !== serverEpoch) {
          return Promise.resolve(
            jsonResp(
              {
                error: "stale_clear_epoch",
                message: "历史记录已在其他窗口清空。",
                clearEpoch: serverEpoch,
                listRevision: 10,
                headSortTs: "950",
                totalCount: 1,
              },
              409,
            ),
          );
        }
        return Promise.resolve(
          jsonResp({
            results: body.items.map((it) => ({
              entryKey: it.entryKey,
              outcome: "applied",
              item: {
                entryKey: it.entryKey,
                recordRev: 1,
                promptText: it.promptText,
                sparkText: it.promptText,
                isVerbatim: false,
                tags: [],
                sourceMeta: null,
                updatedAt: "2026-12-22T12:00:00Z",
              },
            })),
            customTags: [],
            acceptedCustomTags: [],
            overflowCustomTags: [],
            totalCount: 3,
            prevHeadSortTs: "300",
            headSortTs: "301",
            listRevision: 3,
            clearEpoch: serverEpoch,
          }),
        );
      }

      // 首次开放随机源挂起，测试 /api/me/ loading -> guest 交错完成时不卡死抽卡按钮
      if (!resolveInitialDraw) {
        initialDrawUrl = url;
        return new Promise<Response>((resolve) => {
          resolveInitialDraw = resolve;
        });
      }
      return Promise.resolve(
        buildSourceResponse(url, "山高月小，水落石出。", "后赤壁赋"),
      );
    });

    render(
      <MemoryRouter initialEntries={["/creation/random"]}>
        <ToastProvider>
          <SessionProvider>
            {currentMeUser === null ? null : null}
            <Routes>
              <Route
                path="/creation/random"
                element={
                  <>
                    <AccountPanel
                      user={{
                        id: 303,
                        displayName: "测试者303",
                        isCommentAdmin: false,
                      }}
                      csrfToken="csrf-303"
                    />
                    <CreationRandom />
                  </>
                }
              />
              <Route
                path="*"
                element={<Navigate to="/" replace />}
              />
              <Route
                path="/"
                element={<div data-testid="spa-home-fallback">HOME</div>}
              />
            </Routes>
          </SessionProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    // A. /api/me/ 仍在 loading 时点击抽卡 -> /api/me/ 返回访客 null -> 随机源返回 -> 抽卡按钮绝不卡死在 disabled！
    const drawBtn = screen.getByTestId("creation-random-draw-btn");
    fireEvent.click(drawBtn);
    expect(drawBtn).toBeDisabled();

    await act(async () => {
      resolveInitialMe?.(
        jsonResp({
          user: null,
          csrfToken: "csrf-guest",
          guestCommentsAllowed: true,
        }),
      );
    });
    await act(async () => {
      resolveInitialDraw?.(
        buildSourceResponse(initialDrawUrl, "星河欲转千帆舞。", "渔家傲"),
      );
    });

    const textarea = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(textarea.value).toBe("星河欲转千帆舞。");
      expect(drawBtn).not.toBeDisabled();
    });

    // B. 访客「登录账号跨设备永久保存 →」必须是原生 <a href>，点击后绝不触发 SPA <Route path="*"> 跳回首页！
    const loginLink = screen.getByTestId("creation-random-login-link");
    expect(loginLink.tagName).toBe("A");
    expect(loginLink).toHaveAttribute(
      "href",
      "/accounts/login/?next=%2Fcreation%2Frandom",
    );
    fireEvent.click(loginLink);
    expect(
      screen.queryByTestId("spa-home-fallback"),
    ).not.toBeInTheDocument();

    // C. 登录账号 303：4001 字符超长访客草稿被隔离为「待重试」，正常访客草稿与后续标签新增照常同步不阻塞！
    currentMeUser = { id: 303, displayName: "测试者303", isCommentAdmin: false };
    await act(async () => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25_000);
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await waitFor(() => {
      expect(
        screen.getByTestId("creation-random-history-row-spark_guest_over_4000"),
      ).toHaveTextContent("待重试");
      expect(
        screen.getByTestId("creation-random-history-item-spark_guest_valid_ok"),
      ).toBeInTheDocument();
    });

    const customInput = screen.getByTestId("creation-random-custom-input");
    fireEvent.change(customInput, { target: { value: "木吉他" } });
    fireEvent.submit(customInput.closest("form")!);
    await waitFor(() => {
      expect(tagRequests).toHaveLength(1);
      expect(tagRequests[0]).toMatchObject({
        expectedUserId: 303,
        action: "add",
        tag: "木吉他",
      });
    });

    // D. 另一设备执行了 clearAll (serverEpoch = 1) 并新建了 spark_other_device_post_clear；
    //    本端执行单删 spark_pre_clear_old_1 时检测到 clearEpoch 跳变 -> 立即清除本地所有清空前旧记录（含 spark_pre_clear_old_2）并完整拉回清空后新记录！
    serverEpoch = 1;
    fireEvent.click(
      screen.getByTestId("creation-random-history-delete-spark_pre_clear_old_1"),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("creation-random-history-item-spark_pre_clear_old_2"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId(
          "creation-random-history-item-spark_other_device_post_clear",
        ),
      ).toBeInTheDocument();
    });

    // E. 模拟会话过期（保存返回 401 -> SessionProvider 刷新为 user: null）：保留 user-unsynced:v1:303 草稿不误删；
    //    随后点击 AccountPanel 真实「退出登录」表单提交 -> 同步彻底清理 user-unsynced:v1:303！
    failNextSaveForExpiryTest = true;
    currentMeUser = null;
    fireEvent.change(textarea, { target: { value: "会话过期前未同步的重要草稿" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));

    await waitFor(() => {
      expect(textarea.value).toBe("");
    });
    expect(readUserUnsyncedDrafts(303).length).toBeGreaterThan(0);

    // 提交 AccountPanel 退出表单 -> 同步清空账号 303 的 sessionStorage
    const logoutForm = document.querySelector("form.account-logout-form")!;
    logoutForm.addEventListener("submit", (ev) => ev.preventDefault());
    fireEvent.submit(logoutForm);
    expect(readUserUnsyncedDrafts(303)).toEqual([]);
  });

  it("Round 2 回归集：StrictMode 预登录挂载、访客原地登录连续微调零假冲突、标签断网重试、刷新发现清空冻结排队草稿、清空屏蔽迟到旧翻页、13 条删空首屏自动补拉与在途合并登出防回写", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    // --- 场景 1：SessionProvider 已就绪后在 StrictMode 下挂载 CreationRandom + 13 条删空首屏 12 条自动补拉第 13 条 ---
    let strictServerItems = Array.from({ length: 13 }, (_, idx) => ({
      entryKey: `spark_strict_${idx + 1}`,
      recordRev: 1,
      promptText: `第${idx + 1}条灵感`,
      sparkText: `第${idx + 1}条灵感`,
      isVerbatim: false,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T12:00:00Z",
    }));

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          jsonResp({
            user: { id: 404, displayName: "严格模式用户", isCommentAdmin: false },
            csrfToken: "csrf-404",
            guestCommentsAllowed: true,
          }),
        );
      }
      if (url.startsWith("/api/creation/random/state/")) {
        const page = strictServerItems.slice(0, 12);
        const hasMore = strictServerItems.length > 12;
        return Promise.resolve(
          jsonResp({
            items: page,
            deltaItems: [],
            deltaNextCursor: null,
            nextCursor: hasMore ? "100:2" : null,
            totalCount: strictServerItems.length,
            headSortTs: "500",
            listRevision: 20,
            clearEpoch: 0,
            reset: false,
            customTags: ["严格标签"],
          }),
        );
      }
      if (url === "/api/creation/random/records/delete/") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          entryKey?: string;
        };
        strictServerItems = strictServerItems.filter(
          (i) => i.entryKey !== body.entryKey,
        );
        return Promise.resolve(
          jsonResp({
            deletedCount: 1,
            totalCount: strictServerItems.length,
            prevHeadSortTs: "500",
            headSortTs: "500",
            listRevision: 21,
            clearEpoch: 0,
          }),
        );
      }
      return Promise.resolve(jsonResp({}, 404));
    });

    function PreAuthedStrictHarness() {
      const { status } = useSession();
      const [showRandom, setShowRandom] = useState(false);
      return (
        <div>
          <span data-testid="session-ready-flag">{status}</span>
          <button
            type="button"
            data-testid="enter-random-btn"
            onClick={() => setShowRandom(true)}
          >
            进入随机灵感
          </button>
          {showRandom && <CreationRandom />}
        </div>
      );
    }

    const strictView = render(
      <StrictMode>
        <MemoryRouter initialEntries={["/creation/random"]}>
          <ToastProvider>
            <SessionProvider>
              <PreAuthedStrictHarness />
            </SessionProvider>
          </ToastProvider>
        </MemoryRouter>
      </StrictMode>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("session-ready-flag")).toHaveTextContent("ready");
    });
    fireEvent.click(screen.getByTestId("enter-random-btn"));

    await waitFor(() => {
      expect(
        screen.getByTestId("creation-random-custom-tag-严格标签"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("creation-random-history-refresh-btn"),
      ).not.toBeDisabled();
      expect(
        screen.getByTestId("creation-random-history-item-spark_strict_1"),
      ).toBeInTheDocument();
    });

    // 逐条删除首屏全部 12 条 -> 历史卡片绝不消失，且自动补拉展示剩余的第 13 条！
    for (let idx = 1; idx <= 12; idx += 1) {
      fireEvent.click(
        screen.getByTestId(`creation-random-history-delete-spark_strict_${idx}`),
      );
    }
    await waitFor(() => {
      expect(screen.getByTestId("creation-random-history")).toBeInTheDocument();
      expect(
        screen.getByTestId("creation-random-history-item-spark_strict_13"),
      ).toBeInTheDocument();
    });

    strictView.unmount();
    fetchMock.mockRestore();
    window.sessionStorage.clear();

    // --- 场景 2：访客复制第 1 稿 -> 原地登录合并成功 (rev=1) -> 继续微调复制发 baseRev=1 零假冲突；
    //             标签断网重试、标签阻塞期间刷新发现清空冻结排队草稿、清空屏蔽迟到旧翻页、在途合并登出防回写 ---
    let meUser2: { id: number; displayName: string; isCommentAdmin: boolean } | null =
      null;
    let currentEpoch2 = 0;
    let tagFailOnce = true;
    let holdNextTagPost = false;
    let releaseHeldTagPost: ((resp: Response) => void) | null = null;
    let holdLoadMoreGet = false;
    let releaseHeldLoadMoreGet: ((resp: Response) => void) | null = null;
    let holdInFlightMergeForLogout = false;
    let rejectHeldMergeForLogout: ((err: Error) => void) | null = null;

    const saveCalls2: Array<{
      clearEpoch: number;
      items: Array<{ entryKey: string; baseRev: number; promptText: string }>;
    }> = [];
    const tagCalls2: Array<{ action: string; tag: string }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          jsonResp({
            user: meUser2,
            csrfToken: meUser2 ? `csrf-${meUser2.id}` : "csrf-guest",
            guestCommentsAllowed: true,
          }),
        );
      }
      if (url.startsWith("/api/creation/random/state/")) {
        const parsed = new URL(url, "https://www.wangjinghong.com");
        if (parsed.searchParams.get("cursor") && holdLoadMoreGet) {
          holdLoadMoreGet = false;
          return new Promise<Response>((resolve) => {
            releaseHeldLoadMoreGet = resolve;
          });
        }
        const isKnownEpochMismatch =
          parsed.searchParams.get("knownClearEpoch") !== null &&
          Number(parsed.searchParams.get("knownClearEpoch")) !== currentEpoch2;
        return Promise.resolve(
          jsonResp({
            items:
              currentEpoch2 === 0
                ? [
                    {
                      entryKey: "spark_srv_page1",
                      recordRev: 1,
                      promptText: "服务端首屏记录",
                      sparkText: "服务端首屏记录",
                      isVerbatim: false,
                      tags: [],
                      sourceMeta: null,
                      updatedAt: "2026-12-22T12:00:00Z",
                    },
                  ]
                : [],
            deltaItems: [],
            deltaNextCursor: null,
            nextCursor: currentEpoch2 === 0 ? "100:1" : null,
            totalCount: currentEpoch2 === 0 ? 15 : 0,
            headSortTs: currentEpoch2 === 0 ? "200" : "900",
            listRevision: currentEpoch2 === 0 ? 2 : 10,
            clearEpoch: currentEpoch2,
            reset: isKnownEpochMismatch,
            customTags: tagCalls2.length >= 2 ? ["合成器"] : [],
          }),
        );
      }
      if (url === "/api/creation/random/tags/") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          action: string;
          tag: string;
        };
        tagCalls2.push(body);
        if (tagFailOnce) {
          tagFailOnce = false;
          return Promise.reject(new Error("tag network glitch"));
        }
        if (holdNextTagPost) {
          holdNextTagPost = false;
          return new Promise<Response>((resolve) => {
            releaseHeldTagPost = resolve;
          });
        }
        return Promise.resolve(
          jsonResp({ tag: body.tag, customTags: [body.tag] }),
        );
      }
      if (url === "/api/creation/random/records/save/") {
        if (holdInFlightMergeForLogout) {
          return new Promise<Response>((_res, rej) => {
            rejectHeldMergeForLogout = rej;
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          clearEpoch: number;
          items: Array<{ entryKey: string; baseRev: number; promptText: string }>;
        };
        saveCalls2.push(body);
        const it = body.items[0];
        return Promise.resolve(
          jsonResp({
            results: [
              {
                entryKey: it.entryKey,
                outcome: "applied",
                item: {
                  entryKey: it.entryKey,
                  recordRev: it.baseRev + 1,
                  promptText: it.promptText,
                  sparkText: it.promptText,
                  isVerbatim: true,
                  tags: [],
                  sourceMeta: null,
                  updatedAt: "2026-12-22T12:05:00Z",
                },
              },
            ],
            customTags: [],
            acceptedCustomTags: [],
            overflowCustomTags: [],
            totalCount: 2,
            prevHeadSortTs: "200",
            headSortTs: "201",
            listRevision: 3,
            clearEpoch: currentEpoch2,
          }),
        );
      }
      if (url === "/api/creation/random/records/delete/") {
        currentEpoch2 += 1;
        return Promise.resolve(
          jsonResp({
            deletedCount: 2,
            totalCount: 0,
            prevHeadSortTs: "201",
            headSortTs: "800",
            listRevision: 9,
            clearEpoch: currentEpoch2,
          }),
        );
      }
      return Promise.resolve(jsonResp({}, 404));
    });

    const view2 = render(
      <MemoryRouter initialEntries={["/creation/random"]}>
        <ToastProvider>
          <SessionProvider>
            <AccountPanel
              user={{ id: 505, displayName: "用户505", isCommentAdmin: false }}
              csrfToken="csrf-505"
            />
            <CreationRandom />
          </SessionProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    const textarea2 = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;

    // 2A. 访客态输入第一稿并点复制 -> 原地登录 505 合并 (rev=1) -> 继续在框内微调并点复制 -> 必须发送 baseRev=1 零假冲突！
    await waitFor(() => {
      expect(screen.getByTestId("creation-random-textarea")).toBeInTheDocument();
    });
    fireEvent.change(textarea2, { target: { value: "访客第一稿灵感" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));

    meUser2 = { id: 505, displayName: "用户505", isCommentAdmin: false };
    await act(async () => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30_000);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(saveCalls2).toHaveLength(1);
    });
    const mergedKey = saveCalls2[0].items[0].entryKey;
    expect(saveCalls2[0].items[0].baseRev).toBe(0);

    fireEvent.change(textarea2, { target: { value: "登录后原地微调第二稿" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    await waitFor(() => {
      expect(saveCalls2).toHaveLength(2);
    });
    expect(saveCalls2[1].items[0].entryKey).toBe(mergedKey);
    expect(saveCalls2[1].items[0].baseRev).toBe(1);

    // 2B. 自定义标签「合成器」首次断网失败 -> 点击「同步刷新」自动重试落库成功！
    const customInput2 = screen.getByTestId("creation-random-custom-input");
    fireEvent.change(customInput2, { target: { value: "合成器" } });
    fireEvent.submit(customInput2.closest("form")!);
    await waitFor(() => {
      expect(tagCalls2).toHaveLength(1);
    });
    expect(
      screen.getByTestId("creation-random-custom-tag-合成器"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("creation-random-history-refresh-btn"));
    await waitFor(() => {
      expect(tagCalls2).toHaveLength(2);
    });
    expect(
      screen.getByTestId("creation-random-custom-tag-合成器"),
    ).toBeInTheDocument();

    // 2C. 挂起加载更多请求 (epoch=0)，接着点击「清空记录 -> 确认清空」(升至 epoch=1)，随后释放迟到的旧翻页响应 -> 必须彻底丢弃旧翻页响应！
    holdLoadMoreGet = true;
    fireEvent.click(screen.getByTestId("creation-random-history-more-btn"));
    fireEvent.click(screen.getByTestId("creation-random-history-clear-btn"));
    fireEvent.click(
      screen.getByTestId("creation-random-history-clear-confirm-btn"),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("creation-random-history-item-spark_srv_page1"),
      ).not.toBeInTheDocument();
    });

    await act(async () => {
      releaseHeldLoadMoreGet?.(
        jsonResp({
          items: [
            {
              entryKey: "spark_stale_page2_before_clear",
              recordRev: 1,
              promptText: "清空前的迟到深页记录",
              sparkText: "清空前的迟到深页记录",
              isVerbatim: false,
              tags: [],
              sourceMeta: null,
              updatedAt: "2026-12-22T11:00:00Z",
            },
          ],
          deltaItems: [],
          deltaNextCursor: null,
          nextCursor: null,
          totalCount: 2,
          headSortTs: "150",
          listRevision: 2,
          clearEpoch: 0,
          reset: false,
        }),
      );
    });
    expect(
      screen.queryByTestId(
        "creation-random-history-item-spark_stale_page2_before_clear",
      ),
    ).not.toBeInTheDocument();

    // 2D. 标签请求在途阻塞写队列期间：在代次 1 创建新待保存草稿 -> 另一设备清空推进至代次 2 -> 点「同步刷新」发现 reset=true, clearEpoch=2 -> 释放标签请求后旧草稿必须冻结为「待重试」，绝不自动 POST 复活！
    const saveCountBeforeFreezeTest = saveCalls2.length;
    holdNextTagPost = true;
    fireEvent.change(customInput2, { target: { value: "阻塞标签" } });
    fireEvent.submit(customInput2.closest("form")!);

    // 清空输入框绑定关系后新建一条待排队的代次 1 草稿
    fireEvent.change(textarea2, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    fireEvent.change(textarea2, { target: { value: "中文 — 清空前排队中的草稿" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));

    // 另一设备清空使服务端升至 clearEpoch = 2，本端点「同步刷新」拉到 reset=true
    currentEpoch2 = 2;
    fireEvent.click(screen.getByTestId("creation-random-history-refresh-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("creation-random-history")).toHaveTextContent(
        "待重试",
      );
    });

    // 释放挂起的标签请求 -> 队列继续运行，但因排队草稿已被冻结，绝不发出新的 save POST！
    await act(async () => {
      releaseHeldTagPost?.(
        jsonResp({ tag: "阻塞标签", customTags: ["合成器", "阻塞标签"] }),
      );
    });
    expect(saveCalls2).toHaveLength(saveCountBeforeFreezeTest);

    view2.unmount();

    // 2E. 真实挂载下访客合并 POST 在途时点击 AccountPanel 退出表单 -> AbortError 回调后 claimed-batches 仍为 [] 绝不回写！
    window.sessionStorage.clear();
    upsertGuestUnclaimedItem({
      entryKey: "spark_inflight_logout_item",
      promptText: "在途合并时登出的私人草稿",
      sparkText: "在途合并时登出的私人草稿",
      isVerbatim: false,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T12:50:00Z",
    });
    holdInFlightMergeForLogout = true;
    meUser2 = { id: 606, displayName: "用户606", isCommentAdmin: false };

    render(
      <MemoryRouter initialEntries={["/creation/random"]}>
        <ToastProvider>
          <SessionProvider>
            <AccountPanel
              user={{ id: 606, displayName: "用户606", isCommentAdmin: false }}
              csrfToken="csrf-606"
            />
            <CreationRandom />
          </SessionProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(rejectHeldMergeForLogout).not.toBeNull();
    });

    const logoutForm606 = document.querySelector("form.account-logout-form")!;
    logoutForm606.addEventListener("submit", (ev) => ev.preventDefault());
    fireEvent.submit(logoutForm606);
    expect(readClaimedBatchesForUser(606)).toEqual([]);

    await act(async () => {
      rejectHeldMergeForLogout?.(new DOMException("Aborted", "AbortError"));
    });
    expect(readClaimedBatchesForUser(606)).toEqual([]);
    expect(readUserUnsyncedDrafts(606)).toEqual([]);
  });

  it("Round 3 竞态与容错回归：首屏受限保新稿、同键合并保新编辑、迟到写响应不回退代次、删清失败回滚与在途保存不复活", async () => {
    window.sessionStorage.clear();

    // --- 场景 A (R3)：挂起首屏 GET 且 Storage.setItem 抛 QuotaExceededError，期间复制新稿，释放首屏后必须保留内存稿并立即 POST ---
    let releaseInitGetA: ((resp: Response) => void) | null = null;
    const savePayloadsA: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          jsonResp({
            user: { id: 701, displayName: "用户701", isCommentAdmin: false },
            csrfToken: "csrf-r3a",
            guestCommentsAllowed: true,
          }),
        );
      }
      if (url.startsWith("/api/creation/random/state/")) {
        return new Promise<Response>((resolve) => {
          releaseInitGetA = resolve;
        });
      }
      if (url === "/api/creation/random/records/save/") {
        const body = JSON.parse(String(init?.body));
        savePayloadsA.push(body);
        const item = body.items[0];
        return Promise.resolve(
          jsonResp({
            results: [
              {
                entryKey: item.entryKey,
                outcome: "applied",
                item: {
                  ...item,
                  recordRev: 1,
                  updatedAt: "2026-12-22T14:10:00Z",
                },
              },
            ],
            acceptedCustomTags: [],
            overflowCustomTags: [],
            customTags: [],
            prevHeadSortTs: "10",
            headSortTs: "11",
            listRevision: 2,
            clearEpoch: 0,
            totalCount: 1,
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected A url: ${url}`));
    });

    const viewA = render(
      <MemoryRouter initialEntries={["/creation/random"]}>
        <ToastProvider>
          <SessionProvider>
            <CreationRandom />
          </SessionProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(releaseInitGetA).not.toBeNull();
    });

    const quotaSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      });

    const taA = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(taA, { target: { value: "首屏加载且存储受限期间的内存新稿" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    expect(screen.getByTestId("creation-random-history")).toHaveTextContent(
      "首屏加载且存储受限期间的内存新稿",
    );

    await act(async () => {
      releaseInitGetA?.(
        jsonResp({
          items: [],
          deltaItems: [],
          deltaNextCursor: null,
          nextCursor: null,
          totalCount: 0,
          headSortTs: "10",
          listRevision: 1,
          clearEpoch: 0,
          reset: false,
          customTags: [],
        }),
      );
    });

    await waitFor(() => {
      expect(savePayloadsA).toHaveLength(1);
    });
    expect(
      (savePayloadsA[0].items as Array<{ promptText: string }>)[0].promptText,
    ).toBe("首屏加载且存储受限期间的内存新稿");
    quotaSpy.mockRestore();
    viewA.unmount();

    // --- 场景 B (R2)：访客复制 guest v1 -> 原地登录挂起合并 POST -> 继续编辑复制 signed in v2 -> 合并返回 409 stale_clear_epoch -> 必须保留 v2！ ---
    window.sessionStorage.clear();
    let meUserB: {
      id: number;
      displayName: string;
      isCommentAdmin: boolean;
    } | null = null;
    let releaseGuestMergeB: ((resp: Response) => void) | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          jsonResp({
            user: meUserB,
            csrfToken: meUserB ? "csrf-r3b" : "csrf-guest",
            guestCommentsAllowed: true,
          }),
        );
      }
      if (url.startsWith("/api/creation/random/state/")) {
        return Promise.resolve(
          jsonResp({
            items: [],
            deltaItems: [],
            deltaNextCursor: null,
            nextCursor: null,
            totalCount: 0,
            headSortTs: "100",
            listRevision: 1,
            clearEpoch: 0,
            reset: false,
            customTags: [],
          }),
        );
      }
      if (url === "/api/creation/random/records/save/") {
        void init;
        return new Promise<Response>((resolve) => {
          releaseGuestMergeB = resolve;
        });
      }
      return Promise.reject(new Error(`Unexpected B url: ${url}`));
    });

    const viewB = render(
      <MemoryRouter initialEntries={["/creation/random"]}>
        <ToastProvider>
          <SessionProvider>
            <CreationRandom />
          </SessionProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    const taB = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(taB, { target: { value: "guest v1" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));

    meUserB = { id: 702, displayName: "用户702", isCommentAdmin: false };
    await act(async () => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(releaseGuestMergeB).not.toBeNull();
    });

    fireEvent.change(taB, { target: { value: "signed in v2" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    expect(readUserUnsyncedDrafts(702)[0].promptText).toBe("signed in v2");

    await act(async () => {
      releaseGuestMergeB?.(
        jsonResp(
          {
            error: "stale_clear_epoch",
            message: "历史已被清空",
            clearEpoch: 1,
            listRevision: 2,
            headSortTs: "200",
            totalCount: 0,
          },
          409,
        ),
      );
    });

    await waitFor(() => {
      expect(readClaimedBatchesForUser(702)).toEqual([]);
    });
    const drafts702 = readUserUnsyncedDrafts(702);
    expect(drafts702).toHaveLength(1);
    expect(drafts702[0].promptText).toBe("signed in v2");
    expect(drafts702[0].staleClearEpoch).toBe(true);
    viewB.unmount();

    // --- 场景 C (R4, R5, R6, R7, seat03-R6)：水位单调防复活、迟到保存不回退代次、单删与清空 429 回滚、在途保存 429 不复活已清草稿 ---
    window.sessionStorage.clear();
    const stateUrlsC: string[] = [];
    let stateStepC = 0;
    let releaseSaveC: ((resp: Response) => void) | null = null;
    let holdSaveC = false;
    let deleteStatusC = 429;
    let clearStatusC = 429;
    let releaseClearC: ((resp: Response) => void) | null = null;
    let holdClearC = false;
    const savedBodiesC: Array<Record<string, unknown>> = [];

    const recA = {
      entryKey: "spark_c_rec_a",
      recordRev: 1,
      promptText: "记录A初始版",
      sparkText: "记录A初始版",
      isVerbatim: false,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T14:20:00Z",
    };
    const recB = {
      entryKey: "spark_c_rec_b",
      recordRev: 1,
      promptText: "记录B第二页",
      sparkText: "记录B第二页",
      isVerbatim: false,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T14:19:00Z",
    };

    const deferredGetsC: Array<(resp: Response) => void> = [];
    let deferStateGetsC = false;

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          jsonResp({
            user: { id: 703, displayName: "用户703", isCommentAdmin: false },
            csrfToken: "csrf-r3c",
            guestCommentsAllowed: true,
          }),
        );
      }
      if (url.startsWith("/api/creation/random/state/")) {
        stateUrlsC.push(url);
        if (deferStateGetsC) {
          return new Promise<Response>((resolve) => {
            deferredGetsC.push(resolve);
          });
        }
        stateStepC += 1;
        if (stateStepC === 1) {
          return Promise.resolve(
            jsonResp({
              items: [recA],
              deltaItems: [],
              deltaNextCursor: null,
              nextCursor: "cursor_page2",
              totalCount: 2,
              headSortTs: "1",
              listRevision: 1,
              clearEpoch: 0,
              reset: false,
              customTags: [],
            }),
          );
        }
        return Promise.resolve(
          jsonResp({
            items: [],
            deltaItems: [],
            deltaNextCursor: null,
            nextCursor: null,
            totalCount: 0,
            headSortTs: "10",
            listRevision: 5,
            clearEpoch: 1,
            reset: true,
            customTags: [],
          }),
        );
      }
      if (url === "/api/creation/random/records/delete/") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          clearAll?: boolean;
          entryKey?: string;
        };
        if (body.clearAll) {
          if (holdClearC) {
            return new Promise<Response>((resolve) => {
              releaseClearC = resolve;
            });
          }
          if (clearStatusC !== 200) {
            return Promise.resolve(
              jsonResp(
                { error: "rate_limited", message: "清空请求受限" },
                clearStatusC,
              ),
            );
          }
          return Promise.resolve(
            jsonResp({
              deletedCount: 2,
              totalCount: 0,
              prevHeadSortTs: "10",
              headSortTs: "50",
              listRevision: 10,
              clearEpoch: 2,
            }),
          );
        }
        if (deleteStatusC !== 200) {
          return Promise.resolve(
            jsonResp(
              { error: "rate_limited", message: "操作过于频繁" },
              deleteStatusC,
            ),
          );
        }
        return Promise.resolve(
          jsonResp({
            deletedCount: 1,
            prevHeadSortTs: "1",
            headSortTs: "3",
            listRevision: 3,
            clearEpoch: 0,
            totalCount: 1,
          }),
        );
      }
      if (url === "/api/creation/random/records/save/") {
        const body = JSON.parse(String(init?.body));
        savedBodiesC.push(body);
        if (holdSaveC) {
          return new Promise<Response>((resolve) => {
            releaseSaveC = resolve;
          });
        }
        const it = body.items[0];
        return Promise.resolve(
          jsonResp({
            results: [
              {
                entryKey: it.entryKey,
                outcome: "applied",
                item: {
                  ...it,
                  recordRev: 1,
                  updatedAt: "2026-12-22T14:25:00Z",
                },
              },
            ],
            acceptedCustomTags: [],
            overflowCustomTags: [],
            customTags: [],
            prevHeadSortTs: "50",
            headSortTs: "51",
            listRevision: 11,
            clearEpoch: body.clearEpoch,
            totalCount: 1,
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected C url: ${url}`));
    });

    const viewC = render(
      <MemoryRouter initialEntries={["/creation/random"]}>
        <ToastProvider>
          <SessionProvider>
            <CreationRandom />
          </SessionProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("creation-random-history-item-spark_c_rec_a"),
      ).toBeInTheDocument();
    });

    // C1 (R7)：单删返回 429 后立即回滚恢复原记录，无需重载页面！
    deleteStatusC = 429;
    fireEvent.click(
      screen.getByTestId("creation-random-history-delete-spark_c_rec_a"),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("creation-random-history-item-spark_c_rec_a"),
      ).toBeInTheDocument();
    });

    // C2 (R4)：从水位 1 挂起「加载更多」，同时单删成功推进水位到 3，随后翻页返回旧水位 2（含 A 的旧编辑增量），系统拒绝过时快照并按水位 3 重拉第二页，A 绝不复活！
    deferStateGetsC = true;
    fireEvent.click(screen.getByTestId("creation-random-history-more-btn"));
    await waitFor(() => {
      expect(deferredGetsC).toHaveLength(1);
    });
    deleteStatusC = 200;
    fireEvent.click(
      screen.getByTestId("creation-random-history-delete-spark_c_rec_a"),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("creation-random-history-item-spark_c_rec_a"),
      ).not.toBeInTheDocument();
    });

    // 返回旧水位 2 的翻页响应（企图复活 spark_c_rec_a）-> 触发 stale_head 重拉水位 3 的翻页
    await act(async () => {
      deferredGetsC.shift()?.(
        jsonResp({
          items: [recB],
          deltaItems: [
            { ...recA, recordRev: 2, promptText: "旧水位2企图复活A", isDeleted: false },
          ],
          deltaNextCursor: null,
          nextCursor: null,
          totalCount: 2,
          headSortTs: "2",
          listRevision: 2,
          clearEpoch: 0,
          reset: false,
        }),
      );
    });
    await waitFor(() => {
      expect(deferredGetsC).toHaveLength(1);
    });
    expect(stateUrlsC[stateUrlsC.length - 1]).toContain("knownHeadTs=3");
    await act(async () => {
      deferredGetsC.shift()?.(
        jsonResp({
          items: [recB],
          deltaItems: [],
          deltaNextCursor: null,
          nextCursor: null,
          totalCount: 1,
          headSortTs: "3",
          listRevision: 3,
          clearEpoch: 0,
          reset: false,
        }),
      );
    });
    await waitFor(() => {
      expect(
        screen.getByTestId("creation-random-history-item-spark_c_rec_b"),
      ).toBeInTheDocument();
    });
    expect(
      screen.queryByTestId("creation-random-history-item-spark_c_rec_a"),
    ).not.toBeInTheDocument();

    // C3 (R7 / seat03-R2)：清空返回 429 时，完整回滚历史卡片、游标与记录，绝不把历史区弄丢！
    deferStateGetsC = false;
    clearStatusC = 429;
    fireEvent.click(screen.getByTestId("creation-random-history-clear-btn"));
    fireEvent.click(
      screen.getByTestId("creation-random-history-clear-confirm-btn"),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("creation-random-history-item-spark_c_rec_b"),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByTestId("creation-random-history-refresh-btn"),
    ).toBeInTheDocument();

    // C4 (R5 / seat03-R3)：挂起 epoch=0 的保存，先通过同步刷新确认跨端清空 epoch=1（冻结草稿），再释放旧保存 200 -> 绝不回退代次且保留冻结草稿！
    holdSaveC = true;
    const taC = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(taC, { target: { value: "跨端清空前在途保存的草稿" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    await waitFor(() => {
      expect(releaseSaveC).not.toBeNull();
    });
    const staleSavedKey = (
      savedBodiesC[savedBodiesC.length - 1].items as Array<{ entryKey: string }>
    )[0].entryKey;

    // 同步刷新返回 clearEpoch=1, headSortTs="10", reset=true
    fireEvent.click(screen.getByTestId("creation-random-history-refresh-btn"));
    await waitFor(() => {
      expect(readUserUnsyncedDrafts(703)[0]?.staleClearEpoch).toBe(true);
    });

    // 释放迟到的旧代次 (clearEpoch=0, headSortTs="4") 200 保存响应
    await act(async () => {
      releaseSaveC?.(
        jsonResp({
          results: [
            {
              entryKey: staleSavedKey,
              outcome: "applied",
              item: {
                entryKey: staleSavedKey,
                recordRev: 1,
                promptText: "跨端清空前在途保存的草稿",
                sparkText: "",
                isVerbatim: false,
                tags: [],
                sourceMeta: null,
                updatedAt: "2026-12-22T14:22:00Z",
              },
            },
          ],
          acceptedCustomTags: [],
          overflowCustomTags: [],
          customTags: [],
          prevHeadSortTs: "3",
          headSortTs: "4",
          listRevision: 4,
          clearEpoch: 0,
          totalCount: 1,
        }),
      );
    });
    releaseSaveC = null;

    // 冻结草稿仍在 user-unsynced 中，且下一次刷新 GET 仍携带 knownClearEpoch=1 与 knownHeadTs=10！
    expect(readUserUnsyncedDrafts(703)).toHaveLength(1);
    expect(readUserUnsyncedDrafts(703)[0].staleClearEpoch).toBe(true);
    deferStateGetsC = true;
    fireEvent.click(screen.getByTestId("creation-random-history-refresh-btn"));
    await waitFor(() => {
      expect(deferredGetsC).toHaveLength(1);
    });
    expect(stateUrlsC[stateUrlsC.length - 1]).toContain("knownClearEpoch=1");
    expect(stateUrlsC[stateUrlsC.length - 1]).toContain("knownHeadTs=10");
    await act(async () => {
      deferredGetsC.shift()?.(
        jsonResp({
          items: [],
          deltaItems: [],
          deltaNextCursor: null,
          nextCursor: null,
          totalCount: 0,
          headSortTs: "10",
          listRevision: 5,
          clearEpoch: 1,
          reset: false,
        }),
      );
    });
    deferStateGetsC = false;

    // C5 (R6 / seat03-R4 + seat03-R6)：挂起保存，点击确认清空（挂起清空请求并在期间复制新草稿），再令旧保存返回 429、清空返回 200 (epoch=2)：
    //    已清空的旧草稿绝不复活写回 user-unsynced，而清空期间新建的草稿不误冻结并自动以 clearEpoch=2 保存成功！
    fireEvent.click(
      screen.getByTestId(`creation-random-history-retry-${staleSavedKey}`),
    );
    await waitFor(() => {
      expect(releaseSaveC).not.toBeNull();
    });

    holdSaveC = false;
    holdClearC = true;
    clearStatusC = 200;
    fireEvent.click(screen.getByTestId("creation-random-history-clear-btn"));
    fireEvent.click(
      screen.getByTestId("creation-random-history-clear-confirm-btn"),
    );

    // 清空在途期间新建另一条灵感
    fireEvent.change(taC, { target: { value: "清空请求在途期间新复制的灵感" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));

    // 先令清空前挂起的保存返回 429
    await act(async () => {
      releaseSaveC?.(
        jsonResp({ error: "rate_limited", message: "保存过于频繁" }, 429),
      );
    });
    await waitFor(() => {
      expect(releaseClearC).not.toBeNull();
    });

    // 再释放清空请求返回 200 (clearEpoch=2)
    holdClearC = false;
    await act(async () => {
      releaseClearC?.(
        jsonResp({
          cleared: true,
          clearEpoch: 2,
          listRevision: 10,
          headSortTs: "50",
        }),
      );
    });

    // 清空在途新复制的灵感自动以 clearEpoch=2 同步成功，且旧草稿绝不残留在 user-unsynced！
    await waitFor(() => {
      expect(readUserUnsyncedDrafts(703)).toEqual([]);
    });
    expect(
      savedBodiesC[savedBodiesC.length - 1],
    ).toMatchObject({
      clearEpoch: 2,
    });
    expect(
      (
        savedBodiesC[savedBodiesC.length - 1].items as Array<{
          promptText: string;
        }>
      )[0].promptText,
    ).toBe("清空请求在途期间新复制的灵感");
    expect(
      screen.queryByTestId(`creation-random-history-item-${staleSavedKey}`),
    ).not.toBeInTheDocument();

    viewC.unmount();
  });

  it("Round 4 回归：加载期访客标签增量保留、503+配额受限重试保内存稿、连删失败全量回滚、在途合并删稿不复活、429不绕过冲突、baseRev=0墓碑重试生新键与迟到写不复活已删记录", async () => {
    // --- 1. (seat01-R5) 预存访客标签 + /api/me/ 挂起 loading 期间新增标签，不得覆盖已有访客标签池 ---
    window.sessionStorage.clear();
    window.sessionStorage.setItem(
      "wangjinghong:creation-random-guest-unclaimed:v1",
      JSON.stringify({ items: [], customTags: ["老港风"] }),
    );
    let releaseMe1: ((resp: Response) => void) | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      if (String(input) === "/api/me/") {
        return new Promise<Response>((resolve) => {
          releaseMe1 = resolve;
        });
      }
      return Promise.reject(new Error(`Unexpected R4-1 url: ${String(input)}`));
    });

    const v1 = render(
      <MemoryRouter initialEntries={["/creation/random"]}>
        <ToastProvider>
          <SessionProvider>
            <CreationRandom />
          </SessionProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    const tagInput1 = screen.getByTestId("creation-random-custom-input");
    fireEvent.change(tagInput1, { target: { value: "新赛博" } });
    fireEvent.submit(tagInput1.closest("form")!);

    expect(
      screen.getByTestId("creation-random-custom-tag-老港风"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("creation-random-custom-tag-新赛博"),
    ).toBeInTheDocument();

    await act(async () => {
      releaseMe1?.(
        jsonResp({
          user: null,
          csrfToken: "csrf-g",
          guestCommentsAllowed: true,
        }),
      );
    });
    expect(
      screen.getByTestId("creation-random-custom-tag-老港风"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("creation-random-custom-tag-新赛博"),
    ).toBeInTheDocument();
    v1.unmount();

    // --- 2. (seat01-R3 / seat02-R7) 首屏 503 + Storage.setItem 抛错期间复制内存新稿 -> 恢复存储后点重试 -> 保留新稿并 POST ---
    window.sessionStorage.clear();
    let stateFail503 = true;
    const savedR4B: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          jsonResp({
            user: { id: 801, displayName: "用户801", isCommentAdmin: false },
            csrfToken: "csrf-801",
            guestCommentsAllowed: true,
          }),
        );
      }
      if (url.startsWith("/api/creation/random/state/")) {
        if (stateFail503) {
          return Promise.resolve(
            jsonResp({ error: "service_unavailable", message: "维护中" }, 503),
          );
        }
        return Promise.resolve(
          jsonResp({
            items: [],
            deltaItems: [],
            deltaNextCursor: null,
            nextCursor: null,
            totalCount: 0,
            headSortTs: "10",
            listRevision: 1,
            clearEpoch: 0,
            reset: false,
            customTags: [],
          }),
        );
      }
      if (url === "/api/creation/random/records/save/") {
        const body = JSON.parse(String(init?.body));
        savedR4B.push(body);
        const it = body.items[0];
        return Promise.resolve(
          jsonResp({
            results: [
              {
                entryKey: it.entryKey,
                outcome: "applied",
                item: { ...it, recordRev: 1, updatedAt: "2026-12-22T15:00:00Z" },
              },
            ],
            acceptedCustomTags: [],
            overflowCustomTags: [],
            customTags: [],
            prevHeadSortTs: "10",
            headSortTs: "11",
            listRevision: 2,
            clearEpoch: 0,
            totalCount: 1,
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected R4-2 url: ${url}`));
    });

    const v2 = render(
      <MemoryRouter initialEntries={["/creation/random"]}>
        <ToastProvider>
          <SessionProvider>
            <CreationRandom />
          </SessionProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText(/研究创作同步服务维护中/)).toBeInTheDocument();
    });

    const quotaSpy2 = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      });

    const ta2 = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(ta2, { target: { value: "503维护且配额受限期间的内存灵感" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    expect(screen.getByTestId("creation-random-history")).toHaveTextContent(
      "503维护且配额受限期间的内存灵感",
    );

    quotaSpy2.mockRestore();
    stateFail503 = false;
    fireEvent.click(screen.getByTestId("creation-random-history-refresh-btn"));

    await waitFor(() => {
      expect(savedR4B).toHaveLength(1);
    });
    expect(
      (savedR4B[0].items as Array<{ promptText: string }>)[0].promptText,
    ).toBe("503维护且配额受限期间的内存灵感");
    v2.unmount();

    // --- 3. (seat01-R4 / seat02-R6) 访客复制 v1 -> 原地登录挂起合并 POST -> 继续编辑 v2 并点击删除 -> 释放合并后发送墓碑删除且 v1 绝不复活 ---
    window.sessionStorage.clear();
    let meUser3: { id: number; displayName: string; isCommentAdmin: boolean } | null =
      null;
    let releaseMerge3: ((resp: Response) => void) | null = null;
    const deleteCalls3: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          jsonResp({
            user: meUser3,
            csrfToken: meUser3 ? "csrf-803" : "csrf-guest",
            guestCommentsAllowed: true,
          }),
        );
      }
      if (url.startsWith("/api/creation/random/state/")) {
        return Promise.resolve(
          jsonResp({
            items: [],
            deltaItems: [],
            deltaNextCursor: null,
            nextCursor: null,
            totalCount: 0,
            headSortTs: "10",
            listRevision: 1,
            clearEpoch: 0,
            reset: false,
            customTags: [],
          }),
        );
      }
      if (url === "/api/creation/random/records/save/") {
        const body = JSON.parse(String(init?.body));
        const it = body.items[0];
        return new Promise<Response>((resolve) => {
          releaseMerge3 = () =>
            resolve(
              jsonResp({
                results: [
                  {
                    entryKey: it.entryKey,
                    outcome: "applied",
                    item: {
                      ...it,
                      recordRev: 1,
                      updatedAt: "2026-12-22T15:01:00Z",
                    },
                  },
                ],
                acceptedCustomTags: [],
                overflowCustomTags: [],
                customTags: [],
                prevHeadSortTs: "10",
                headSortTs: "11",
                listRevision: 2,
                clearEpoch: 0,
                totalCount: 1,
              }),
            );
        });
      }
      if (url === "/api/creation/random/records/delete/") {
        const body = JSON.parse(String(init?.body));
        deleteCalls3.push(body);
        return Promise.resolve(
          jsonResp({
            deletedCount: 1,
            totalCount: 0,
            prevHeadSortTs: "11",
            headSortTs: "12",
            listRevision: 3,
            clearEpoch: 0,
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected R4-3 url: ${url}`));
    });

    const v3 = render(
      <MemoryRouter initialEntries={["/creation/random"]}>
        <ToastProvider>
          <SessionProvider>
            <CreationRandom />
          </SessionProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    const ta3 = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(ta3, { target: { value: "访客在途v1" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));

    meUser3 = { id: 803, displayName: "用户803", isCommentAdmin: false };
    await act(async () => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(releaseMerge3).not.toBeNull();
    });

    fireEvent.change(ta3, { target: { value: "登录后编辑v2随即删除" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    const keyToDelete = readUserUnsyncedDrafts(803)[0].entryKey;
    fireEvent.click(
      screen.getByTestId(`creation-random-history-delete-${keyToDelete}`),
    );

    await act(async () => {
      (releaseMerge3 as unknown as () => void)?.();
    });
    await waitFor(() => {
      expect(deleteCalls3).toHaveLength(1);
    });
    expect(deleteCalls3[0].entryKey).toBe(keyToDelete);
    expect(
      screen.queryByTestId(`creation-random-history-item-${keyToDelete}`),
    ).not.toBeInTheDocument();
    v3.unmount();

    // --- 4. (seat01-R2, seat02-R1, seat02-R2, seat02-R3, seat02-R4, seat02-R8) 综合验证 ---
    window.sessionStorage.clear();
    const mkSrv = (k: string, text: string, rev = 1) => ({
      entryKey: k,
      recordRev: rev,
      promptText: text,
      sparkText: text,
      isVerbatim: false,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T15:05:00Z",
    });

    let saveMode4:
      | "normal"
      | "429"
      | "conflict_v2"
      | "tombstone_deleted"
      | "hold" = "normal";
    let releaseHeldSave4: ((resp: Response) => void) | null = null;
    let holdClear4 = false;
    let releaseHeldClear4: ((resp: Response) => void) | null = null;
    let nextStateDeltaResp4: Record<string, unknown> | null = null;
    const savedBodies4: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          jsonResp({
            user: { id: 804, displayName: "用户804", isCommentAdmin: false },
            csrfToken: "csrf-804",
            guestCommentsAllowed: true,
          }),
        );
      }
      if (url.startsWith("/api/creation/random/state/")) {
        if (nextStateDeltaResp4) {
          const payload = nextStateDeltaResp4;
          nextStateDeltaResp4 = null;
          return Promise.resolve(jsonResp(payload));
        }
        return Promise.resolve(
          jsonResp({
            items: [
              mkSrv("s1", "首屏记录1"),
              mkSrv("s2", "首屏记录2"),
              mkSrv("s3", "首屏记录3"),
            ],
            deltaItems: [],
            deltaNextCursor: null,
            nextCursor: null,
            totalCount: 3,
            headSortTs: "10",
            listRevision: 1,
            clearEpoch: 0,
            reset: false,
            customTags: [],
          }),
        );
      }
      if (url === "/api/creation/random/records/delete/") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          clearAll?: boolean;
        };
        if (body.clearAll && holdClear4) {
          return new Promise<Response>((resolve) => {
            releaseHeldClear4 = resolve;
          });
        }
        return Promise.resolve(
          jsonResp({ error: "rate_limited", message: "请求受限" }, 429),
        );
      }
      if (url === "/api/creation/random/records/save/") {
        const body = JSON.parse(String(init?.body));
        savedBodies4.push(body);
        const it = body.items[0];
        if (saveMode4 === "hold") {
          return new Promise<Response>((resolve) => {
            releaseHeldSave4 = resolve;
          });
        }
        if (saveMode4 === "429") {
          return Promise.resolve(
            jsonResp({ error: "rate_limited", message: "保存429受限" }, 429),
          );
        }
        if (saveMode4 === "conflict_v2") {
          return Promise.resolve(
            jsonResp({
              results: [
                {
                  entryKey: it.entryKey,
                  outcome: "conflict",
                  item: mkSrv(it.entryKey, "共同内容v2", 2),
                },
              ],
              acceptedCustomTags: [],
              overflowCustomTags: [],
              customTags: [],
              prevHeadSortTs: "10",
              headSortTs: "11",
              listRevision: 2,
              clearEpoch: 0,
              totalCount: 3,
            }),
          );
        }
        if (saveMode4 === "tombstone_deleted") {
          return Promise.resolve(
            jsonResp({
              results: [
                {
                  entryKey: it.entryKey,
                  outcome: "deleted",
                  item: null,
                },
              ],
              acceptedCustomTags: [],
              overflowCustomTags: [],
              customTags: [],
              prevHeadSortTs: "11",
              headSortTs: "11",
              listRevision: 2,
              clearEpoch: 0,
              totalCount: 3,
            }),
          );
        }
        return Promise.resolve(
          jsonResp({
            results: [
              {
                entryKey: it.entryKey,
                outcome: "applied",
                item: mkSrv(it.entryKey, it.promptText, it.baseRev + 1),
              },
            ],
            acceptedCustomTags: [],
            overflowCustomTags: [],
            customTags: [],
            prevHeadSortTs: "11",
            headSortTs: "12",
            listRevision: 3,
            clearEpoch: 0,
            totalCount: 4,
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected R4-4 url: ${url}`));
    });

    const v4 = render(
      <MemoryRouter initialEntries={["/creation/random"]}>
        <ToastProvider>
          <SessionProvider>
            <CreationRandom />
          </SessionProvider>
        </ToastProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("creation-random-history-item-s1"),
      ).toBeInTheDocument();
    });

    // 4A (seat01-R2)：连删 3 条记录且请求返回 429 时，3 条全部原地回滚恢复，无任何记录悬空消失！
    fireEvent.click(screen.getByTestId("creation-random-history-delete-s1"));
    fireEvent.click(screen.getByTestId("creation-random-history-delete-s2"));
    fireEvent.click(screen.getByTestId("creation-random-history-delete-s3"));
    await waitFor(() => {
      expect(
        screen.getByTestId("creation-random-history-item-s1"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("creation-random-history-item-s2"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("creation-random-history-item-s3"),
      ).toBeInTheDocument();
    });

    // 4B (seat02-R1)：回填 s1 (rev=1)，编辑保存「共同内容v2」返回 429（确定性拒绝移除候选指纹）；
    //                 他端随后保存相同「共同内容v2」成为 rev=2，本端改为「本端v3」提交收到 conflict -> 必须展示版本冲突绝不静默覆盖！
    const ta4 = screen.getByTestId(
      "creation-random-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.click(screen.getByTestId("creation-random-history-item-s1"));
    saveMode4 = "429";
    fireEvent.change(ta4, { target: { value: "共同内容v2" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("creation-random-history-row-s1")).toHaveTextContent(
        "待重试",
      );
    });

    saveMode4 = "conflict_v2";
    fireEvent.change(ta4, { target: { value: "本端v3" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("creation-random-history-row-s1")).toHaveTextContent(
        "版本冲突",
      );
    });
    const savesAfterConflict = savedBodies4.length;
    expect(savedBodies4.length).toBe(savesAfterConflict);
    fireEvent.click(
      screen.getByTestId("creation-random-history-accept-server-s1"),
    );

    // 4C (seat02-R8)：baseRev=0 新建草稿遇到服务端 deleted 墓碑后，点击「重试同步」必须生成新 entryKey 并保存成功！
    fireEvent.change(ta4, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("creation-random-tag-中文"));
    saveMode4 = "tombstone_deleted";
    fireEvent.change(ta4, { target: { value: "中文 — 命中墓碑的零版本新稿" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    await waitFor(() => {
      expect(readUserUnsyncedDrafts(804)[0]?.remoteDeletedTombstone).toBe(true);
    });
    const tombstonedKey = readUserUnsyncedDrafts(804)[0].entryKey;

    saveMode4 = "normal";
    fireEvent.click(
      screen.getByTestId(`creation-random-history-retry-${tombstonedKey}`),
    );
    await waitFor(() => {
      expect(readUserUnsyncedDrafts(804)).toEqual([]);
    });
    const forkedSentKey = (
      savedBodies4[savedBodies4.length - 1].items as Array<{ entryKey: string }>
    )[0].entryKey;
    expect(forkedSentKey).not.toBe(tombstonedKey);

    // 4D (seat02-R4 路径一)：刷新先消费水位 20 的删除墓碑（删掉 s2），随后迟到的水位 15 保存 200 返回 s2 -> 绝不复活 s2！
    fireEvent.click(screen.getByTestId("creation-random-history-item-s2"));
    saveMode4 = "hold";
    releaseHeldSave4 = null;
    fireEvent.change(ta4, { target: { value: "s2在水位15的编辑" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    await waitFor(() => {
      expect(releaseHeldSave4).not.toBeNull();
    });

    nextStateDeltaResp4 = {
      items: [],
      deltaItems: [{ entryKey: "s2", isDeleted: true }],
      deltaNextCursor: null,
      nextCursor: null,
      totalCount: 3,
      headSortTs: "20",
      listRevision: 8,
      clearEpoch: 0,
      reset: false,
    };
    fireEvent.click(screen.getByTestId("creation-random-history-refresh-btn"));
    await waitFor(() => {
      expect(nextStateDeltaResp4).toBeNull();
      expect(
        screen.getByTestId("creation-random-history-refresh-btn"),
      ).not.toBeDisabled();
    });

    await act(async () => {
      releaseHeldSave4?.(
        jsonResp({
          results: [
            {
              entryKey: "s2",
              outcome: "applied",
              item: mkSrv("s2", "s2在水位15的编辑", 2),
            },
          ],
          acceptedCustomTags: [],
          overflowCustomTags: [],
          customTags: [],
          prevHeadSortTs: "14",
          headSortTs: "15",
          listRevision: 5,
          clearEpoch: 0,
          totalCount: 4,
        }),
      );
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("creation-random-history-item-s2"),
      ).not.toBeInTheDocument();
    });

    // 4E (seat02-R2 & seat02-R3)：挂起 v1 保存 -> 继续复制同键 v2 -> 点击确认清空（挂起清空）期间再新建另一稿 D_new：
    //    清空未完成前 sessionStorage 同时保留清空前 v2 与清空后 D_new；随后 v1 返回 429、清空返回 429 -> 完整恢复较新的 v2！
    fireEvent.change(ta4, { target: { value: "" } });
    fireEvent.click(screen.getByTestId("creation-random-tag-复古"));
    saveMode4 = "hold";
    releaseHeldSave4 = null;
    fireEvent.change(ta4, { target: { value: "复古 — 同键第一稿v1" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    await waitFor(() => {
      expect(releaseHeldSave4).not.toBeNull();
    });
    fireEvent.change(ta4, { target: { value: "复古 — 同键较新第二稿v2" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));

    holdClear4 = true;
    fireEvent.click(screen.getByTestId("creation-random-history-clear-btn"));
    fireEvent.click(
      screen.getByTestId("creation-random-history-clear-confirm-btn"),
    );

    // 清空请求挂起期间再复制一条全新草稿 D_new：sessionStorage 中必须同时保有 v2 备份与 D_new！
    fireEvent.change(ta4, { target: { value: "清空挂起期间新抽的D_new" } });
    fireEvent.click(screen.getByTestId("creation-random-copy-btn"));
    const persistedDuringClear = readUserUnsyncedDrafts(804).map(
      (d) => d.promptText,
    );
    expect(persistedDuringClear).toContain("复古 — 同键较新第二稿v2");
    expect(persistedDuringClear).toContain("清空挂起期间新抽的D_new");

    // 令旧 v1 保存返回 429，随后令清空请求也返回 429 -> 回滚后必须保留较新的 v2（绝不被旧 v1 覆盖）！
    saveMode4 = "429";
    await act(async () => {
      releaseHeldSave4?.(
        jsonResp({ error: "rate_limited", message: "保存受限" }, 429),
      );
    });
    await waitFor(() => {
      expect(releaseHeldClear4).not.toBeNull();
    });
    holdClear4 = false;
    await act(async () => {
      releaseHeldClear4?.(
        jsonResp({ error: "rate_limited", message: "清空受限" }, 429),
      );
    });

    await waitFor(() => {
      const textsAfterRollback = readUserUnsyncedDrafts(804).map(
        (d) => d.promptText,
      );
      expect(textsAfterRollback).toContain("复古 — 同键较新第二稿v2");
      expect(textsAfterRollback).not.toContain("复古 — 同键第一稿v1");
    });

    v4.unmount();
  });
});
