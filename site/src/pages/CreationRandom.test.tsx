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
      .querySelectorAll("button");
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
});
