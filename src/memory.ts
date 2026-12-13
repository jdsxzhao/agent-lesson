import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { formatFrontmatter, parseFrontmatter } from "./frontmatter.js";

export type MemoryType = "user" | "feedback" | "project" | "reference";

export interface MemoryEntry {
  filename: string;
  name: string;
  description: string;
  type: MemoryType;
  content: string;
}

export interface MemoryHeader {
  filename: string;
  filePath: string;
  name: string;
  description: string;
  type: string;
  mtimeMs: number;
}

export interface RelevantMemory {
  path: string;
  content: string;
  mtimeMs: number;
  header: string;
}

export type SideQueryFn = (
  systemPrompt: string,
  userMessage: string,
  signal?: AbortSignal,
) => Promise<string>;

export interface MemoryPrefetch {
  promise: Promise<RelevantMemory[]>;
  settled: boolean;
  consumed: boolean;
}

export const MEMORY_INDEX_FILENAME = "MEMORY.md";
export const MAX_INDEX_LINES = 200;
export const MAX_INDEX_BYTES = 25_000;
export const MAX_MEMORY_BYTES_PER_FILE = 4_096;
export const MAX_SESSION_MEMORY_BYTES = 60_000;
export const MAX_RECALLED_MEMORIES = 5;

const VALID_MEMORY_TYPES = new Set<MemoryType>([
  "user",
  "feedback",
  "project",
  "reference",
]);

const CJK_CHAR_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g;

const SELECT_MEMORIES_PROMPT = `You are selecting memories that will be useful to an AI coding assistant as it processes a user's query. You will be given the user's query and a list of available memory files with their filenames and descriptions.

Return a JSON object with a "selected_memories" array of filenames for the memories that will clearly be useful (up to 5). Only include memories that you are certain will be helpful based on their name and description.
- If you are unsure if a memory will be useful, do not include it.
- If no memories would clearly be useful, return an empty array.`;

export function getProjectHash(cwd: string = process.cwd()): string {
  return createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 16);
}

export function getMemoryDir(cwd: string = process.cwd()): string {
  const override = process.env.AGENT_LESSON_MEMORY_DIR?.trim();
  if (override) {
    return resolve(override);
  }
  return join(
    homedir(),
    ".agent-lesson",
    "projects",
    getProjectHash(cwd),
    "memory",
  );
}

export function getIndexPath(cwd: string = process.cwd()): string {
  return join(getMemoryDir(cwd), MEMORY_INDEX_FILENAME);
}

export function slugify(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  if (slug) return slug;
  return createHash("sha256").update(name).digest("hex").slice(0, 12);
}

function normalizeMemoryType(raw?: string): MemoryType {
  if (raw && VALID_MEMORY_TYPES.has(raw as MemoryType)) {
    return raw as MemoryType;
  }
  return "project";
}

function truncateToMaxBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) {
    return text;
  }
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf-8") > maxBytes) {
    end -= 1;
  }
  return text.slice(0, end);
}

export function listMemories(cwd: string = process.cwd()): MemoryEntry[] {
  const dir = getMemoryDir(cwd);
  if (!existsSync(dir)) return [];

  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".md") && f !== MEMORY_INDEX_FILENAME)
    .sort();

  const entries: MemoryEntry[] = [];
  for (const filename of files) {
    const filePath = join(dir, filename);
    try {
      const raw = readFileSync(filePath, "utf-8");
      const { meta, body } = parseFrontmatter(raw);
      entries.push({
        filename,
        name: meta.name || filename.replace(/\.md$/i, ""),
        description: meta.description || "",
        type: normalizeMemoryType(meta.type),
        content: body,
      });
    } catch {
      // Skip unreadable files so one bad file never breaks memory listing.
    }
  }
  return entries;
}

export function updateMemoryIndex(cwd: string = process.cwd()): void {
  const dir = getMemoryDir(cwd);
  mkdirSync(dir, { recursive: true });
  const memories = listMemories(cwd);
  const lines = ["# Memory Index", ""];
  for (const m of memories) {
    const desc = m.description ? ` — ${m.description}` : "";
    lines.push(`- **[${m.name}](${m.filename})** (${m.type})${desc}`);
  }
  writeFileSync(getIndexPath(cwd), lines.join("\n") + "\n", "utf-8");
}

