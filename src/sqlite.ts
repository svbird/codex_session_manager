import fs from "node:fs/promises";
import type { ScanWarning, ThreadRecord } from "./types.js";
import { asBoolean, asString, normalizeThreadId } from "./utils.js";

interface DatabaseSyncConstructor {
  new (path: string, options?: { readOnly?: boolean }): {
    prepare(sql: string): {
      all(...params: unknown[]): unknown[];
    };
    close(): void;
  };
}

interface SqliteModule {
  DatabaseSync: DatabaseSyncConstructor;
}

interface SqliteThreadRow {
  id?: unknown;
  rollout_path?: unknown;
  cwd?: unknown;
  model_provider?: unknown;
  model?: unknown;
  title?: unknown;
  archived?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

export async function readSqliteThreads(sqlitePath: string): Promise<{
  threads: ThreadRecord[];
  warnings: ScanWarning[];
}> {
  try {
    await fs.access(sqlitePath);
  } catch {
    return { threads: [], warnings: [] };
  }

  let sqlite: SqliteModule;
  try {
    sqlite = (await import("node:sqlite")) as SqliteModule;
  } catch (error) {
    return {
      threads: [],
      warnings: [
        {
          code: "sqlite_unavailable",
          message: error instanceof Error ? error.message : "node:sqlite is unavailable.",
          filePath: sqlitePath
        }
      ]
    };
  }

  let db: InstanceType<DatabaseSyncConstructor> | undefined;
  try {
    db = new sqlite.DatabaseSync(sqlitePath, { readOnly: true });
    const rows = db.prepare(
      "SELECT id, rollout_path, cwd, model_provider, model, title, archived, created_at, updated_at FROM threads"
    ).all() as SqliteThreadRow[];

    const threads = rows
      .map((row): ThreadRecord | undefined => {
        const rawId = asString(row.id);
        if (!rawId) {
          return undefined;
        }

        return {
          id: normalizeThreadId(rawId),
          rolloutPath: asString(row.rollout_path),
          filePath: asString(row.rollout_path),
          cwd: asString(row.cwd),
          modelProvider: asString(row.model_provider),
          model: asString(row.model),
          title: asString(row.title),
          archived: asBoolean(row.archived),
          createdAt: asString(row.created_at),
          updatedAt: asString(row.updated_at),
          sources: ["sqlite_threads"]
        };
      })
      .filter((thread): thread is ThreadRecord => thread !== undefined);

    return { threads, warnings: [] };
  } catch (error) {
    return {
      threads: [],
      warnings: [
        {
          code: "sqlite_read_failed",
          message: error instanceof Error ? error.message : "Failed to read SQLite threads table.",
          filePath: sqlitePath
        }
      ]
    };
  } finally {
    db?.close();
  }
}
