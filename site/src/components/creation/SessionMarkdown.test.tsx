import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { SessionMarkdown } from "./SessionMarkdown";

const mdSource = readFileSync(
  resolve(process.cwd(), "src/components/creation/SessionMarkdown.tsx"),
  "utf8",
);

describe("SessionMarkdown 运行时安全渲染器", () => {
  it("源码零 dangerouslySetInnerHTML，原始 HTML 作为纯文本转义零执行", () => {
    expect(mdSource).not.toContain("dangerouslySetInnerHTML");

    const payload = `危险标签测试：<script>window.__pwned = true;</script> 与 <img src="https://evil.example/x.png" onerror="alert(1)">`;
    const { container } = render(<SessionMarkdown content={payload} />);

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<script>window.__pwned = true;</script>");
    expect(container.textContent).toContain('<img src="https://evil.example/x.png" onerror="alert(1)">');
  });

  it("所有 Markdown 图片语法一律不生成 <img>，统一渲染为脱敏文件名占位徽章", () => {
    const md = [
      "架构截图 ![主从对比图](https://tracker.evil.example/pixel/architecture_v2.png?token=abc#1)",
      "本地路径 ![](/Users/demo/Desktop/ uploaded_media_01.jpg )",
    ].join("\n\n");
    const { container } = render(<SessionMarkdown content={md} />);

    expect(container.querySelector("img")).toBeNull();
    const badges = screen.getAllByTestId("session-md-image-badge");
    expect(badges).toHaveLength(2);
    expect(badges[0]).toHaveTextContent("[图片附件: architecture_v2.png]");
    expect(badges[1]).toHaveTextContent("[图片附件: uploaded_media_01.jpg]");
  });

  it("链接协议白名单：放行 http/https 外链，file/conversation 转为只读胶囊，javascript/data 降级为纯文本", () => {
    const md = [
      "[论文页面](https://www.wangjinghong.com/creation)",
      "[设计文档](file:///Users/demo/project/docs/adr/0013.md#L10)",
      "[子代理会话](conversation://00000000-0000-0000-0000-000000000001)",
      "[恶意脚本](javascript:alert(document.cookie))",
      "[恶意Data](data:text/html,<script>alert(1)</script>)",
    ].join(" · ");
    const { container } = render(<SessionMarkdown content={md} />);

    const safeAnchor = screen.getByRole("link", { name: "论文页面" });
    expect(safeAnchor).toHaveAttribute("href", "https://www.wangjinghong.com/creation");
    expect(safeAnchor).toHaveAttribute("target", "_blank");
    expect(safeAnchor).toHaveAttribute("rel", "noopener noreferrer nofollow");

    expect(container.querySelectorAll("a")).toHaveLength(1);

    const pills = container.querySelectorAll("code.session-md-uri-pill");
    expect(pills).toHaveLength(2);
    expect(pills[0]).toHaveTextContent("设计文档");
    expect(pills[1]).toHaveTextContent("子代理会话");

    expect(screen.getByText("恶意脚本").tagName).toBe("SPAN");
    expect(screen.getByText("恶意Data").tagName).toBe("SPAN");
  });

  it("完整支持围栏代码块、标题、引用、列表与 GFM 管道对比表格", () => {
    const md = [
      "## 协作模式对比",
      "",
      "| 老师提的模式 | 大白话比喻 | 对应 Agent 系统 |",
      "| :--- | :---: | ---: |",
      "| 1. **Master-Slave** | 包工头派单 | `orchestrator` 主控 |",
      "| 2. **Peer-to-Peer** | 圆桌讨论 \\| 协商 | 开发与 CR 平起平坐 |",
      "",
      "> 关键结论：保持无判分泄漏边界",
      "",
      "```python",
      "def evaluate():",
      "    return 42",
      "```",
    ].join("\n");

    const { container } = render(<SessionMarkdown content={md} />);
    expect(screen.getByText("协作模式对比")).toBeInTheDocument();

    const table = container.querySelector("table.session-md-table");
    expect(table).not.toBeNull();
    expect(container.querySelectorAll("th")).toHaveLength(3);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(table!.textContent).toContain("圆桌讨论 | 协商");
    expect(container.querySelector("blockquote.session-md-quote")).toHaveTextContent(
      "关键结论：保持无判分泄漏边界",
    );
    expect(container.querySelector(".session-md-codehead")).toHaveTextContent("python");
    expect(container.querySelector("pre.session-md-pre")).toHaveTextContent("return 42");
  });
});
