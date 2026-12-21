import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { creationWorksMeta } from "./vite-creation-works.mjs";

const SITE_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("creationWorksMeta 仅接管带 ?meta 查询的 /content/creations/*.json，剥离长篇 story 与双语 lyrics", () => {
  const plugin = creationWorksMeta();
  const gmPath = resolve(SITE_DIR, "content", "creations", "golden-miles.json");

  assert.equal(plugin.load(gmPath), null);
  assert.equal(plugin.load(`${SITE_DIR}/content/notes/student.md?meta`), null);

  const loaded = plugin.load(`${gmPath}?meta&t=123`);
  assert.ok(loaded && typeof loaded.code === "string");
  assert.equal(loaded.moduleSideEffects, false);
  assert.ok(loaded.code.startsWith("export default "));

  const parsed = JSON.parse(loaded.code.replace(/^export default\s+/, "").replace(/;\s*$/, ""));
  assert.equal(parsed.slug, "golden-miles");
  assert.deepEqual(parsed.lyrics, []);
  assert.equal(parsed.stages.length, 1);
  assert.equal(parsed.stages[0].id, "stage-02");
  assert.equal(
    parsed.stages[0].audioSrc,
    "/creation-media/golden-miles/stage-02-drum-drop.v1.m4a",
  );
  assert.equal(parsed.stages[0].story, "_");
});
