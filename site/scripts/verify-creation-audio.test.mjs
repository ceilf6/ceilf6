import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertAudioLazyLoadProbe,
  parseByteRangeHeader,
  startCreationDistServer,
} from "./verify-creation-audio.mjs";

test("parseByteRangeHeader 支持无 Range 全量 200、标准 bytes=start-end / start- / -suffix 206 及越界 416", () => {
  assert.deepEqual(parseByteRangeHeader(undefined, 1000), {
    status: 200,
    start: 0,
    end: 999,
    contentLength: 1000,
  });

  assert.deepEqual(parseByteRangeHeader("bytes=0-511", 1000), {
    status: 206,
    start: 0,
    end: 511,
    contentLength: 512,
    contentRange: "bytes 0-511/1000",
  });

  assert.deepEqual(parseByteRangeHeader("bytes=900-", 1000), {
    status: 206,
    start: 900,
    end: 999,
    contentLength: 100,
    contentRange: "bytes 900-999/1000",
  });

  assert.deepEqual(parseByteRangeHeader("bytes=-128", 1000), {
    status: 206,
    start: 872,
    end: 999,
    contentLength: 128,
    contentRange: "bytes 872-999/1000",
  });

  assert.deepEqual(parseByteRangeHeader("bytes=1200-1300", 1000), {
    status: 416,
    contentRange: "bytes */1000",
  });

  assert.deepEqual(parseByteRangeHeader("bytes=500-200", 1000), {
    status: 416,
    contentRange: "bytes */1000",
  });
});

