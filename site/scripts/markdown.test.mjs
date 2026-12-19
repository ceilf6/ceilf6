// 札记 Markdown 编译器的规格测试:测试即规格,实现须以此为准。
import test from "node:test";
import assert from "node:assert/strict";
import { parseFrontmatter, mdToHtml, compileNote } from "./markdown.mjs";

test("parseFrontmatter 取出 meta 与正文", () => {
  const { meta, body } = parseFrontmatter("---\ntitle: 甲\ndate: 2026-07-27\n---\n正文");
  assert.equal(meta.title, "甲");
  assert.equal(meta.date, "2026-07-27");
  assert.equal(body, "正文");
});

test("frontmatter 容忍 CRLF", () => {
  const { meta, body } = parseFrontmatter("---\r\ntitle: 甲\r\n---\r\n正文");
  assert.equal(meta.title, "甲");
  assert.equal(body, "正文");
});

test("frontmatter 闭合定界符须整行:---- 不闭合", () => {
  const { meta, body } = parseFrontmatter("---\ntitle: x\n----\nbody");
  assert.deepEqual(meta, {});
  assert.equal(body, "---\ntitle: x\n----\nbody");
});

test("无 frontmatter 时 meta 为空、正文原样", () => {
  const { meta, body } = parseFrontmatter("裸正文");
  assert.deepEqual(meta, {});
  assert.equal(body, "裸正文");
});

test("标题降一级并生成确定性锚点 id:# → h2", () => {
  assert.equal(mdToHtml("# 标题"), '<h2 id="标题">标题</h2>');
  assert.equal(mdToHtml("### 小节"), '<h4 id="小节">小节</h4>');
});

test("标题锚点 id 规范化:中英混排、数字开头、行内语法/图片剥离、单次实体解码、重复防碰撞与代码块忽略", () => {
  assert.equal(
    mdToHtml("## 二、第一步：是否附带 Cookie — ShouldAddCookieHeader"),
    '<h3 id="二-第一步-是否附带-cookie-shouldaddcookieheader">二、第一步：是否附带 Cookie — ShouldAddCookieHeader</h3>',
  );
  assert.equal(
    mdToHtml("### 1. 运行外壳、获取输入"),
    '<h4 id="1-运行外壳-获取输入">1. 运行外壳、获取输入</h4>',
  );
  // 严格对齐浏览器 heading.textContent:<img> 不拼接 alt,单次实体解码不把 &amp;lt; 二次还原为 <
  assert.equal(
    mdToHtml("# **粗体** `code_1` 与 [链接](https://a.b) & ![图示](x.png)"),
    '<h2 id="粗体-code-1-与-链接"><strong>粗体</strong> <code>code_1</code> 与 <a href="https://a.b" target="_blank" rel="noopener noreferrer">链接</a> &amp; <img alt="图示" src="x.png" loading="lazy"></h2>',
  );
  assert.equal(
    mdToHtml("# a &lt;b&gt; c\n# A & B"),
    '<h2 id="a-lt-b-gt-c">a &amp;lt;b&amp;gt; c</h2>\n<h2 id="a-b">A &amp; B</h2>',
  );
  // 重复标题与二次碰撞防护 + 围栏代码块内 # 不干扰计数 + 纯图片/纯符号回退 section
  const collided = mdToHtml(
    [
      "# 概览",
      "```sh",
      "# 概览",
      "```",
      "# 概览",
      "# 概览-2",
      "# ![图示](x.png)",
      "# ---",
    ].join("\n\n"),
  );
  assert.deepEqual(
    [...collided.matchAll(/<h2 id="([^"]+)">/g)].map((m) => m[1]),
    ["概览", "概览-2", "概览-2-2", "section", "section-2"],
  );
});

test("段落与行内语法", () => {
  assert.equal(
    mdToHtml("**粗** *斜* `码` [链](https://a.b)"),
    '<p><strong>粗</strong> <em>斜</em> <code>码</code> <a href="https://a.b" target="_blank" rel="noopener noreferrer">链</a></p>',
  );
});

test("连续行合并为同一段落", () => {
  assert.equal(mdToHtml("第一行\n第二行"), "<p>第一行 第二行</p>");
});

test("无序列表", () => {
  assert.equal(mdToHtml("- 甲\n- 乙"), "<ul><li>甲</li><li>乙</li></ul>");
});

test("strong/em 不渗入链接与图片标记", () => {
  assert.equal(
    mdToHtml("[a*b](c) *x*"),
    '<p><a href="c" target="_blank" rel="noopener noreferrer">a*b</a> <em>x</em></p>',
  );
  assert.equal(
    mdToHtml("[x](https://a.b/*p*)"),
    '<p><a href="https://a.b/*p*" target="_blank" rel="noopener noreferrer">x</a></p>',
  );
  assert.equal(
    mdToHtml("![a*b](c)"),
    '<figure class="note-figure"><img alt="a*b" src="c" loading="lazy"></figure>',
  );
  assert.equal(
    mdToHtml("看 ![a*b](c) *x*"),
    '<p>看 <img alt="a*b" src="c" loading="lazy"> <em>x</em></p>',
  );
});

test("链接文本内的 strong 正常解析", () => {
  assert.equal(
    mdToHtml("[**a**](b)"),
    '<p><a href="b" target="_blank" rel="noopener noreferrer"><strong>a</strong></a></p>',
  );
});

test("引用块多行合并", () => {
  assert.equal(mdToHtml("> 甲\n> 乙"), "<blockquote><p>甲 乙</p></blockquote>");
});

