import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { formatFrontmatter, parseFrontmatter } from "../src/frontmatter.js";
import {
  buildMemoryPromptSection,
  formatMemoriesForInjection,
  getIndexPath,
  isRecallableQuery,
  listMemories,
  loadMemoryIndex,
  MAX_INDEX_BYTES,
  MAX_INDEX_LINES,
  MAX_MEMORY_BYTES_PER_FILE,
  MAX_SESSION_MEMORY_BYTES,
  memoryFreshnessWarning,
  saveMemory,
  selectRelevantMemories,
  startMemoryPrefetch,
} from "../src/memory.js";
import { executeTool } from "../src/tools.js";

function withTempMemoryDir(fn: (dir: string) => void | Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-lesson-memory-"));
    const prev = process.env.AGENT_LESSON_MEMORY_DIR;
    process.env.AGENT_LESSON_MEMORY_DIR = dir;
    try {
      await fn(dir);
    } finally {
      if (prev === undefined) {
        delete process.env.AGENT_LESSON_MEMORY_DIR;
      } else {
        process.env.AGENT_LESSON_MEMORY_DIR = prev;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("parseFrontmatter and formatFrontmatter round-trip cleanly", () => {
  const formatted = formatFrontmatter(
    {
      name: "不要在回复末尾总结",
      description: "用户明确要求省略总结段落",
      type: "feedback",
    },
    "**Why:** 节省时间\n**How to apply:** 直接给结果",
  );
  const parsed = parseFrontmatter(formatted.replace(/\n/g, "\r\n"));
  assert.equal(parsed.meta.name, "不要在回复末尾总结");
  assert.equal(parsed.meta.description, "用户明确要求省略总结段落");
  assert.equal(parsed.meta.type, "feedback");
  assert.match(parsed.body, /\*\*Why:\*\* 节省时间/);
});

test(
  "saveMemory writes frontmatter file, updates MEMORY.md index, and lists entries",
  withTempMemoryDir(() => {
    const f1 = saveMemory({
      name: "Deploy Staging",
      description: "Always deploy test changes to staging first",
      type: "project",
      content: "Deploy to https://staging.example.com before prod.",
    });
    const f2 = saveMemory({
      name: "不要总结",
      description: "回答末尾不要加总结段落",
      type: "feedback",
      content: "直接输出结果即可。",
    });

    assert.equal(f1, "project_deploy_staging.md");
    assert.equal(f2, "feedback_不要总结.md");

    const memories = listMemories();
    assert.equal(memories.length, 2);
    assert.equal(memories[0].type, "feedback");
    assert.equal(memories[1].type, "project");

    const index = loadMemoryIndex();
    assert.match(index, /\[Deploy Staging\]\(project_deploy_staging\.md\)/);
    assert.match(index, /\[不要总结\]\(feedback_不要总结\.md\)/);

    const promptSection = buildMemoryPromptSection();
    assert.match(promptSection, /# Memory System/);
    assert.match(promptSection, /## Current Memory Index/);
    assert.match(promptSection, /Deploy Staging/);
  }),
);

test(
  "loadMemoryIndex enforces 200-line and 25KB dual truncation",
  withTempMemoryDir(() => {
    const indexPath = getIndexPath();
    const manyLines = Array.from(
      { length: MAX_INDEX_LINES + 25 },
      (_, i) => `- item ${i}`,
    ).join("\n");
    writeFileSync(indexPath, manyLines, "utf-8");
    const lineTruncated = loadMemoryIndex();
    assert.match(lineTruncated, /too many memory entries/);

    const hugeSingleLine = "x".repeat(MAX_INDEX_BYTES + 2000);
    writeFileSync(indexPath, hugeSingleLine, "utf-8");
    const byteTruncated = loadMemoryIndex();
    assert.match(byteTruncated, /index too large/);
  }),
);

test("memoryFreshnessWarning warns only when older than 1 day", () => {
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  assert.equal(memoryFreshnessWarning(now - 6 * 3600_000, now), "");
  assert.equal(memoryFreshnessWarning(now - 25 * 3600_000, now), "");

  const warning = memoryFreshnessWarning(now - 5 * 86_400_000, now);
  assert.match(warning, /5 days old/);
  assert.match(warning, /Verify against current code/);
});

test(
  "selectRelevantMemories uses sideQuery, deduplicates alreadySurfaced, truncates >4KB, and formats reminders",
  withTempMemoryDir((dir) => {
    const deployFile = saveMemory({
      name: "CI CD Notes",
      description: "Deployment pipeline and staging URL",
      type: "project",
      content: "A".repeat(MAX_MEMORY_BYTES_PER_FILE + 500),
    });
    const oldMtime = new Date(Date.now() - 4 * 86_400_000);
    utimesSync(join(dir, deployFile), oldMtime, oldMtime);

    saveMemory({
      name: "Unrelated Memory",
      description: "Favorite coffee shop",
      type: "user",
      content: "Likes pour-over coffee.",
    });

    const surfaced = new Set<string>();
    const sideQuery = async () =>
      `\`\`\`json\n{"selected_memories": ["${deployFile}"]}\n\`\`\``;

    return selectRelevantMemories("部署流程怎么走", sideQuery, surfaced).then(
      async (first) => {
        assert.equal(first.length, 1);
        assert.match(first[0].header, /4 days old/);
        assert.match(first[0].content, /memory file too large/);

        const injected = formatMemoriesForInjection(first);
        assert.match(injected, /^<system-reminder>/);
        assert.match(injected, /<\/system-reminder>$/);

        surfaced.add(first[0].path);
        const second = await selectRelevantMemories(
          "部署流程怎么走",
          sideQuery,
          surfaced,
        );
        assert.equal(second.length, 0);
      },
    );
  }),
);

test(
  "startMemoryPrefetch enforces query/budget/file gates and updates settled non-blockingly",
  withTempMemoryDir(async () => {
    const dummySideQuery = async () => '{"selected_memories": []}';

    // Gate 1: query validity
    assert.equal(isRecallableQuery("hi"), false);
    assert.equal(isRecallableQuery("好"), false);
    assert.equal(isRecallableQuery("部署"), true);
    assert.equal(isRecallableQuery("deploy staging"), true);

    // Gate 3: no memory files yet
    assert.equal(
      startMemoryPrefetch("deploy staging", dummySideQuery, new Set(), 0),
      null,
    );

    const filename = saveMemory({
      name: "Staging Env",
      description: "Where to deploy test builds",
      type: "project",
      content: "Use staging.example.com",
    });

    // Gate 1 with memory present
    assert.equal(
      startMemoryPrefetch("hi", dummySideQuery, new Set(), 0),
      null,
    );

    // Gate 2: budget exhausted
    assert.equal(
      startMemoryPrefetch(
        "deploy staging",
        dummySideQuery,
        new Set(),
        MAX_SESSION_MEMORY_BYTES,
      ),
      null,
    );

    // Non-blocking prefetch handle settles asynchronously
    let resolveSideQuery!: (value: string) => void;
    const controlledSideQuery = () =>
      new Promise<string>((resolve) => {
        resolveSideQuery = resolve;
      });

    const prefetch = startMemoryPrefetch(
      "deploy staging",
      controlledSideQuery,
      new Set(),
      0,
    );
    assert.ok(prefetch);
    assert.equal(prefetch.settled, false);
    assert.equal(prefetch.consumed, false);

    resolveSideQuery(JSON.stringify({ selected_memories: [filename] }));
    const results = await prefetch.promise;
    // Allow microtask `.then(() => { handle.settled = true })` to flush.
    await Promise.resolve();
    assert.equal(prefetch.settled, true);
    assert.equal(results.length, 1);
  }),
);

test(
  "write_file tool creates memory directory and syncs MEMORY.md automatically",
  withTempMemoryDir(async (dir) => {
    const filePath = join(dir, "user_editor_pref.md");
    const content = formatFrontmatter(
      {
        name: "Editor Preference",
        description: "User prefers Neovim keybindings",
        type: "user",
      },
      "User uses Neovim keybindings in VS Code.",
    );

    await executeTool("write_file", JSON.stringify({ file_path: filePath, content }));
    const index = loadMemoryIndex();
    assert.match(index, /\[Editor Preference\]\(user_editor_pref\.md\)/);
  }),
);