test("startCreationDistServer 对 .m4a 返回 audio/mp4 与 HTTP 206 Range 切片，对 SPA 路由与模拟评论 API 返回 200", async () => {
  const scratchDist = mkdtempSync(join(tmpdir(), "creation-audio-dist-"));
  try {
    writeFileSync(join(scratchDist, "index.html"), "<!doctype html><title>ok</title>", "utf8");
    const fakeAudio = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
    writeFileSync(join(scratchDist, "sample.v1.m4a"), fakeAudio);

    const srv = await startCreationDistServer(scratchDist);
    try {
      const spaRes = await fetch(`${srv.origin}/creation/up-to-the-moon`);
      assert.equal(spaRes.status, 200);
      assert.match(spaRes.headers.get("content-type") ?? "", /text\/html/);

      const commentsRes = await fetch(
        `${srv.origin}/api/notes/creation-up-to-the-moon/comments/`,
      );
      assert.equal(commentsRes.status, 200);
      const commentsJson = await commentsRes.json();
      assert.equal(commentsJson.repliesEnabled, true);

      const gmCommentsRes = await fetch(
        `${srv.origin}/api/notes/creation-golden-miles/comments/`,
      );
      assert.equal(gmCommentsRes.status, 200);

      const ytCommentsRes = await fetch(
        `${srv.origin}/api/notes/creation-yutie/comments/`,
      );
      assert.equal(ytCommentsRes.status, 200);

      const lrCommentsRes = await fetch(
        `${srv.origin}/api/notes/creation-a-little-room-for-you/comments/`,
      );
      assert.equal(lrCommentsRes.status, 200);
      assert.match(
        lrCommentsRes.headers.get("content-type") ?? "",
        /application\/json/,
      );
      const lrCommentsJson = await lrCommentsRes.json();
      assert.deepEqual(lrCommentsJson.items, []);
      assert.equal(lrCommentsJson.repliesEnabled, true);

      const rangeRes = await fetch(`${srv.origin}/sample.v1.m4a`, {
        headers: { Range: "bytes=4-11" },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get("content-type"), "audio/mp4");
      assert.equal(rangeRes.headers.get("content-range"), "bytes 4-11/32");
      assert.equal(await rangeRes.text(), "456789ab");
    } finally {
      await srv.close();
    }
  } finally {
    rmSync(scratchDist, { recursive: true, force: true });
  }
});

test("assertAudioLazyLoadProbe 放行合法冷启动零预取+点击触发报告，并拦截首屏偷跑请求或点击无请求假通过", () => {
  const validReport = {
    creationIndex: {
      pathname: "/creation",
      cardMounted: true,
      playButtonMounted: true,
      consoleErrors: [],
      pageErrors: [],
      m4aRequestsBeforeClick: [],
      m4aRequestsAfterClick: [
        {
          url: "http://127.0.0.1:9999/creation-media/up-to-the-moon/stage-04-up-to-the-moon.v1.m4a",
          status: 206,
          mimeType: "audio/mp4",
        },
      ],
      errorToastCount: 0,
    },
    creationWork: {
      pathname: "/creation/up-to-the-moon",
      heroPlayerMounted: true,
      stageCount: 4,
      lyricsCount: 27,
      commentsReady: true,
      commentApiPaths: ["/api/notes/creation-up-to-the-moon/comments/"],
      consoleErrors: [],
      pageErrors: [],
      m4aRequestsBeforeClick: [],
      m4aRequestsAfterClick: [
        {
          url: "http://127.0.0.1:9999/creation-media/up-to-the-moon/stage-01-tipsy-v1.v1.m4a",
          status: 206,
          mimeType: "audio/mp4",
        },
      ],
      errorToastCount: 0,
    },
    goldenMilesWork: {
      pathname: "/creation/golden-miles",
      heroPlayerMounted: true,
      stageCount: 2,
      lyricsCount: 43,
      commentsReady: true,
      commentApiPaths: ["/api/notes/creation-golden-miles/comments/"],
      consoleErrors: [],
      pageErrors: [],
      m4aRequestsBeforeClick: [],
      m4aRequestsAfterClick: [
        {
          url: "http://127.0.0.1:9999/creation-media/golden-miles/stage-01-motown-brass.v1.m4a",
          status: 206,
          mimeType: "audio/mp4",
        },
      ],
      errorToastCount: 0,
    },
    yutieWork: {
      pathname: "/creation/yutie",
      heroPlayerMounted: true,
      stageCount: 2,
      lyricsCount: 35,
      commentsReady: true,
      commentApiPaths: ["/api/notes/creation-yutie/comments/"],
      consoleErrors: [],
      pageErrors: [],
      m4aRequestsBeforeClick: [],
      m4aRequestsAfterClick: [
        {
          url: "http://127.0.0.1:9999/creation-media/yutie/stage-01-whammy-sample.v1.m4a",
          status: 206,
          mimeType: "audio/mp4",
        },
      ],
      errorToastCount: 0,
    },
    littleRoomWork: {
      pathname: "/creation/a-little-room-for-you",
      heroPlayerMounted: true,
      stageCount: 1,
      lyricsCount: 50,
      commentsReady: true,
      commentApiPaths: ["/api/notes/creation-a-little-room-for-you/comments/"],
      consoleErrors: [],
      pageErrors: [],
      m4aRequestsBeforeClick: [],
      m4aRequestsAfterClick: [
        {
          url: "http://127.0.0.1:9999/creation-media/a-little-room-for-you/stage-01-lovers-rock-dub.v1.m4a",
          status: 206,
          mimeType: "audio/mp4",
        },
      ],
      errorToastCount: 0,
    },
  };

  assert.doesNotThrow(() => assertAudioLazyLoadProbe(validReport));

  // 反例 0：缺少 goldenMilesWork / yutieWork / littleRoomWork 或评论 slug 串页必须失败
  assert.throws(
    () =>
      assertAudioLazyLoadProbe({
        ...validReport,
        littleRoomWork: undefined,
      }),
    /a-little-room-for-you/,
  );
  assert.throws(
    () =>
      assertAudioLazyLoadProbe({
        ...validReport,
        yutieWork: undefined,
      }),
    /yutie/,
  );
  assert.throws(
    () =>
      assertAudioLazyLoadProbe({
        ...validReport,
        goldenMilesWork: undefined,
      }),
    /golden-miles/,
  );
  assert.throws(
    () =>
      assertAudioLazyLoadProbe({
        ...validReport,
        goldenMilesWork: {
          ...validReport.goldenMilesWork,
          commentApiPaths: [
            "/api/notes/creation-golden-miles/comments/",
            "/api/notes/creation-up-to-the-moon/comments/",
          ],
        },
      }),
    /评论接口请求路径异常或存在串页/,
  );
  assert.throws(
    () =>
      assertAudioLazyLoadProbe({
        ...validReport,
        creationWork: {
          ...validReport.creationWork,
          commentApiPaths: undefined,
        },
      }),
    /缺少评论接口请求路径采集数组/,
  );

  // 反例 1：首屏点击前偷跑 .m4a 请求必须失败
  assert.throws(
    () =>
      assertAudioLazyLoadProbe({
        ...validReport,
        creationIndex: {
          ...validReport.creationIndex,
          m4aRequestsBeforeClick: ["http://127.0.0.1/leak.v1.m4a"],
        },
      }),
    /首屏点击前/,
  );

  // 反例 2：点击后未捕获目标 .m4a 请求（防空页面假通过）必须失败
  assert.throws(
    () =>
      assertAudioLazyLoadProbe({
        ...validReport,
        creationWork: {
          ...validReport.creationWork,
          m4aRequestsAfterClick: [],
        },
      }),
    /stage-01-tipsy-v1\.v1\.m4a/,
  );

  // 反例 3：页面出现错误 Toast 必须失败
  assert.throws(
    () =>
      assertAudioLazyLoadProbe({
        ...validReport,
        creationWork: {
          ...validReport.creationWork,
          errorToastCount: 1,
        },
      }),
    /Toast/,
  );
});
