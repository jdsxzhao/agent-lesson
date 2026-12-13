import { createInterface } from "node:readline";

import type { Agent } from "./agent.js";
import { listMemories } from "./memory.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SESSION_DIR = join(homedir(), ".agent-lesson", "sessions");

export interface SessionOptions {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  agent: Agent;
}

export function saveSession(sessionId: string, messages: unknown[]): void {
  mkdirSync(SESSION_DIR, { recursive: true });
  const sessionFile = join(SESSION_DIR, `${sessionId}.json`);
  try {
    writeFileSync(sessionFile, JSON.stringify(messages, null, 2));
  } catch {}
}

export function loadSession(sessionId: string): unknown[] | null {
  if (!existsSync(SESSION_DIR)) return null;
  const sessionFile = join(SESSION_DIR, `${sessionId}.json`);
  try {
    return JSON.parse(readFileSync(sessionFile, "utf-8"));
  } catch {
    return null;
  }
}

export function getLatestSessionId(): string | null {
  if (!existsSync(SESSION_DIR)) return null;

  const files = readdirSync(SESSION_DIR, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".json"))
    .map(entry => ({
      name: entry.name,
      modified: statSync(join(SESSION_DIR, entry.name)).mtimeMs,
    }));

  // 最近修改的排在最前面
  files.sort((a, b) => b.modified - a.modified);

  // 文件名是「会话ID.json」，去掉扩展名就得到 ID
  return files[0]?.name.slice(0, -5) ?? null;
}

const EXIT_COMMANDS = new Set(["exit", "quit"]);

function isTTY(stream: NodeJS.ReadableStream | NodeJS.WritableStream): boolean {
  return "isTTY" in stream && stream.isTTY === true;
}

let currentRequest: AbortController | undefined;
export async function runSession({
  input,
  output,
  agent,
}: SessionOptions): Promise<void> {
  const readline = createInterface({
    input,
    output,
    terminal: isTTY(input) && isTTY(output),
  });
  let interrupted = false;
  let closed = false;
  let goodbyeWritten = false;

  const writeGoodbye = () => {
    if (!goodbyeWritten) {
      output.write(`\nBye! current sessionId: ${agent.sessionId}\n`);
      goodbyeWritten = true;
    }
  };

  readline.once("SIGINT", () => {
    if (currentRequest) {
      currentRequest.abort();
      output.write(`\n[interrupted]\n\n`);
    }
    interrupted = true;
    writeGoodbye();
    readline.close();
  });
  readline.once("close", () => {
    closed = true;
  });

  output.write(
    "\nAgent Lesson - A minimal TypeScript agent playground\n\n" +
      "Type a message, or 'exit'/'quit' to leave.\n" +
      "Try the example input: foo\n\n",
  );

  readline.setPrompt("> ");
  readline.prompt();

  try {
    for await (const answer of readline) {
      if (interrupted) {
        break;
      }
      const message = answer.trim();
      if (EXIT_COMMANDS.has(message.toLowerCase())) {
        writeGoodbye();
        break;
      }
      if (message === "/memory") {
        const memories = listMemories();
        if (memories.length === 0) {
          output.write("No memories saved yet.\n\n");
        } else {
          output.write(`${memories.length} memories:\n`);
          for (const m of memories) {
            const desc = m.description ? ` — ${m.description}` : "";
            output.write(`  [${m.type}] ${m.name}${desc}\n`);
          }
          output.write("\n");
        }
        readline.prompt();
        continue;
      }
      if (!message) {
        readline.prompt();
        continue;
      }

      try {
        currentRequest = new AbortController();
        let printedText = false;

        const response = await agent.respond(
          message,
          (event) => {
            switch (event.type) {
              case "text_delta":
                output.write(event.text);
                printedText = true;
                break;
              case "tool_call":
                output.write(
                  `\n[tool] ${event.name}\n` + `[args] ${event.arguments}\n`,
                );
                break;
              case "tool_result":
                output.write(`[result] ${event.result}\n\n`);
                break;
            }
          },
          currentRequest.signal,
        );
        output.write(`${response.content}\n\n`);
      } catch (error: any) {
        if (error instanceof Error && error.name === "AbortError") {
          // Ctrl+C 导致的正常中断，不显示 agent error
        } else {
          const detail = error instanceof Error ? error.message : String(error);
          output.write(`[agent error] ${detail}\n\n`);
        }
      }
      readline.prompt();
    }
  } finally {
    if (!closed) {
      readline.close();
    }
  }
}
