import fs from "node:fs/promises";
import path from "node:path";
import { findJsonlFiles, readSessionIndex } from "./jsonl.js";
import { scanCodexHome, scanCodexHomeDetailed } from "./scan.js";
import type { BackupScanReport, BackupSummary, RestorePlan, RestorePlanConflict, ThreadRecord } from "./types.js";

const TOOL_VERSION = "0.1.0";

interface DirentLike {
  name: string;
  isDirectory(): boolean;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readDir(directory: string): Promise<DirentLike[]> {
  try {
    return await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function isCodexLikeDirectory(directory: string): Promise<boolean> {
  const candidates = [
    path.join(directory, "sessions"),
    path.join(directory, "archived_sessions"),
    path.join(directory, "session_index.jsonl"),
    path.join(directory, "state_5.sqlite"),
    path.join(directory, "config.toml")
  ];

  for (const candidate of candidates) {
    if (await exists(candidate)) {
      return true;
    }
  }

  return false;
}

export async function findBackupCandidates(backupRoot: string): Promise<string[]> {
  const resolvedRoot = path.resolve(backupRoot);
  const candidates: string[] = [];

  async function walk(directory: string): Promise<void> {
    if (await isCodexLikeDirectory(directory)) {
      candidates.push(directory);
      return;
    }

    const entries = await readDir(directory);
    await Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => walk(path.join(directory, entry.name)))
    );
  }

  await walk(resolvedRoot);
  return candidates.sort((a, b) => a.localeCompare(b));
}

function countBy(values: Array<string | undefined>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    if (!value) {
      continue;
    }
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

async function summarizeBackup(backupPath: string): Promise<BackupSummary> {
  const details = await scanCodexHomeDetailed(backupPath);
  const [sessionJsonl, archivedJsonl, indexResult] = await Promise.all([
    findJsonlFiles(path.join(backupPath, "sessions")),
    findJsonlFiles(path.join(backupPath, "archived_sessions")),
    readSessionIndex(path.join(backupPath, "session_index.jsonl"))
  ]);

  return {
    path: backupPath,
    jsonlFileCount: sessionJsonl.length + archivedJsonl.length,
    sessionIndexRecordCount: indexResult.threads.length,
    sqliteThreadCount: details.sqliteThreads.length,
    providerCounts: countBy(details.snapshot.threads.map((thread) => thread.modelProvider)),
    cwdCounts: countBy(details.snapshot.threads.map((thread) => thread.cwd)),
    brokenJsonlCount: (details.snapshot.warnings ?? []).filter((warning) =>
      ["empty_jsonl", "missing_session_meta", "jsonl_read_failed"].includes(warning.code)
    ).length,
    threadCount: details.snapshot.threads.length
  };
}

export async function scanBackups(backupRoot: string): Promise<BackupScanReport> {
  const candidates = await findBackupCandidates(backupRoot);
  const backups = await Promise.all(candidates.map(summarizeBackup));
  return {
    backupRoot: path.resolve(backupRoot),
    generatedAt: new Date().toISOString(),
    backups
  };
}

function titleKey(thread: ThreadRecord): string | undefined {
  return thread.title?.trim().toLowerCase();
}

function resolveBackupFile(fromBackup: string, thread: ThreadRecord): string | undefined {
  const filePath = thread.filePath ?? thread.rolloutPath;
  if (!filePath) {
    return undefined;
  }

  return path.isAbsolute(filePath) ? filePath : path.join(fromBackup, filePath);
}

function planDestination(codexHome: string | undefined, fromBackup: string, sourceFile: string | undefined): string | undefined {
  if (!codexHome || !sourceFile) {
    return undefined;
  }

  const relative = path.relative(fromBackup, sourceFile);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return path.join(codexHome, "sessions", path.basename(sourceFile));
  }

  return path.join(codexHome, relative);
}

export async function createRestorePlan(options: {
  fromBackup: string;
  threadIds: string[];
  codexHome?: string;
}): Promise<RestorePlan> {
  const fromBackup = path.resolve(options.fromBackup);
  const backupSnapshot = await scanCodexHome(fromBackup);
  const targetSnapshot = options.codexHome ? await scanCodexHome(options.codexHome) : undefined;

  const requested = new Set(options.threadIds);
  const selectedThreads = backupSnapshot.threads.filter((thread) => requested.size === 0 || requested.has(thread.id));
  const selectedIds = new Set(selectedThreads.map((thread) => thread.id));
  const conflicts: RestorePlanConflict[] = [];

  for (const requestedId of requested) {
    if (!selectedIds.has(requestedId)) {
      conflicts.push({
        threadId: requestedId,
        kind: "missing_source_jsonl",
        message: "Requested thread was not found in the backup scan."
      });
    }
  }

  const targetIds = new Set(targetSnapshot?.threads.map((thread) => thread.id) ?? []);
  const targetTitles = new Map<string, ThreadRecord[]>();
  for (const thread of targetSnapshot?.threads ?? []) {
    const key = titleKey(thread);
    if (!key) {
      continue;
    }
    targetTitles.set(key, [...(targetTitles.get(key) ?? []), thread]);
  }

  const copyFiles: RestorePlan["copyFiles"] = [];
  for (const thread of selectedThreads) {
    if (targetIds.has(thread.id)) {
      conflicts.push({
        threadId: thread.id,
        kind: "duplicate_thread_id",
        message: "Target Codex home already contains this thread id."
      });
    }

    const key = titleKey(thread);
    const sameTitle = key ? targetTitles.get(key) ?? [] : [];
    for (const possible of sameTitle.filter((candidate) => candidate.id !== thread.id)) {
      conflicts.push({
        threadId: thread.id,
        kind: "possible_duplicate_title",
        message: "Target Codex home contains a different thread with the same title.",
        details: { existingThreadId: possible.id, title: thread.title }
      });
    }

    const sourceFile = resolveBackupFile(fromBackup, thread);
    if (!sourceFile || !(await exists(sourceFile))) {
      conflicts.push({
        threadId: thread.id,
        kind: "missing_source_jsonl",
        message: "Selected thread has no readable source JSONL file.",
        details: { filePath: sourceFile }
      });
      continue;
    }

    copyFiles.push({
      threadId: thread.id,
      from: sourceFile,
      to: planDestination(options.codexHome, fromBackup, sourceFile)
    });
  }

  return {
    toolVersion: TOOL_VERSION,
    generatedAt: new Date().toISOString(),
    codexHome: options.codexHome ? path.resolve(options.codexHome) : undefined,
    operation: "restore_threads",
    fromBackup,
    affectedThreadIds: [...selectedIds],
    copyFiles,
    addSessionIndexRecords: selectedThreads,
    sqliteThreads: selectedThreads.filter((thread) => thread.sources.includes("sqlite_threads")),
    conflicts,
    preconditions: [
      "This is a dry-run restore plan. No files have been copied.",
      "Before applying any restore operation, create a full backup of the target Codex home.",
      "Duplicate thread ids must be resolved before apply."
    ],
    rollbackBackupId: undefined
  };
}