test("只含单张图片的段落 → figure 图片块(不包 p)", () => {
  assert.equal(
    mdToHtml("![图](x.png)"),
    '<figure class="note-figure"><img alt="图" src="x.png" loading="lazy"></figure>',
  );
});

test("图文混排段落保持行内 img", () => {
  assert.equal(
    mdToHtml("前 ![图](x.png) 后"),
    '<p>前 <img alt="图" src="x.png" loading="lazy"> 后</p>',
  );
});

test("连续多张图片(同行或分行)且尺寸齐全 → 并排 gallery", () => {
  const imageSize = () => ({ width: 400, height: 300 });
  const img = (alt, src) =>
    `<img alt="${alt}" src="${src}" width="400" height="300" style="--r:1.3333" loading="lazy">`;
  const html = `<figure class="note-gallery">${img("甲", "a.webp")}${img("乙", "b.webp")}</figure>`;
  assert.equal(mdToHtml("![甲](a.webp)\n![乙](b.webp)", { imageSize }), html);
  assert.equal(mdToHtml("![甲](a.webp) ![乙](b.webp)", { imageSize }), html);
});

test("多图组里有尺寸未知的图(外链/SVG)→ 不并排,逐张输出单图块", () => {
  assert.equal(
    mdToHtml("![甲](a.webp)\n![乙](b.webp)"),
    '<figure class="note-figure"><img alt="甲" src="a.webp" loading="lazy"></figure>\n'
      + '<figure class="note-figure"><img alt="乙" src="b.webp" loading="lazy"></figure>',
  );
});

test("空行分隔的图片各成一块,不合并", () => {
  assert.equal(
    mdToHtml("![甲](a.webp)\n\n![乙](b.webp)"),
    '<figure class="note-figure"><img alt="甲" src="a.webp" loading="lazy"></figure>\n'
      + '<figure class="note-figure"><img alt="乙" src="b.webp" loading="lazy"></figure>',
  );
});

test("imageSize 解析器:写入 width/height,图片块(单图/gallery)带宽高比 --r,行内图不带", () => {
  const sizes = { "/a.webp": { width: 1600, height: 1200 }, "/b.webp": { width: 900, height: 1200 } };
  const imageSize = (src) => sizes[src] ?? null;
  assert.equal(
    mdToHtml("![甲](/a.webp)", { imageSize }),
    '<figure class="note-figure"><img alt="甲" src="/a.webp" width="1600" height="1200" style="--r:1.3333" loading="lazy"></figure>',
  );
  assert.equal(
    mdToHtml("看 ![甲](/a.webp)", { imageSize }),
    '<p>看 <img alt="甲" src="/a.webp" width="1600" height="1200" loading="lazy"></p>',
  );
  assert.equal(
    mdToHtml("![甲](/a.webp)\n![乙](/b.webp)", { imageSize }),
    '<figure class="note-gallery">'
      + '<img alt="甲" src="/a.webp" width="1600" height="1200" style="--r:1.3333" loading="lazy">'
      + '<img alt="乙" src="/b.webp" width="900" height="1200" style="--r:0.75" loading="lazy">'
      + "</figure>",
  );
});

test("图片行与文字行同段(无空行分隔)仍是混排段落,不拆块", () => {
  assert.equal(
    mdToHtml("文字\n![图](x.png)\n后文"),
    '<p>文字 <img alt="图" src="x.png" loading="lazy"> 后文</p>',
  );
  assert.equal(
    mdToHtml("![图](x.png)\n后文"),
    '<p><img alt="图" src="x.png" loading="lazy"> 后文</p>',
  );
});

test("单独一行 --- / *** 输出分隔线,且打断段落", () => {
  assert.equal(mdToHtml("甲\n\n---\n\n乙"), "<p>甲</p>\n<hr>\n<p>乙</p>");
  assert.equal(mdToHtml("甲\n***\n乙"), "<p>甲</p>\n<hr>\n<p>乙</p>");
  assert.equal(mdToHtml("- 项"), "<ul><li>项</li></ul>");
});

test("行内 code 不二次解析其它行内语法", () => {
  assert.equal(mdToHtml("`[x](y)`"), "<p><code>[x](y)</code></p>");
  assert.equal(mdToHtml("`a**b**c`"), "<p><code>a**b**c</code></p>");
});

test("围栏代码块转义且不解析行内语法", () => {
  assert.equal(mdToHtml("```\n<b>&x\n```"), "<pre><code>&lt;b&gt;&amp;x</code></pre>");
});

test("HTML 注入被转义", () => {
  assert.equal(mdToHtml("<script>1</script>"), "<p>&lt;script&gt;1&lt;/script&gt;</p>");
});

test("compileNote = frontmatter + html", () => {
  const { meta, html } = compileNote("---\ntitle: 甲\n---\n# 见");
  assert.equal(meta.title, "甲");
  assert.equal(html, '<h2 id="见">见</h2>');
});

test("尺寸为 0 视为未知:不写宽高与 --r(防 Infinity/NaN),多图组也不并排", () => {
  const imageSize = (src) => (src === "z.png" ? { width: 100, height: 0 } : { width: 400, height: 300 });
  assert.equal(
    mdToHtml("![零](z.png)", { imageSize }),
    '<figure class="note-figure"><img alt="零" src="z.png" loading="lazy"></figure>',
  );
  assert.ok(!mdToHtml("![甲](a.png)\n![零](z.png)", { imageSize }).includes("note-gallery"));
});
