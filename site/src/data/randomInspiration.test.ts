import { describe, expect, it, vi } from "vitest";
import normCases from "./__fixtures__/random_spark_norm_cases.json";
import {
  AUTO_COMPOSE_TARGET_CHARS,
  AllInspirationSourcesFailedError,
  DEGRADED_SOURCE_COOLDOWN_MS,
  MIN_SPARK_KEEP_CHARS,
  OPEN_WORLD_SOURCES,
  SEEN_RING_CAPACITY,
  addCustomInspirationTag,
  cleanOpenWorldText,
  codePointLength,
  composeSunoSimplePrompt,
  composeVerbatimPrompt,
  createInspirationSessionState,
  drawOpenWorldInspiration,
  extractPromptBody,
  fitTextToCodePointBudget,
  generateSparkEntryKey,
  normalizeWikipediaUrl,
  removeCustomTagFromPool,
  sanitizeTagText,
  toggleInspirationTag,
  upsertCustomTagPool,
} from "./randomInspiration";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("randomInspiration 开放世界随机灵感清洗、码点预算与竞态隔离", () => {
  it("前后端共享夹具 random_spark_norm_cases.json：sanitizeTagText 与 normalizeWikipediaUrl 100% 一致且二次执行数学幂等", () => {
    for (const item of normCases.tagCases) {
      const raw =
        "rawCodeUnits" in item && Array.isArray(item.rawCodeUnits)
          ? String.fromCharCode(...item.rawCodeUnits)
          : (item as { raw: string }).raw;
      const once = sanitizeTagText(raw);
      expect(once, `raw=${JSON.stringify(raw)}`).toBe(item.expected);
      expect(sanitizeTagText(once), `idempotence raw=${JSON.stringify(raw)}`).toBe(
        once,
      );
    }
    for (const ucase of normCases.wikiUrlCases) {
      const actual = normalizeWikipediaUrl(ucase.sourceId, ucase.raw);
      expect(actual, `url=${JSON.stringify(ucase)}`).toBe(ucase.expected);
    }

    const key1 = generateSparkEntryKey();
    const key2 = generateSparkEntryKey();
    expect(key1).toMatch(/^spark_[0-9a-f]{32}$/);
    expect(key1).not.toBe(key2);

    // 常用自定义标签池增删与预设排重、200 软顶检查
    const rPreset = upsertCustomTagPool([], "中文");
    expect(rPreset.added).toBe(false);
    expect(rPreset.pool).toEqual([]);

    const rAdd = upsertCustomTagPool([], "  夜上海  ");
    expect(rAdd).toEqual({
      pool: ["夜上海"],
      tag: "夜上海",
      added: true,
      limitReached: false,
    });
    expect(removeCustomTagFromPool(rAdd.pool, "夜上海")).toEqual([]);
  });

  it("cleanOpenWorldText 先将换行与制表符替换为空格再剥离其余控制字符，防止跨行英文单词粘连", () => {
    const raw =
      "Shall I compare thee to a summer&#39;s day?\nThou art\tmore lovely\r\nand<b>temperate</b>[12] https://example.com/ref \u0000\u0007end.";
    expect(cleanOpenWorldText(raw)).toBe(
      "Shall I compare thee to a summer's day? Thou art more lovely and temperate end.",
    );
  });

  it("标签切换与自由输入支持任意多选叠加，且仅在 纯音乐 与 中文/英文 之间保持自然互斥", () => {
    let tags: string[] = [];
    tags = toggleInspirationTag(tags, "中文");
    tags = toggleInspirationTag(tags, "英文");
    tags = toggleInspirationTag(tags, "欢快");
    expect(tags).toEqual(["中文", "英文", "欢快"]);

    // 勾选纯音乐自动移除中文与英文，保留欢快
    tags = toggleInspirationTag(tags, "纯音乐");
    expect(tags).toEqual(["欢快", "纯音乐"]);

    // 再次勾选中文自动移除纯音乐
    tags = toggleInspirationTag(tags, "中文");
    expect(tags).toEqual(["欢快", "中文"]);

    // 自定义标签自动去重、裁剪超长码点并支持随时移除
    tags = addCustomInspirationTag(tags, "  唢呐独奏  ");
    tags = addCustomInspirationTag(tags, "唢呐独奏");
    expect(tags).toEqual(["欢快", "中文", "唢呐独奏"]);

    const overlongTag = "🎵".repeat(40);
    tags = addCustomInspirationTag(tags, overlongTag);
    expect(codePointLength(tags[tags.length - 1])).toBe(32);

    tags = toggleInspirationTag(tags, "唢呐独奏");
    expect(tags).not.toContain("唢呐独奏");

    // 截断边界落在分隔符上（如第 32 码点为 '-'）或末尾带多余逗号时：幂等清洗，点击移除可 100% 干净删除而非反增新标签
    const edgeHyphenInput = `${"甲".repeat(31)}-乙`;
    const addedEdge = addCustomInspirationTag([], edgeHyphenInput);
    expect(addedEdge).toEqual(["甲".repeat(31)]);
    expect(toggleInspirationTag(addedEdge, addedEdge[0])).toEqual([]);

    const trailingCommaAdded = addCustomInspirationTag([], "ambient, ,");
    expect(trailingCommaAdded).toEqual(["ambient"]);
    expect(
      toggleInspirationTag(trailingCommaAdded, trailingCommaAdded[0]),
    ).toEqual([]);
  });

  it("composeSunoSimplePrompt 零标签时原样输出、空正文时零悬空破折号、超长标签与早期句号下严格保底 >= min(120, 原文码点)", () => {
    // 1. 空正文 + 有标签 -> 绝不产生悬空 " — "
    expect(composeSunoSimplePrompt("", [])).toBe("");
    expect(composeSunoSimplePrompt("   ", ["中文", "欢快"])).toBe("中文, 欢快");

    // 2. 零标签 + 短诗句 -> 100% 原样保留，无任何附加硬编码词
    const poem = "晓看红湿处，花重锦官城。";
    expect(composeSunoSimplePrompt(poem, [])).toBe(poem);

    // 3. 12~16 个 32 码点自定义标签（前缀 > 460 乃至 > 500）+ 第 41 码点带早期句号的长正文：
    //    绝不因第 41 字早期句号截断至 41 字，也绝不发生负数 slice，完整保留全部标签与 >= 120 码点正文！
    const manyTags = Array.from({ length: 16 }, (_, idx) =>
      `自定标签${String(idx + 1).padStart(2, "0")}_${"甲".repeat(25)}`,
    );
    const earlyPeriodLongSpark = `${"甲".repeat(40)}。${"乙".repeat(500)}`;
    const composed = composeSunoSimplePrompt(earlyPeriodLongSpark, manyTags);

    const expectedPrefix = `${manyTags.join(", ")} — `;
    expect(composed.startsWith(expectedPrefix)).toBe(true);
    const keptSpark = composed.slice(expectedPrefix.length);
    expect(codePointLength(keptSpark)).toBeGreaterThanOrEqual(MIN_SPARK_KEEP_CHARS);
    expect(keptSpark.startsWith(`${"甲".repeat(40)}。${"乙".repeat(79)}`)).toBe(
      true,
    );

    // 4. 无标点无空格连续 600 码点与 Emoji 代理对边界截断：无孤立半代理字符且严格 <= AUTO_COMPOSE_TARGET_CHARS
    const emojiStream = "🌊🎸".repeat(300);
    const fittedEmoji = fitTextToCodePointBudget(
      emojiStream,
      AUTO_COMPOSE_TARGET_CHARS,
    );
    expect(codePointLength(fittedEmoji)).toBe(AUTO_COMPOSE_TARGET_CHARS);
    // 验证无破碎 UTF-16 孤立代理项
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        fittedEmoji,
      ),
    ).toBe(false);

    // 5. extractPromptBody & composeVerbatimPrompt：支持紧接标签逗号/空白/显式破折号续写、保护连字符合成词（如 Lo-fi / 8-bit）、仅剩标签/破折号删除正文不回退，且 480 字含早期句号手写稿 100% 完整保留不截断
    expect(extractPromptBody("中文, 欢快，夏天的海", ["中文", "欢快"])).toBe(
      "夏天的海",
    );
    expect(
      extractPromptBody("中文 — 夏天的海", ["中文", "欢快"], {
        hadSeparator: true,
        previousBody: "夏天的海",
      }),
    ).toBe("夏天的海");
    expect(
      extractPromptBody("中文、欢快 — 夏天的海", ["中文", "欢快"], {
        hadSeparator: true,
        previousBody: "夏天的海",
      }),
    ).toBe("夏天的海");
    expect(
      extractPromptBody("中文,  — 夏天的海", ["中文", "欢快"], {
        hadSeparator: true,
        previousBody: "夏天的海",
      }),
    ).toBe("夏天的海");
    expect(
      extractPromptBody(", 欢快 — 夏天的海", ["中文", "欢快"], {
        hadSeparator: true,
        previousBody: "夏天的海",
      }),
    ).toBe("夏天的海");
    expect(
      extractPromptBody("中文, , 松弛 — 夏天的海", ["中文", "欢快", "松弛"], {
        hadSeparator: true,
        previousBody: "夏天的海",
      }),
    ).toBe("夏天的海");
    expect(
      extractPromptBody("回声 — 山谷与海", ["回声"], {
        hadSeparator: true,
        previousBody: "回声 — 山谷",
      }),
    ).toBe("回声 — 山谷与海");
    expect(
      extractPromptBody("中文", ["中文", "欢快"], { hadSeparator: false }),
    ).toBe("");
    expect(
      extractPromptBody("中文 欢快的歌", ["中文", "欢快"], {
        hadSeparator: false,
      }),
    ).toBe("欢快的歌");
    expect(extractPromptBody("Lo - midnight rain", ["Lo"])).toBe(
      "midnight rain",
    );
    expect(extractPromptBody("Lo--midnight rain", ["Lo"])).toBe(
      "midnight rain",
    );
    expect(
      extractPromptBody("Lo-fi beats", ["Lo"], { hadSeparator: false }),
    ).toBe("Lo-fi beats");
    expect(
      extractPromptBody("8-bit chiptune", ["8"], { hadSeparator: false }),
    ).toBe("8-bit chiptune");
    expect(extractPromptBody("Lo-", ["Lo"], { hadSeparator: false })).toBe("");
    expect(extractPromptBody("中文 — ", ["中文"])).toBe("");
    expect(extractPromptBody("中文", ["中文"])).toBe("");
    const longHandwritten = `${"风".repeat(119)}。${"海".repeat(359)}夜`;
    expect(codePointLength(longHandwritten)).toBe(480);
    const verbatimRecomposed = composeVerbatimPrompt(longHandwritten, ["中文"]);
    expect(verbatimRecomposed).toBe(`中文 — ${longHandwritten}`);
    expect(codePointLength(verbatimRecomposed)).toBe(485);
  });

  it("解析五路开放随机源（含 PoetryDB 多行拼接与 Wikipedia CC BY-SA https 词条链接校验）", async () => {
    const wikiFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("zh.wikipedia.org")) {
        return jsonResp({
          type: "standard",
          title: "潮汐锁定",
          extract: "潮汐锁定是天体因引力梯度\n使自转与公转同步的现象。[1]",
          content_urls: {
            desktop: {
              page: "https://zh.wikipedia.org/wiki/%E6%BD%AE%E6%B1%90%E9%94%81%E5%AE%9A",
            },
          },
        });
      }
      throw new Error("not used");
    });

    const wikiSource = OPEN_WORLD_SOURCES.filter((s) => s.id === "zhwiki");
    const spark = await drawOpenWorldInspiration({
      sources: wikiSource,
      fetchImpl: wikiFetch as unknown as typeof fetch,
      rng: () => 0,
    });
    expect(spark.text).toBe(
      "潮汐锁定是天体因引力梯度 使自转与公转同步的现象。",
    );
    expect(spark.sourceMeta).toEqual({
      sourceId: "zhwiki",
      sourceLabel: "中文维基百科",
      detail: "潮汐锁定",
      url: "https://zh.wikipedia.org/wiki/%E6%BD%AE%E6%B1%90%E9%94%81%E5%AE%9A",
    });

    const poetrySource = OPEN_WORLD_SOURCES.filter((s) => s.id === "poetrydb");
    const poetrySpark = await drawOpenWorldInspiration({
      sources: poetrySource,
      fetchImpl: (async () =>
        jsonResp([
          {
            title: "Ode to the West Wind",
            author: "Percy Bysshe Shelley",
            lines: [
              "CANTO I",
              "",
              "O wild West Wind, thou breath of Autumn's being,",
              "Thou, from whose unseen presence the leaves dead",
            ],
          },
        ])) as unknown as typeof fetch,
      rng: () => 0,
    });
    expect(poetrySpark.text).toBe(
      "O wild West Wind, thou breath of Autumn's being, / Thou, from whose unseen presence the leaves dead",
    );
    expect(poetrySpark.sourceMeta.detail).toBe(
      "Percy Bysshe Shelley · Ode to the West Wind",
    );
  });

  it("单源挂起且忽略 AbortSignal 时经 Promise.race 硬超时顺延下一源并记录会话降权；外部取消立即终止队列且不请求后续源", async () => {
    const session = createInspirationSessionState();
    const calledIds: string[] = [];

    // 第 1 路 zhwiki 完全忽略 signal 永久挂起；第 2 路 jinrishici 立即返回
    const orderedTwo = [
      OPEN_WORLD_SOURCES.find((s) => s.id === "zhwiki")!,
      OPEN_WORLD_SOURCES.find((s) => s.id === "jinrishici")!,
    ];

    const fetchIgnoreAbort = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("zh.wikipedia.org")) {
        calledIds.push("zhwiki");
        return new Promise<Response>(() => {
          // 故意忽略 signal，永远不 settle
        });
      }
      calledIds.push("jinrishici");
      return Promise.resolve(
        jsonResp({
          content: "星垂平野阔，月涌大江流。",
          author: "杜甫",
          origin: "旅夜书怀",
        }),
      );
    });

    // rng 固定返回 0.999 使 cryptoShuffle 保持原数组顺序（先 zhwiki 后 jinrishici）
    const firstDraw = await drawOpenWorldInspiration({
      sources: orderedTwo,
      session,
      fetchImpl: fetchIgnoreAbort as unknown as typeof fetch,
      rng: () => 0.999,
      timeoutOverrideMs: 25,
    });

    expect(firstDraw.text).toBe("星垂平野阔，月涌大江流。");
    expect(calledIds).toEqual(["zhwiki", "jinrishici"]);
    expect(session.degradedSourceIds.has("zhwiki")).toBe(true);

    // 第 2 次抽卡：已降权的 zhwiki 自动排至健康源 jinrishici 之后，无需再等超时！
    calledIds.length = 0;
    const fetchSecond = vi.fn(async () => {
      calledIds.push("jinrishici");
      return jsonResp({
        content: "明月松间照，清泉石上流。",
        author: "王维",
        origin: "山居秋暝",
      });
    });
    const secondDraw = await drawOpenWorldInspiration({
      sources: orderedTwo,
      session,
      fetchImpl: fetchSecond as unknown as typeof fetch,
      rng: () => 0.999,
      timeoutOverrideMs: 25,
    });
    expect(secondDraw.text).toBe("明月松间照，清泉石上流。");
    expect(calledIds).toEqual(["jinrishici"]);

    // 冷却期到期后（>= 60s），曾降权的 zhwiki 自动恢复回健康池参与首选
    calledIds.length = 0;
    const recoveredDraw = await drawOpenWorldInspiration({
      sources: orderedTwo,
      session,
      now: () => Date.now() + DEGRADED_SOURCE_COOLDOWN_MS + 100,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const isWiki = String(input).includes("zh.wikipedia.org");
        calledIds.push(isWiki ? "zhwiki" : "jinrishici");
        return jsonResp({
          type: "standard",
          title: "北极星",
          extract: "恢复后的维基词条摘要。",
          content: "备选诗词。",
        });
      }) as unknown as typeof fetch,
      rng: () => 0.999,
      timeoutOverrideMs: 25,
    });
    expect(recoveredDraw.text).toBe("恢复后的维基词条摘要。");
    expect(calledIds).toEqual(["zhwiki"]);
    expect(session.degradedSourceIds.has("zhwiki")).toBe(false);

    // 外部 drawSignal.abort() 触发时：立即抛出 AbortError 终止整个队列，绝不继续请求后续源，也不把取消源误记为降权
    const cancelSession = createInspirationSessionState();
    const cancelController = new AbortController();
    const cancelCalls: string[] = [];
    const fetchCancelable = vi.fn((input: RequestInfo | URL) => {
      cancelCalls.push(String(input));
      setTimeout(() => cancelController.abort(), 10);
      return new Promise<Response>(() => {});
    });

    await expect(
      drawOpenWorldInspiration({
        sources: orderedTwo,
        session: cancelSession,
        signal: cancelController.signal,
        fetchImpl: fetchCancelable as unknown as typeof fetch,
        rng: () => 0.999,
        timeoutOverrideMs: 500,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(cancelCalls).toHaveLength(1);
    expect(cancelSession.degradedSourceIds.size).toBe(0);
  });

  it("去重环跳过重复正文顺延下一源，全部源失败时抛出 AllInspirationSourcesFailedError", async () => {
    const session = createInspirationSessionState();
    session.seenKeys.push("已抽过的句子");

    const twoSources = [
      OPEN_WORLD_SOURCES.find((s) => s.id === "jinrishici")!,
      OPEN_WORLD_SOURCES.find((s) => s.id === "hitokoto")!,
    ];

    const spark = await drawOpenWorldInspiration({
      sources: twoSources,
      session,
      rng: () => 0.999,
      fetchImpl: (async (input: RequestInfo | URL) => {
        if (String(input).includes("jinrishici")) {
          return jsonResp({ content: "已抽过的句子" });
        }
        return jsonResp({ hitokoto: "全新的野生句子", from: "随笔" });
      }) as unknown as typeof fetch,
    });
    expect(spark.text).toBe("全新的野生句子");

    // 当可达源均仅返回已见过的重复句（其余源不可用）时，兜底返回已成功响应的灵感而非误报网络断连
    const onlyDuplicateSpark = await drawOpenWorldInspiration({
      sources: twoSources,
      session,
      rng: () => 0.999,
      fetchImpl: (async (input: RequestInfo | URL) => {
        if (String(input).includes("jinrishici")) {
          return jsonResp({ content: "已抽过的句子" });
        }
        return new Response("err", { status: 502 });
      }) as unknown as typeof fetch,
    });
    expect(onlyDuplicateSpark.text).toBe("已抽过的句子");

    // 满环 (32 条) 时重复兜底返回 item0 会刷新其 LRU 位置至环尾，插入 item32 时逐出的是 item1 而非刚展示过的 item0
    const lruSession = createInspirationSessionState();
    for (let i = 0; i < SEEN_RING_CAPACITY; i += 1) {
      lruSession.seenKeys.push(`item-${i}`);
    }
    const fallbackItem0 = await drawOpenWorldInspiration({
      sources: twoSources,
      session: lruSession,
      rng: () => 0.999,
      fetchImpl: (async (input: RequestInfo | URL) => {
        if (String(input).includes("jinrishici")) {
          return jsonResp({ content: "item-0" });
        }
        return new Response("err", { status: 502 });
      }) as unknown as typeof fetch,
    });
    expect(fallbackItem0.text).toBe("item-0");

    // 随后抽入全新 item-32（挤出最旧的 item-1，保留刚兜底展示过的 item-0）
    await drawOpenWorldInspiration({
      sources: [twoSources[0]],
      session: lruSession,
      rng: () => 0.999,
      fetchImpl: (async () =>
        jsonResp({ content: "item-32" })) as unknown as typeof fetch,
    });
    expect(lruSession.seenKeys.includes("item-0")).toBe(true);
    expect(lruSession.seenKeys.includes("item-1")).toBe(false);

    // 下一次源 1 返回刚展示过的 item-0、源 2 返回未见过的 item-33 -> 必须跳过 item-0 命中 item-33！
    const nextFresh = await drawOpenWorldInspiration({
      sources: twoSources,
      session: lruSession,
      rng: () => 0.999,
      fetchImpl: (async (input: RequestInfo | URL) => {
        if (String(input).includes("jinrishici")) {
          return jsonResp({ content: "item-0" });
        }
        return jsonResp({ hitokoto: "item-33" });
      }) as unknown as typeof fetch,
    });
    expect(nextFresh.text).toBe("item-33");

    await expect(
      drawOpenWorldInspiration({
        sources: twoSources,
        fetchImpl: (async () =>
          new Response("err", { status: 502 })) as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(AllInspirationSourcesFailedError);
  });
});
