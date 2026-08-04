import fs from "node:fs/promises";
import path from "node:path";
import { scanCodexHomeDetailed } from "./scan.js";
import type { DoctorReport, HealthIssue, HealthIssueSeverity, ThreadRecord, ThreadSource } from "./types.js";

const HIGH_FREQUENCY_PROJECT_THRESHOLD = 2;

function byId(threads: ThreadRecord[]): Map<string, ThreadRecord> {
  return new Map(threads.map((thread) => [thread.id, thread]));
}

function issue(
  severity: HealthIssueSeverity,
  code: string,
  message: string,
  options: Omit<HealthIssue, "severity" | "code" | "message"> = {}
): HealthIssue {
  return { severity, code, message, ...options };
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function resolveCodexPath(codexHome: string, value: string): string {
  return path.isAbsolute(value) ? value : path.join(codexHome, value);
}

function summarize(issues: HealthIssue[]): Record<HealthIssueSeverity, number> {
  return issues.reduce<Record<HealthIssueSeverity, number>>(
    (summary, current) => {
      summary[current.severity] += 1;
      return summary;
    },
    { info: 0, warning: 0, error: 0, danger: 0 }
  );
}

export async function doctorCodexHome(codexHome: string): Promise<DoctorReport> {
  const details = await scanCodexHomeDetailed(codexHome);
  const { snapshot } = details;
  const issues: HealthIssue[] = [];

  for (const warning of snapshot.warnings ?? []) {
    issues.push(
      issue("warning", `scan_${warning.code}`, warning.message, {
        filePath: warning.filePath,
        details: warning.line ? { line: warning.line, ...warning.details } : warning.details
      })
    );
  }

  const jsonlById = byId(details.jsonlThreads);
  const indexById = byId(details.sessionIndexThreads);
  const sqliteById = byId(details.sqliteThreads);

  for (const thread of details.jsonlThreads) {
    if (!indexById.has(thread.id)) {
      issues.push(
        issue(
          "warning",
          "jsonl_missing_session_index",
          "Data exists on disk, but session_index.jsonl has no matching record. This is an index/display issue, not missing conversation data.",
          { threadId: thread.id, filePath: thread.filePath }
        )
      );
    }
  }

  for (const thread of details.sessionIndexThreads) {
    if (!jsonlById.has(thread.id)) {
      issues.push(
        issue(
          "error",
          "session_index_missing_jsonl",
          "session_index.jsonl references a thread, but no matching JSONL conversation file was found.",
          { threadId: thread.id, filePath: thread.filePath ?? thread.rolloutPath }
        )
      );
    }
  }

  for (const thread of details.sqliteThreads) {
    const rolloutPath = thread.rolloutPath ?? thread.filePath;
    if (!rolloutPath) {
      continue;
    }

    const resolved = resolveCodexPath(codexHome, rolloutPath);
    if (!(await exists(resolved))) {
      issues.push(
        issue(
          "error",
          "sqlite_rollout_path_missing",
          "SQLite threads.rollout_path points to a file that does not exist. This can break thread display even if other indexes exist.",
          { threadId: thread.id, filePath: resolved }
        )
      );
    }
  }

  for (const [id, jsonlThread] of jsonlById) {
    const sqliteThread = sqliteById.get(id);
    if (!sqliteThread) {
      continue;
    }

    if (jsonlThread.modelProvider && sqliteThread.modelProvider && jsonlThread.modelProvider !== sqliteThread.modelProvider) {
      issues.push(
        issue(
          "warning",
          "jsonl_sqlite_provider_mismatch",
          "JSONL session_meta model_provider differs from SQLite threads.model_provider.",
          {
            threadId: id,
            filePath: jsonlThread.filePath,
            details: { jsonl: jsonlThread.modelProvider, sqlite: sqliteThread.modelProvider }
          }
        )
      );
    }

    if (jsonlThread.cwd && sqliteThread.cwd && jsonlThread.cwd !== sqliteThread.cwd) {
      issues.push(
        issue("warning", "jsonl_sqlite_cwd_mismatch", "JSONL session_meta cwd differs from SQLite threads.cwd.", {
          threadId: id,
          filePath: jsonlThread.filePath,
          details: { jsonl: jsonlThread.cwd, sqlite: sqliteThread.cwd }
        })
      );
    }
  }

  const configuredProviders = new Set(snapshot.providers.map((provider) => provider.name));
  const historicalProviders = new Map<string, { sources: Set<ThreadSource>; threadIds: Set<string> }>();
  const recordHistoricalProviders = (threads: ThreadRecord[], source: ThreadSource): void => {
    for (const thread of threads) {
      const provider = thread.modelProvider;
      if (!provider) {
        continue;
      }
      const current = historicalProviders.get(provider) ?? { sources: new Set<ThreadSource>(), threadIds: new Set<string>() };
      current.sources.add(source);
      current.threadIds.add(thread.id);
      historicalProviders.set(provider, current);
    }
  };
  recordHistoricalProviders(details.jsonlThreads, "jsonl_meta");
  recordHistoricalProviders(details.sqliteThreads, "sqlite_threads");

  for (const [provider, historical] of historicalProviders) {
    if (!configuredProviders.has(provider)) {
      issues.push(
        issue(
          "warning",
          "historical_provider_missing_config",
          "Historical sessions reference a provider that is not present in current config.toml [model_providers.*].",
          {
            details: {
              provider,
              sources: [...historical.sources].sort(),
              threadCount: historical.threadIds.size
            }
          }
        )
      );
    }
  }

  const cwdCounts = new Map<string, number>();
  for (const thread of snapshot.threads) {
    if (thread.cwd) {
      cwdCounts.set(thread.cwd, (cwdCounts.get(thread.cwd) ?? 0) + 1);
    }
  }

  for (const cwd of cwdCounts.keys()) {
    if (!(await exists(cwd))) {
      issues.push(
        issue("warning", "historical_cwd_missing_filesystem", "Historical cwd does not exist on the current filesystem.", {
          filePath: cwd,
          details: { threadCount: cwdCounts.get(cwd) }
        })
      );
    }
  }

  const configuredProjects = new Set(snapshot.projects.filter((project) => project.source !== "history").map((project) => project.path));
  for (const [cwd, count] of cwdCounts) {
    if (count >= HIGH_FREQUENCY_PROJECT_THRESHOLD && !configuredProjects.has(cwd)) {
      issues.push(
        issue(
          "info",
          "frequent_historical_cwd_missing_config_project",
          "High-frequency historical cwd is not listed in current config.toml [projects.*].",
          { filePath: cwd, details: { threadCount: count } }
        )
      );
    }
  }

  return {
    codexHome,
    generatedAt: new Date().toISOString(),
    summary: summarize(issues),
    issues
  };
}
