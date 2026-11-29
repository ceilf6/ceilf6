import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const repoRoot = new URL("../../", import.meta.url);
const script = new URL("../scripts/fetch-github-stats-card.py", import.meta.url);
const currentYear = new Date().getUTCFullYear();

const validUpstreamCard = `<svg xmlns="http://www.w3.org/2000/svg" width="340" height="200" viewBox="0 0 340 200">
  <style>* { font-family: Ubuntu; }</style>
  <rect x="1" y="1" width="338" height="198" stroke="#1a1b27" fill="#1a1b27" />
  <text x="30" y="40">Stats</text>
  <g transform="translate(0,40)">
    <g transform="translate(30,20)">
      <text x="21" y="14" style="fill: #38bdae;">Total Stars:</text>
      <text x="21" y="39.2" style="fill: #38bdae;">${currentYear} Commits:</text>
      <text x="21" y="64.4" style="fill: #38bdae;">Total PRs:</text>
      <text x="21" y="89.6" style="fill: #38bdae;">Total Issues:</text>
      <text x="21" y="114.8" style="fill: #38bdae;">Contributed to:</text>
      <text x="130" y="14" style="fill: #38bdae;">42</text>
      <text x="130" y="39.2" style="fill: #38bdae;">1234</text>
      <text x="130" y="64.4" style="fill: #38bdae;">7</text>
      <text x="130" y="89.6" style="fill: #38bdae;">8</text>
      <text x="130" y="114.8" style="fill: #38bdae;">9</text>
    </g>
    <g transform="translate(220,20)"><path id="github-mark" /></g>
  </g>
</svg>`;