export function saveMemory(
  entry: Omit<MemoryEntry, "filename">,
  cwd: string = process.cwd(),
): string {
  const dir = getMemoryDir(cwd);
  mkdirSync(dir, { recursive: true });
  const filename = `${entry.type}_${slugify(entry.name)}.md`;
  const formatted = formatFrontmatter(
    {
      name: entry.name,
      description: entry.description,
      type: entry.type,
    },
    entry.content,
  );
  writeFileSync(join(dir, filename), formatted, "utf-8");
  updateMemoryIndex(cwd);
  return filename;
}

export function loadMemoryIndex(cwd: string = process.cwd()): string {
  const indexPath = getIndexPath(cwd);
  if (!existsSync(indexPath)) return "";

  let content = readFileSync(indexPath, "utf-8").replace(/\r\n/g, "\n").trim();
  if (!content) return "";

  const lines = content.split("\n");
  if (lines.length > MAX_INDEX_LINES) {
    content =
      lines.slice(0, MAX_INDEX_LINES).join("\n") +
      "\n\n[... truncated, too many memory entries — keep index entries to one line under ~200 chars ...]";
  }
  if (Buffer.byteLength(content, "utf-8") > MAX_INDEX_BYTES) {
    content =
      truncateToMaxBytes(content, MAX_INDEX_BYTES) +
      "\n\n[... truncated, index too large — keep index entries to one line under ~200 chars ...]";
  }
  return content;
}

export function buildMemoryPromptSection(cwd: string = process.cwd()): string {
  const index = loadMemoryIndex(cwd);
  const memoryDir = getMemoryDir(cwd);

  return `# Memory System

You have a persistent, file-based memory system at \`${memoryDir}\`.

## Memory Types
- **user**: User's role, preferences, knowledge level
- **feedback**: Corrections and guidance from the user (both what to avoid and what worked well; include Why and How to apply)
- **project**: Ongoing work, goals, deadlines, decisions (convert relative dates to absolute dates)
- **reference**: Pointers to external resources

## How to Save Memories
Use the \`write_file\` tool to create a memory file with YAML frontmatter:
\`\`\`markdown
---
name: Short memory title
description: One-line summary used to decide relevance during recall
type: user | feedback | project | reference
---
Memory body here.
\`\`\`
Save to: \`${memoryDir}/\`
Filename format: \`{type}_{slugified_name}.md\`

## What NOT to Save
- Code patterns, file paths, or architecture (read the code instead)
- Git history (use git log)
- Anything already in AGENTS.md / CLAUDE.md
- Ephemeral task details

${index ? `## Current Memory Index\n${index}` : "(No memories saved yet.)"}`;
}

export function memoryAge(mtimeMs: number, nowMs: number = Date.now()): string {
  const days = Math.max(0, Math.floor((nowMs - mtimeMs) / 86_400_000));
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}

export function memoryFreshnessWarning(
  mtimeMs: number,
  nowMs: number = Date.now(),
): string {
  const days = Math.max(0, Math.floor((nowMs - mtimeMs) / 86_400_000));
  if (days <= 1) return "";
  return `This memory is ${days} days old. Memories are point-in-time observations, not live state — claims about code behavior may be outdated. Verify against current code before asserting as fact.`;
}

