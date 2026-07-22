import fs from "node:fs/promises";
import path from "node:path";
import type { ScanWarning, ThreadRecord } from "./types.js";
import { asBoolean, asString, normalizeThreadId } from "./utils.js";

interface JsonObject {
  [key: string]: unknown;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function payloadFromSessionMeta(record: JsonObject): JsonObject | undefined {
  const payload = record.payload;
  return isObject(payload) ? payload : undefined;
}

export function parseSessionMetaLine(line: string, filePath: string): ThreadRecord | undefined {
  const parsed = JSON.parse(line) as unknown;
  if (!isObject(parsed)) {
    return undefined;
  }

  if (parsed.type !== "session_meta") {
    return undefined;
  }

  const payload = payloadFromSessionMeta(parsed);
  if (!payload) {
    return undefined;
  }

  const rawId = asString(payload.id) ?? asString(payload.session_id) ?? asString(parsed.id);
  if (!rawId) {
    return undefined;
  }

  return {
    id: normalizeThreadId(rawId),
    title: asString(payload.title),
    cwd: asString(payload.cwd),
    modelProvider: asString(payload.model_provider) ?? asString(payload.modelProvider),
    model: asString(payload.model),
    archived: asBoolean(payload.archived),
    filePath,
    sources: ["jsonl_meta"]
  };
}

function previewFromParsedLine(parsed: unknown): string | undefined {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }

  const record = parsed as { type?: unknown; payload?: unknown };
  if (record.type === "session_meta") {
    return undefined;
  }

  const payload = typeof record.payload === "object" && record.payload !== null ? (record.payload as Record<string, unknown>) : undefined;
  const direct = typeof payload?.content === "string" ? payload.content : undefined;
  if (direct) {
    return direct;
  }

  const message = typeof payload?.message === "object" && payload.message !== null ? (payload.message as Record<string, unknown>) : undefined;
  if (typeof message?.content === "string") {
    return message.content;
  }

  const content = Array.isArray(message?.content) ? message.content : Array.isArray(payload?.content) ? payload.content : undefined;
  if (content) {
    const text = content
      .map((part) => {
        if (typeof part === "string") {
          return part;
        }
        if (typeof part === "object" && part !== null && "text" in part) {
          return String((part as { text?: unknown }).text ?? "");
        }
        return "";
      })
      .join(" ")
      .trim();
    if (text) {
      return text;
    }
  }

  return JSON.stringify(parsed);
}

function extractPreview(lines: string[]): string | undefined {
  for (const line of lines.slice(1, 20)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const preview = previewFromParsedLine(JSON.parse(trimmed) as unknown);
      if (preview) {
        return preview.replace(/\s+/g, " ").slice(0, 240);
      }
    } catch {
      continue;
    }
  }

  return undefined;
}

export async function readJsonlSessionMeta(filePath: string): Promise<{
  thread?: ThreadRecord;
  warning?: ScanWarning;
}> {
  try {
    const stat = await fs.stat(filePath);
    const handle = await fs.open(filePath, "r");
    try {
      const readSize = Math.min(Math.max(stat.size, 0), 64 * 1024);
      const buffer = Buffer.alloc(readSize);
      const result = await handle.read(buffer, 0, readSize, 0);
      const lines = buffer.subarray(0, result.bytesRead).toString("utf8").split(/\r?\n/);
      const firstLine = lines[0]?.trim();
      if (!firstLine) {
        return {
          warning: {
            code: "empty_jsonl",
            message: "JSONL file is empty or has an empty first line.",
            filePath
          }
        };
      }

      const thread = parseSessionMetaLine(firstLine, filePath);
      if (!thread) {
        return {
          warning: {
            code: "missing_session_meta",
            message: "First JSONL line is not a session_meta record with an id.",
            filePath
          }
        };
      }

      thread.sizeBytes = stat.size;
      thread.preview = extractPreview(lines);
      return { thread };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return {
      warning: {
        code: "jsonl_read_failed",
        message: error instanceof Error ? error.message : "Failed to read JSONL file.",
        filePath
      }
    };
  }
}

export async function findJsonlFiles(root: string): Promise<string[]> {
  const results: string[] = [];

  async function walk(directory: string): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }

    await Promise.all(
      entries.map(async (entry) => {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath);
          return;
        }

        if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
          results.push(fullPath);
        }
      })
    );
  }

  await walk(root);
  return results.sort((a, b) => a.localeCompare(b));
}

export async function readSessionIndex(indexPath: string): Promise<{
  threads: ThreadRecord[];
  warnings: ScanWarning[];
}> {
  let text: string;
  try {
    text = await fs.readFile(indexPath, "utf8");
  } catch {
    return { threads: [], warnings: [] };
  }

  const threads: ThreadRecord[] = [];
  const warnings: ScanWarning[] = [];
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim();
    if (!line) {
      continue;
    }

    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isObject(parsed)) {
        throw new Error("Record is not an object.");
      }

      const rawId = asString(parsed.id) ?? asString(parsed.session_id) ?? asString(parsed.thread_id);
      if (!rawId) {
        throw new Error("Record does not contain an id.");
      }

      const filePath = asString(parsed.path) ?? asString(parsed.file_path) ?? asString(parsed.rollout_path);
      threads.push({
        id: normalizeThreadId(rawId),
        title: asString(parsed.title),
        cwd: asString(parsed.cwd),
        modelProvider: asString(parsed.model_provider) ?? asString(parsed.modelProvider),
        model: asString(parsed.model),
        archived: asBoolean(parsed.archived),
        filePath,
        createdAt: asString(parsed.created_at) ?? asString(parsed.createdAt),
        updatedAt: asString(parsed.updated_at) ?? asString(parsed.updatedAt),
        rolloutPath: asString(parsed.rollout_path) ?? filePath,
        sources: ["session_index"]
      });
    } catch (error) {
      warnings.push({
        code: "bad_session_index_line",
        message: error instanceof Error ? error.message : "Invalid session_index.jsonl line.",
        filePath: indexPath,
        line: index + 1
      });
    }
  }

  return { threads, warnings };
}
