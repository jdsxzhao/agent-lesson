#!/usr/bin/env node

import { createAgent } from "./agent.js";
import { getLatestSessionId, loadSession, runSession } from "./session.js";

try {
  const agent = createAgent();
  const argv = process.argv.slice(2);
  const resumeIndex = argv.indexOf("--resume");
  const next = resumeIndex !== -1 ? argv[resumeIndex + 1] : undefined;

  const sessionId = next?.startsWith("--")
    ? undefined
    : !!next
      ? next
      : getLatestSessionId();

  if (resumeIndex !== -1 && sessionId) {
    const saved = loadSession(sessionId);
    if (saved) {
      agent.loadHistory(saved as any);
      console.log(`(resumed ${saved.length} messages)`);
    }
  }
  await runSession({
    input: process.stdin,
    output: process.stdout,
    agent,
  });
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`yl failed: ${detail}\n`);
  process.exitCode = 1;
}