export function scanMemoryHeaders(cwd: string = process.cwd()): MemoryHeader[] {
  const dir = getMemoryDir(cwd);
  if (!existsSync(dir)) return [];

  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".md") && f !== MEMORY_INDEX_FILENAME)
    .sort();

  const headers: MemoryHeader[] = [];
  for (const filename of files) {
    const filePath = join(dir, filename);
    try {
      const stat = statSync(filePath);
      const raw = readFileSync(filePath, "utf-8");
      const { meta } = parseFrontmatter(raw);
      headers.push({
        filename,
        filePath,
        name: meta.name || filename.replace(/\.md$/i, ""),
        description: meta.description || "",
        type: meta.type || "project",
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // Skip unreadable files.
    }
  }
  return headers;
}

export function formatMemoryManifest(headers: MemoryHeader[]): string {
  return headers
    .map(
      (h) =>
        `- ${h.filename} [${h.type}] ${h.name}${h.description ? `: ${h.description}` : ""}`,
    )
    .join("\n");
}

export function isRecallableQuery(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;
  const cjkMatches = trimmed.match(CJK_CHAR_REGEX);
  if (cjkMatches && cjkMatches.length >= 2) {
    return true;
  }
  return /\s/.test(trimmed);
}

export async function selectRelevantMemories(
  query: string,
  sideQuery: SideQueryFn,
  alreadySurfaced: Set<string>,
  signal?: AbortSignal,
  cwd: string = process.cwd(),
): Promise<RelevantMemory[]> {
  const headers = scanMemoryHeaders(cwd);
  if (headers.length === 0) return [];

  const candidates = headers.filter((h) => !alreadySurfaced.has(h.filePath));
  if (candidates.length === 0) return [];

  const manifest = formatMemoryManifest(candidates);

  try {
    const text = await sideQuery(
      SELECT_MEMORIES_PROMPT,
      `Query: ${query}\n\nAvailable memories:\n${manifest}`,
      signal,
    );

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return [];

    const parsed = JSON.parse(jsonMatch[0]);
    const selectedFilenames: string[] = Array.isArray(parsed?.selected_memories)
      ? parsed.selected_memories.filter((item: unknown): item is string => typeof item === "string")
      : [];
    if (selectedFilenames.length === 0) return [];

    const filenameSet = new Set(selectedFilenames);
    const selected = candidates.filter((h) => filenameSet.has(h.filename));

    return selected.slice(0, MAX_RECALLED_MEMORIES).map((h) => {
      let content = readFileSync(h.filePath, "utf-8");
      if (Buffer.byteLength(content, "utf-8") > MAX_MEMORY_BYTES_PER_FILE) {
        content =
          truncateToMaxBytes(content, MAX_MEMORY_BYTES_PER_FILE) +
          "\n\n[... truncated, memory file too large ...]";
      }
      const freshness = memoryFreshnessWarning(h.mtimeMs);
      const headerText = freshness
        ? `${freshness}\n\nMemory: ${h.filePath}:`
        : `Memory (saved ${memoryAge(h.mtimeMs)}): ${h.filePath}:`;

      return {
        path: h.filePath,
        content,
        mtimeMs: h.mtimeMs,
        header: headerText,
      };
    });
  } catch (err: unknown) {
    if (signal?.aborted) return [];
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[memory] semantic recall failed: ${message}`);
    return [];
  }
}

export function startMemoryPrefetch(
  query: string,
  sideQuery: SideQueryFn,
  alreadySurfaced: Set<string>,
  sessionMemoryBytes: number,
  signal?: AbortSignal,
  cwd: string = process.cwd(),
): MemoryPrefetch | null {
  // Gate 1: skip trivial queries that lack semantic signal.
  if (!isRecallableQuery(query)) return null;

  // Gate 2: stop recalling once session budget is exhausted.
  if (sessionMemoryBytes >= MAX_SESSION_MEMORY_BYTES) return null;

  // Gate 3: skip if no memory files exist on disk.
  const dir = getMemoryDir(cwd);
  if (!existsSync(dir)) return null;
  const hasMemories = readdirSync(dir).some(
    (f) => f.endsWith(".md") && f !== MEMORY_INDEX_FILENAME,
  );
  if (!hasMemories) return null;

  const handle: MemoryPrefetch = {
    promise: selectRelevantMemories(query, sideQuery, alreadySurfaced, signal, cwd),
    settled: false,
    consumed: false,
  };
  handle.promise
    .then(() => {
      handle.settled = true;
    })
    .catch(() => {
      handle.settled = true;
    });
  return handle;
}

export function formatMemoriesForInjection(memories: RelevantMemory[]): string {
  return memories
    .map((m) => `<system-reminder>\n${m.header}\n\n${m.content}\n</system-reminder>`)
    .join("\n\n");
}
