import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const statsWorkflow = readFileSync(
  new URL("../../.github/workflows/update-stats-schedule.yml", import.meta.url),
  "utf8",
);

const contribWorkflow = readFileSync(
  new URL("../../.github/workflows/update-github-contribution-graph.yml", import.meta.url),
  "utf8",
);

function parseStepBlocks(workflowText) {
  const stepsIndex = workflowText.indexOf("    steps:\n");
  assert.ok(stepsIndex >= 0, "workflow must define a steps block");
  return workflowText
    .slice(stepsIndex + "    steps:\n".length)
    .split(/\n(?=      - name: )/)
    .map((block) => block.trim())
    .filter((block) => block.startsWith("- name: "));
}

test("Update Stats triggers only on schedule and manual dispatch", () => {
  const onBlock = statsWorkflow.slice(statsWorkflow.indexOf("on:"), statsWorkflow.indexOf("permissions:"));
  assert.match(onBlock, /schedule:/);
  assert.match(onBlock, /workflow_dispatch:/);
  assert.doesNotMatch(onBlock, /\bpush:/);
});

test("stats sources continue independently and report warnings without failing the workflow", () => {
  const fetchSteps = [
    ["Fetch Bilibili stats", "fetch-bilibili", "python stats/scripts/fetch-bilibili-stats-1.py"],
    ["Fetch CSDN stats", "fetch-csdn", "python stats/scripts/fetch-csdn-stats-2.py"],
    ["Fetch GitHub stats card", "fetch-github", "python stats/scripts/fetch-github-stats-card.py"],
    ["Fetch Hugging Face stats", "fetch-huggingface", "python stats/scripts/fetch-huggingface-stats.py"],
  ];

  for (const [name, id, command] of fetchSteps) {
    assert.match(
      statsWorkflow,
      new RegExp(
        `- name: ${name}\\n\\s+id: ${id}\\n\\s+continue-on-error: true\\n\\s+run: ${command.replaceAll(".", "\\.")}\\n\\s+if: steps\\.install-deps\\.outcome == 'success'`,
      ),
      `${name} must run independently with continue-on-error`,
    );
    const outcomeLine =
      `${id.toUpperCase().replaceAll("-", "_")}_OUTCOME: ` +
      "${{ steps." +
      id +
      ".outcome }}";
    assert.ok(statsWorkflow.includes(outcomeLine), `${name} outcome must be included in the final report`);
  }

  const publishIndex = statsWorkflow.indexOf("- name: Commit and push if changed");
  const reportIndex = statsWorkflow.indexOf("- name: Report fetch failures");
  assert.ok(publishIndex >= 0, "publish step is missing");
  assert.ok(reportIndex > publishIndex, "failure reporting must happen after successful data is pushed");

  const reportBlock = statsWorkflow.slice(reportIndex);
  assert.match(reportBlock, /if: always\(\)/);
  assert.match(reportBlock, /::warning::/);
  assert.doesNotMatch(reportBlock, /\bexit\s+[1-9]/);
});

test("scheduled stats and contribution workflows never exit non-zero on step failures", () => {
  for (const [label, text] of [
    ["Update Stats", statsWorkflow],
    ["Update GitHub Contribution Graph", contribWorkflow],
  ]) {
    const blocks = parseStepBlocks(text);
    assert.ok(blocks.length >= 6, `${label} should contain its workflow steps`);
    for (const block of blocks) {
      const name = block.split("\n", 1)[0];
      assert.match(block, /continue-on-error: true/, `${label} step ${name} must set continue-on-error: true`);
    }
    assert.doesNotMatch(text, /\bexit\s+[1-9]/, `${label} must not explicitly exit non-zero`);
  }
});
