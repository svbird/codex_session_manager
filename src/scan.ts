import fs from "node:fs/promises";
import path from "node:path";
import { readConfigToml } from "./configToml.js";
import { findJsonlFiles, readJsonlSessionMeta, readSessionIndex } from "./jsonl.js";
import { readSqliteThreads } from "./sqlite.js";
import type { CodexHomeSnapshot, ProjectRecord, ScanWarning, ThreadRecord, ThreadSource } from "./types.js";
import { preferDefined, uniquePush } from "./utils.js";

export interface CodexHomeScanDetails {
  snapshot: CodexHomeSnapshot;
  jsonlThreads: ThreadRecord[];
  sessionIndexThreads: ThreadRecord[];
  sqliteThreads: ThreadRecord[];
  sessionFiles: string[];
  archivedFiles: string[];
  sessionIndexPath: string;
  sqlitePath: string;
  configPath: string;
}

function sourceRank(source: ThreadSource): number {
  switch (source) {
    case "sqlite_threads":
      return 3;
    case "session_index":
      return 2;
    case "jsonl_meta":
      return 1;
  }
}

function mergeThread(existing: ThreadRecord | undefined, incoming: ThreadRecord): ThreadRecord {
  if (!existing) {
    return { ...incoming, sources: [...incoming.sources] };
  }

  for (const source of incoming.sources) {
    uniquePush(existing.sources, source);
  }
  existing.sources.sort((a, b) => sourceRank(b) - sourceRank(a));

  existing.title = preferDefined(existing.title, incoming.title);
  existing.cwd = preferDefined(existing.cwd, incoming.cwd);
  existing.modelProvider = preferDefined(existing.modelProvider, incoming.modelProvider);
  existing.model = preferDefined(existing.model, incoming.model);
  existing.archived = preferDefined(existing.archived, incoming.archived);
  existing.filePath = preferDefined(existing.filePath, incoming.filePath);
  existing.sizeBytes = preferDefined(existing.sizeBytes, incoming.sizeBytes);
  existing.createdAt = preferDefined(existing.createdAt, incoming.createdAt);
  existing.updatedAt = preferDefined(existing.updatedAt, incoming.updatedAt);
  existing.rolloutPath = preferDefined(existing.rolloutPath, incoming.rolloutPath);
  existing.preview = preferDefined(existing.preview, incoming.preview);

  return existing;
}

function mergeThreads(threadLists: ThreadRecord[][]): ThreadRecord[] {
  const byId = new Map<string, ThreadRecord>();

  for (const thread of threadLists.flat()) {
    byId.set(thread.id, mergeThread(byId.get(thread.id), thread));
  }

  return [...byId.values()].sort((a, b) => {
    const aTime = a.updatedAt ?? a.createdAt ?? "";
    const bTime = b.updatedAt ?? b.createdAt ?? "";
    return bTime.localeCompare(aTime) || a.id.localeCompare(b.id);
  });
}

function aggregateHistoryProjects(threads: ThreadRecord[]): ProjectRecord[] {
  const byPath = new Map<string, ProjectRecord>();

  for (const thread of threads) {
    if (!thread.cwd) {
      continue;
    }

    const current =
      byPath.get(thread.cwd) ??
      ({
        path: thread.cwd,
        threadCount: 0,
        archivedThreadCount: 0,
        titles: [],
        source: "history"
      } satisfies ProjectRecord);

    current.threadCount = (current.threadCount ?? 0) + 1;
    if (thread.archived) {
      current.archivedThreadCount = (current.archivedThreadCount ?? 0) + 1;
    }
    if (thread.updatedAt && (!current.latestUpdatedAt || thread.updatedAt > current.latestUpdatedAt)) {
      current.latestUpdatedAt = thread.updatedAt;
    }
    if (thread.title && !current.titles?.includes(thread.title) && (current.titles?.length ?? 0) < 8) {
      current.titles = [...(current.titles ?? []), thread.title];
    }

    byPath.set(thread.cwd, current);
  }

  return [...byPath.values()];
}

async function addProjectExistence(projects: ProjectRecord[]): Promise<ProjectRecord[]> {
  return Promise.all(
    projects.map(async (project) => {
      try {
        await fs.access(project.path);
        return { ...project, exists: true };
      } catch {
        return { ...project, exists: false };
      }
    })
  );
}

function mergeProjects(configProjects: ProjectRecord[], historyProjects: ProjectRecord[]): ProjectRecord[] {
  const byPath = new Map<string, ProjectRecord>();
  for (const project of configProjects) {
    byPath.set(project.path, { ...project });
  }

  for (const historyProject of historyProjects) {
    const current = byPath.get(historyProject.path);
    if (!current) {
      byPath.set(historyProject.path, { ...historyProject });
      continue;
    }

    byPath.set(historyProject.path, {
      ...current,
      threadCount: historyProject.threadCount,
      archivedThreadCount: historyProject.archivedThreadCount,
      latestUpdatedAt: historyProject.latestUpdatedAt,
      titles: historyProject.titles,
      source: "merged"
    });
  }

  return [...byPath.values()].sort((a, b) => {
    const countDiff = (b.threadCount ?? 0) - (a.threadCount ?? 0);
    return countDiff || (b.latestUpdatedAt ?? "").localeCompare(a.latestUpdatedAt ?? "") || a.path.localeCompare(b.path);
  });
}

export async function scanCodexHomeDetailed(codexHome: string): Promise<CodexHomeScanDetails> {
  const sessionsPath = path.join(codexHome, "sessions");
  const archivedSessionsPath = path.join(codexHome, "archived_sessions");
  const indexPath = path.join(codexHome, "session_index.jsonl");
  const sqlitePath = path.join(codexHome, "state_5.sqlite");
  const configPath = path.join(codexHome, "config.toml");

  const [sessionFiles, archivedFiles, indexResult, sqliteResult, configResult] = await Promise.all([
    findJsonlFiles(sessionsPath),
    findJsonlFiles(archivedSessionsPath),
    readSessionIndex(indexPath),
    readSqliteThreads(sqlitePath),
    readConfigToml(configPath)
  ]);

  const warnings: ScanWarning[] = [...indexResult.warnings, ...sqliteResult.warnings, ...configResult.warnings];
  const metaResults = await Promise.all(
    [...sessionFiles, ...archivedFiles].map(async (filePath) => {
      const result = await readJsonlSessionMeta(filePath);
      if (result.warning) {
        warnings.push(result.warning);
      }
      if (result.thread && archivedFiles.includes(filePath)) {
        result.thread.archived = true;
      }
      return result.thread;
    })
  );

  const jsonlThreads = metaResults.filter((thread): thread is ThreadRecord => thread !== undefined);
  const threads = mergeThreads([jsonlThreads, indexResult.threads, sqliteResult.threads]);
  const projects = await addProjectExistence(mergeProjects(configResult.projects, aggregateHistoryProjects(threads)));

  const snapshot = {
    codexHome,
    generatedAt: new Date().toISOString(),
    threads,
    providers: configResult.providers,
    projects,
    issues: [],
    warnings
  };

  return {
    snapshot,
    jsonlThreads,
    sessionIndexThreads: indexResult.threads,
    sqliteThreads: sqliteResult.threads,
    sessionFiles,
    archivedFiles,
    sessionIndexPath: indexPath,
    sqlitePath,
    configPath
  };
}

export async function scanCodexHome(codexHome: string): Promise<CodexHomeSnapshot> {
  const details = await scanCodexHomeDetailed(codexHome);
  return details.snapshot;
}