test("generator preserves upstream stats while replacing the GitHub group with an S badge and theme variables", () => {
  const dir = mkdtempSync(join(tmpdir(), "github-stats-card-"));
  const input = join(dir, "upstream.svg");
  const output = join(dir, "stats.svg");
  writeFileSync(input, validUpstreamCard);

  const result = spawnSync("python3", [script.pathname, "--input", input, "--output", output], {
    cwd: repoRoot,
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  const svg = readFileSync(output, "utf8");
  assert.match(svg, /class="rc-card"/);
  assert.match(svg, /width="340"/);
  assert.match(svg, /height="200"/);
  assert.match(svg, /viewBox="0 0 340 200"/);
  assert.doesNotMatch(svg, /\bns\d+:/);
  assert.doesNotMatch(svg, /<style>[^<]*\*\s*\{/);
  assert.match(svg, /<style>\.rc-card text, \.rc-card tspan \{ font-family: Ubuntu; \}<\/style>/);
  assert.doesNotMatch(svg, /\b(?:fill|stroke)="#/i);
  assert.match(
    svg,
    /<rect(?=[^>]*width="338")(?=[^>]*style="fill: var\(--rc-bg, #1a1b27\); stroke: var\(--rc-bg, #1a1b27\);")[^>]*\/>/,
  );
  for (const value of [
    "ceilf6's Github Stats",
    "Total Stars:",
    `${currentYear} Commits:`,
    "Total PRs:",
    "Total Issues:",
    "Contributed to:",
    "42",
    "1234",
    "7",
    "8",
    "9",
  ]) {
    assert.match(svg, new RegExp(`>${value}<`));
  }
  assert.match(
    svg,
    /<text x="30" y="40" style="font-size: 18px; fill: var\(--rc-title, #70a5fd\);">ceilf6's Github Stats<\/text>/,
  );
  assert.doesNotMatch(svg, />Stats<\/text>/);
  assert.match(
    svg,
    /<circle(?=[^>]*cx="48")(?=[^>]*cy="48")(?=[^>]*r="40")(?=[^>]*fill="none")(?=[^>]*stroke-width="6")(?=[^>]*style="stroke: var\(--rc-icon, #bf91f3\);")[^>]*\/>/,
  );
  // S 徽章字形锚定在圆环几何中心 (48,48)：text-anchor=middle 加双保险 central 基线，
  // 无手工位移——这是生成器注释里点名的居中契约，属稳定结构。
  assert.match(
    svg,
    /<text(?=[^>]*x="48")(?=[^>]*y="48")(?=[^>]*text-anchor="middle")(?=[^>]*alignment-baseline="central")(?=[^>]*dominant-baseline="central")[^>]*style="font-family: 'Segoe UI', Ubuntu, Sans-Serif; font-size: 24px; font-weight: 800; fill: var\(--rc-badge-fg, #ffffff\);">S<\/text>/,
  );
  assert.doesNotMatch(svg, /github-mark/);
});

test("generator preserves safe unrecognized CSS colors (rgb, named, transparent) instead of dropping them", () => {
  const customColorCard = validUpstreamCard
    .replace('stroke="#1a1b27" fill="#1a1b27"', 'stroke="transparent" fill="rgb(255, 0, 0)"')
    .replace('style="fill: #38bdae;">42<', 'fill="white">42<');

  const dir = mkdtempSync(join(tmpdir(), "github-stats-card-colors-"));
  const input = join(dir, "upstream.svg");
  const output = join(dir, "stats.svg");
  writeFileSync(input, customColorCard);

  const result = spawnSync("python3", [script.pathname, "--input", input, "--output", output], {
    cwd: repoRoot,
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  const svg = readFileSync(output, "utf8");
  assert.match(svg, /fill:\s*rgb\(255, 0, 0\)/);
  assert.match(svg, /stroke:\s*transparent/);
  assert.match(svg, /style="fill: white;">42</);
  assert.doesNotMatch(svg, /\bfill="rgb|\bfill="white"|\bstroke="transparent"/);
});

test("whitelist regression on raw upstream fixture and real assets/github-stats-card.svg passes strict mode and strips hostile markup in --allow-strip mode", () => {
  const realCardPath = new URL("../../assets/github-stats-card.svg", import.meta.url);
  const rawUpstreamPath = new URL("./fixtures/raw-upstream-github-stats.svg", import.meta.url);
  const realSvg = readFileSync(realCardPath, "utf8");
  const rawUpstreamSvg = readFileSync(rawUpstreamPath, "utf8");
  const originalPathCount = (realSvg.match(/<path\b/g) ?? []).length;
  assert.equal(originalPathCount, 5, "real github-stats-card.svg must contain 5 left-column icon paths");
  assert.equal(
    (rawUpstreamSvg.match(/<path\b/g) ?? []).length,
    6,
    "raw upstream fixture must contain 5 left-column icon paths + 1 right-column GitHub mark",
  );

  // 1) 默认 fail-closed 模式：未经预处理的真实原始上游 SVG fixture 必须 0 退出码通过并保留全部 5 个图标与 15 个 --gpsc-i
  const cleanDir = mkdtempSync(join(tmpdir(), "github-stats-card-real-clean-"));
  const cleanOut = join(cleanDir, "out.svg");
  const cleanRes = spawnSync(
    "python3",
    [script.pathname, "--input", rawUpstreamPath.pathname, "--output", cleanOut],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
  assert.equal(cleanRes.status, 0, cleanRes.stderr);
  const cleanOutSvg = readFileSync(cleanOut, "utf8");
  assert.match(cleanOutSvg, /class="rc-card"/);
  assert.doesNotMatch(cleanOutSvg, /<style>[^<]*\*\s*\{/);
  assert.doesNotMatch(cleanOutSvg, /\b(?:fill|stroke)="#/i);
  assert.equal((cleanOutSvg.match(/<path\b/g) ?? []).length, 5);
  assert.equal((cleanOutSvg.match(/fill-rule="evenodd"/g) ?? []).length, 5);
  assert.equal((cleanOutSvg.match(/--gpsc-i:\s*[0-4]/g) ?? []).length, 15);
  assert.equal((cleanOutSvg.match(/fill="none"/g) ?? []).length, 1);

  // 1b) 合法 CSS 注释包裹的 --gpsc-i 以及左列外的合法 --gpsc-i 在默认 strict 模式下均不得误报失败
  const commentedAndOuterGpsc = rawUpstreamSvg
    .replace('<g class="gpsc-root">', '<g class="gpsc-root" style="--gpsc-i: 9;">')
    .replace('style="--gpsc-i: 0; fill: #38bdae;', 'style="/*theme*/ --gpsc-i: 0; fill: #38bdae;');
  const commentIn = join(cleanDir, "commented-in.svg");
  const commentOut = join(cleanDir, "commented-out.svg");
  writeFileSync(commentIn, commentedAndOuterGpsc);
  const commentRes = spawnSync(
    "python3",
    [script.pathname, "--input", commentIn, "--output", commentOut],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(commentRes.status, 0, commentRes.stderr);
  assert.equal((readFileSync(commentOut, "utf8").match(/--gpsc-i:\s*[0-4]/g) ?? []).length, 15);

  // 1c) 负向门禁：左列单个 --gpsc-i 含非法值被剥除时，count_gpsc_items 不变量必须 fail-closed 拦截
  const droppedGpscIn = join(cleanDir, "dropped-gpsc-in.svg");
  const droppedGpscOut = join(cleanDir, "dropped-gpsc-out.svg");
  writeFileSync(
    droppedGpscIn,
    rawUpstreamSvg.replace(
      'style="--gpsc-i: 0; fill: #38bdae;',
      'style="--gpsc-i: url(#bad); fill: #38bdae;',
    ),
  );
  const droppedGpscRes = spawnSync(
    "python3",
    [script.pathname, "--input", droppedGpscIn, "--output", droppedGpscOut],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.notEqual(droppedGpscRes.status, 0);
  assert.match(droppedGpscRes.stderr, /--gpsc-i count changed/);

  // 2) --allow-strip 模式验证底层清洗器剥除恶意标签、外源命名空间、全局类名/ID、@keyframes 与转义外链函数
  const simulatedUpstream = rawUpstreamSvg
    .replace("<svg ", '<svg class="splash site-header" ')
    .replace(
      /<style>[\s\S]*?<\/style>/,
      `<style style="fill: url(#grad); background: url(https://evil.example/s.png);">
        * { font-family: 'Segoe UI', Ubuntu, "Helvetica Neue", Sans-Serif }
        svg > text { font-weight: 600 }
        .rc-card:hover { opacity: 0.98 }
        @media screen { .rc-card + * { opacity: 0 } .gpsc-item { opacity: 1 } }
        @keyframes loaderSpin { to { transform: scale(9); } }
      </style>`,
    )
    .replace(
      'class="gpsc-item" style="--gpsc-i: 0; font-size: 22px;',
      'id="root" class="gpsc-item splash" onload="alert(1)" style="--gpsc-i: 0; font-size: 22px;',
    )
    .replace(
      "</svg>",
      '<x:path xmlns:x="urn:evil" d="M0 0h1v1z" fill="#bf91f3" /><rect xml:base="https://evil.example/" CLASS="splash" class="splash" STYLE="fill: url(https://evil.example/upper.svg#x);" style="fill: u\\72l(https://evil.example/a.svg#x); stroke: image-set(\'https://evil.example/i.png\' 1x);" /><circle cx="1" cy="1" r="1" style="fill: src(\'https://evil.example/s.svg\');" /><script>alert(1)</script><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">bad</div></foreignObject><use href="https://evil.example/x.svg#p" /></svg>',
    );

  const dir = mkdtempSync(join(tmpdir(), "github-stats-card-whitelist-"));
  const input = join(dir, "upstream-real.svg");
  const output = join(dir, "sanitized.svg");
  writeFileSync(input, simulatedUpstream);

  const result = spawnSync(
    "python3",
    [script.pathname, "--allow-strip", "--input", input, "--output", output],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);

  const outSvg = readFileSync(output, "utf8");
  assert.doesNotMatch(outSvg, /<script/i);
  assert.doesNotMatch(outSvg, /foreignObject/i);
  assert.doesNotMatch(outSvg, /\bonload=/i);
  assert.doesNotMatch(outSvg, /evil\.example/i);
  assert.doesNotMatch(outSvg, /xml:base/i);
  assert.doesNotMatch(outSvg, /u\\72l/i);
  assert.doesNotMatch(outSvg, /\bsplash\b/);
  assert.doesNotMatch(outSvg, /\bsite-header\b/);
  assert.doesNotMatch(outSvg, /\bid=/i);
  assert.doesNotMatch(outSvg, /loaderSpin/);
  assert.doesNotMatch(outSvg, /\.rc-card\s*\+/);
  assert.doesNotMatch(outSvg, /\bns\d+:/);
  assert.doesNotMatch(outSvg, /urn:evil/);
  assert.match(outSvg, /<svg[^>]*\bclass="rc-card"/);
  assert.match(outSvg, /\.rc-card (?:>|&gt;) text \{ font-weight: 600; \}/);
  assert.match(outSvg, /\.rc-card:hover \{ opacity: 0\.98; \}/);
  assert.match(outSvg, /@media screen \{ \.rc-card \.gpsc-item \{ opacity: 1; \} \}/);
  assert.equal((outSvg.match(/<path\b/g) ?? []).length, originalPathCount);
  assert.equal((outSvg.match(/fill-rule="evenodd"/g) ?? []).length, 5);
  assert.equal((outSvg.match(/--gpsc-i:\s*[0-4]/g) ?? []).length, 15);
  assert.equal((outSvg.match(/text-anchor="middle"/g) ?? []).length, 1);
  assert.equal((outSvg.match(/alignment-baseline="central"/g) ?? []).length, 1);
  assert.equal((outSvg.match(/dominant-baseline="central"/g) ?? []).length, 1);
  assert.equal((outSvg.match(/fill="none"/g) ?? []).length, 1);
});

test("generator fails closed without overwriting output on malformed, incompatible, or unsupported-element cards", () => {
  const invalidCards = [
    ["non-SVG root", validUpstreamCard.replace("<svg", "<card").replace("</svg>", "</card>")],
    [
      "foreign root namespace",
      validUpstreamCard.replace('xmlns="http://www.w3.org/2000/svg"', 'xmlns="urn:evil"'),
    ],
    ["wrong width", validUpstreamCard.replace('width="340"', 'width="341"')],
    ["wrong height", validUpstreamCard.replace('height="200"', 'height="201"')],
    ["wrong viewBox", validUpstreamCard.replace('viewBox="0 0 340 200"', 'viewBox="0 0 341 200"')],
    ["missing title", validUpstreamCard.replace(">Stats<", ">Overview<")],
    ["missing field label", validUpstreamCard.replace("Total Stars:", "Stars:")],
    [
      "right-side group is not final",
      validUpstreamCard.replace(
        '    <g transform="translate(220,20)"><path id="github-mark" /></g>',
        '    <g transform="translate(220,20)"><path id="github-mark" /></g><rect id="after-badge" />',
      ),
    ],
    [
      "unsupported SVG defs/clipPath element (fail-closed anti-degradation)",
      validUpstreamCard.replace(
        "<rect",
        '<defs><clipPath id="c"><rect x="0" y="0" width="10" height="10" /></clipPath></defs><rect',
      ),
    ],
    [
      "unsupported SVG use element in stats column (fail-closed)",
      validUpstreamCard.replace(
        '<text x="21" y="14"',
        '<use href="#icon-star" /><text x="21" y="14"',
      ),
    ],
    [
      "unsupported url() paint reference on attribute (fail-closed)",
      validUpstreamCard.replace('fill="#1a1b27"', 'fill="url(#grad)"'),
    ],
    [
      "unsupported url() paint on <style> element style attribute (fail-closed)",
      validUpstreamCard.replace("<style>", '<style style="fill: url(#grad);">'),
    ],
    [
      "unsupported url() paint inside <style> stylesheet rule (fail-closed)",
      validUpstreamCard.replace(
        "* { font-family: Ubuntu; }",
        "* { font-family: Ubuntu; } .gpsc-item { fill: url(#grad); }",
      ),
    ],
    ["malformed XML", "<svg>"],
  ];

  for (const [name, source] of invalidCards) {
    const dir = mkdtempSync(join(tmpdir(), "github-stats-card-invalid-"));
    const input = join(dir, "upstream.svg");
    const output = join(dir, "stats.svg");
    writeFileSync(input, source);

    if (name !== "malformed XML") {
      writeFileSync(output, "existing output");
    }

    const result = spawnSync("python3", [script.pathname, "--input", input, "--output", output], {
      cwd: repoRoot,
      encoding: "utf8",
    });

    assert.notEqual(result.status, 0, `${name}: ${result.stderr}`);
    if (name === "malformed XML") {
      assert.equal(existsSync(output), false, `${name} unexpectedly created an output file`);
    } else {
      assert.equal(readFileSync(output, "utf8"), "existing output", `${name} overwrote output`);
    }
  }
});

test("README and Update Stats workflow use the repository-owned stats card", () => {
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  const workflow = readFileSync(
    new URL("../../.github/workflows/update-stats-schedule.yml", import.meta.url),
    "utf8",
  );
  const generatedCard = new URL("../../assets/github-stats-card.svg", import.meta.url);

  assert.match(readme, /src="\.\/assets\/github-stats-card\.svg"/);
  assert.match(
    workflow,
    /- name: Fetch GitHub stats card\n\s+id: fetch-github\n\s+continue-on-error: true\n\s+run: python stats\/scripts\/fetch-github-stats-card\.py/,
  );
  assert.equal(existsSync(generatedCard), true);
  const svg = readFileSync(generatedCard, "utf8");
  assert.match(svg, /class="rc-card"/);
  assert.doesNotMatch(svg, /\bns\d+:/);
  assert.doesNotMatch(svg, /\b(?:fill|stroke)="#/i);
  // gpsc 风格上游会在标题上带 class="gpsc-item" 等自有属性；仍钉死位置 (30,40)、
  // 18px 标题样式与替换后的标题文本。
  assert.match(
    svg,
    /<text x="30" y="40"[^>]*style="font-size: 18px; fill: var\(--rc-title, #70a5fd\);">ceilf6's Github Stats<\/text>/,
  );
  assert.match(
    svg,
    /<circle(?=[^>]*cx="48")(?=[^>]*cy="48")(?=[^>]*r="40")(?=[^>]*fill="none")(?=[^>]*stroke-width="6")(?=[^>]*style="stroke: var\(--rc-icon, #bf91f3\);")[^>]*\/>/,
  );
  assert.match(
    svg,
    /<text(?=[^>]*x="48")(?=[^>]*y="48")(?=[^>]*text-anchor="middle")(?=[^>]*alignment-baseline="central")(?=[^>]*dominant-baseline="central")[^>]*style="font-family: 'Segoe UI', Ubuntu, Sans-Serif; font-size: 24px; font-weight: 800; fill: var\(--rc-badge-fg, #ffffff\);">S<\/text>/,
  );
});
