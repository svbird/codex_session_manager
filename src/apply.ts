import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { doctorCodexHome } from "./doctor.js";
import type {
  ApplyResult,
  ApplyPreview,
  BackupCreateResult,
  MigrationPlan,
  PlannedConfigChange,
  PlannedJsonlMetadataChange,
  PlannedSqliteThreadChange,
  RollbackPreview,
  RollbackResult,
  SafetyBackupSummary
} from "./types.js";

const BACKUP_DIR_NAME = ".csm-backups";

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

function timestampId(): string {
  return new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
}

function ensureWithin(parent: string, child: string): void {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Refusing to operate outside expected directory: ${child}`);
  }
}

async function copyIfExists(from: string, to: string, copied: string[]): Promise<void> {
  if (!(await exists(from))) {
    return;
  }

  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.cp(from, to, { recursive: true, force: true });
  copied.push(from);
}

export async function createSafetyBackup(codexHome: string): Promise<BackupCreateResult> {
  const resolvedHome = path.resolve(codexHome);
  const backupId = timestampId();
  const backupPath = path.join(resolvedHome, BACKUP_DIR_NAME, backupId);
  ensureWithin(resolvedHome, backupPath);

  const copied: string[] = [];
  await fs.mkdir(backupPath, { recursive: true });
  await copyIfExists(path.join(resolvedHome, "sessions"), path.join(backupPath, "sessions"), copied);
  await copyIfExists(path.join(resolvedHome, "archived_sessions"), path.join(backupPath, "archived_sessions"), copied);
  await copyIfExists(path.join(resolvedHome, "session_index.jsonl"), path.join(backupPath, "session_index.jsonl"), copied);
  await copyIfExists(path.join(resolvedHome, "config.toml"), path.join(backupPath, "config.toml"), copied);

  const sqliteDirEntries = await fs.readdir(resolvedHome, { withFileTypes: true }).catch(() => []);
  for (const entry of sqliteDirEntries) {
    if (entry.isFile() && entry.name.startsWith("state_5.sqlite")) {
      await copyIfExists(path.join(resolvedHome, entry.name), path.join(backupPath, entry.name), copied);
    }
  }

  await fs.writeFile(
    path.join(backupPath, "backup-meta.json"),
    `${JSON.stringify({ backupId, codexHome: resolvedHome, createdAt: new Date().toISOString(), copied }, null, 2)}\n`,
    "utf8"
  );

  return {
    backupId,
    codexHome: resolvedHome,
    backupPath,
    copied
  };
}

async function updateJsonlMetadata(change: PlannedJsonlMetadataChange): Promise<boolean> {
  if (!change.filePath || !(await exists(change.filePath))) {
    return false;
  }

  const text = await fs.readFile(change.filePath, "utf8");
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const firstLine = lines[0];
  if (!firstLine) {
    return false;
  }

  const parsed = JSON.parse(firstLine) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return false;
  }
  const record = parsed as { type?: unknown; payload?: Record<string, unknown> };
  if (record.type !== "session_meta" || typeof record.payload !== "object" || record.payload === null) {
    return false;
  }

  record.payload[change.field] = change.to;
  lines[0] = JSON.stringify(record);
  await fs.writeFile(change.filePath, lines.join(newline), "utf8");
  return true;
}

function applySqliteChanges(codexHome: string, changes: PlannedSqliteThreadChange[]): number {
  if (changes.length === 0) {
    return 0;
  }

  const sqlitePath = path.join(codexHome, "state_5.sqlite");
  const db = new DatabaseSync(sqlitePath);
  try {
    let updated = 0;
    for (const change of changes) {
      const column = change.field === "cwd" ? "cwd" : "model_provider";
      const statement = db.prepare(`UPDATE threads SET ${column} = ? WHERE id = ?`);
      const result = statement.run(change.to, change.threadId) as { changes?: number };
      updated += result.changes ?? 0;
    }
    return updated;
  } finally {
    db.close();
  }
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function quoteProjectKey(projectPath: string): string {
  return `'${projectPath.replace(/'/g, "\\'")}'`;
}

function providerBlock(change: PlannedConfigChange): string {
  if (typeof change.to !== "object") {
    throw new Error("provider_alias config change must have object target.");
  }

  const lines = [`[model_providers.${change.key}]`];
  for (const [key, value] of Object.entries(change.to)) {
    lines.push(`${key} = ${tomlString(value)}`);
  }
  return lines.join("\n");
}

function projectBlock(change: PlannedConfigChange): string {
  if (typeof change.to !== "string") {
    throw new Error("project config change must have string target.");
  }
  return `[projects.${quoteProjectKey(change.to)}]\ntrusted = true`;
}

function replaceOrAppendProvider(text: string, change: PlannedConfigChange): string {
  const block = providerBlock(change);
  const escaped = change.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(^\\s*\\[model_providers\\.${escaped}\\]\\s*$[\\s\\S]*?)(?=^\\s*\\[|\\s*$)`, "m");
  if (pattern.test(text)) {
    return text.replace(pattern, `${block}\n\n`);
  }
  return `${text.replace(/\s*$/u, "")}\n\n${block}\n`;
}

function appendProjectIfMissing(text: string, change: PlannedConfigChange): string {
  if (typeof change.to !== "string") {
    return text;
  }
  if (text.includes(`[projects.${quoteProjectKey(change.to)}]`)) {
    return text;
  }
  return `${text.replace(/\s*$/u, "")}\n\n${projectBlock(change)}\n`;
}

async function applyConfigChanges(codexHome: string, changes: PlannedConfigChange[]): Promise<number> {
  if (changes.length === 0) {
    return 0;
  }

  const configPath = path.join(codexHome, "config.toml");
  let text = await fs.readFile(configPath, "utf8").catch(() => "");
  let applied = 0;

  for (const change of changes) {
    const before = text;
    if (change.kind === "provider_alias") {
      text = replaceOrAppendProvider(text, change);
    } else if (change.kind === "project") {
      text = appendProjectIfMissing(text, change);
    }
    if (text !== before) {
      applied += 1;
    }
  }

  await fs.writeFile(configPath, text, "utf8");
  return applied;
}

export async function readMigrationPlan(planPath: string): Promise<MigrationPlan> {
  const text = await fs.readFile(planPath, "utf8");
  const parsed = JSON.parse(text) as MigrationPlan;
  if (!parsed.codexHome || !parsed.operation || !parsed.changes) {
    throw new Error("Invalid migration plan JSON.");
  }
  return parsed;
}

function pathMigrationReopenFolders(plan: MigrationPlan): string[] {
  if (plan.operation !== "path_migration") {
    return [];
  }

  const plannedProjectFolders = plan.changes.config
    .filter((change) => change.kind === "project" && typeof change.to === "string")
    .map((change) => change.to as string);

  const fallbackFolders = [
    ...plan.changes.jsonlMetadata
      .filter((change) => change.field === "cwd")
      .map((change) => change.to),
    ...plan.changes.sqliteThreads
      .filter((change) => change.field === "cwd")
      .map((change) => change.to)
  ];

  const folders = plannedProjectFolders.length > 0 ? plannedProjectFolders : fallbackFolders;
  return [...new Set(folders)].sort((a, b) => a.localeCompare(b));
}

export function previewMigrationPlan(plan: MigrationPlan): ApplyPreview {
  const codexHome = path.resolve(plan.codexHome);
  return {
    operation: plan.operation,
    affectedThreadCount: plan.affectedThreadIds.length,
    jsonlFiles: [...new Set(plan.changes.jsonlMetadata.map((change) => change.filePath).filter((item): item is string => Boolean(item)))].sort(),
    touchesSqlite: plan.changes.sqliteThreads.length > 0,
    touchesConfig: plan.changes.config.length > 0,
    sqlitePath: path.join(codexHome, "state_5.sqlite"),
    configPath: path.join(codexHome, "config.toml"),
    configChangeCount: plan.changes.config.length,
    sqliteThreadChangeCount: plan.changes.sqliteThreads.length,
    jsonlMetadataChangeCount: plan.changes.jsonlMetadata.length,
    reopenProjectFolders: pathMigrationReopenFolders(plan)
  };
}

export async function applyMigrationPlanObject(plan: MigrationPlan, options: { confirmed: boolean }): Promise<ApplyResult> {
  if (!options.confirmed) {
    throw new Error("Refusing to apply without --apply.");
  }

  const codexHome = path.resolve(plan.codexHome);
  const backup = await createSafetyBackup(codexHome);

  let jsonlUpdated = 0;
  for (const change of plan.changes.jsonlMetadata) {
    if (await updateJsonlMetadata(change)) {
      jsonlUpdated += 1;
    }
  }

  const sqliteUpdated = applySqliteChanges(codexHome, plan.changes.sqliteThreads);
  const configUpdated = await applyConfigChanges(codexHome, plan.changes.config);
  const doctor = await doctorCodexHome(codexHome);

  return {
    backup,
    jsonlUpdated,
    sqliteUpdated,
    configUpdated,
    reopenProjectFolders: pathMigrationReopenFolders(plan),
    doctorIssueSummary: doctor.summary
  };
}

export async function applyMigrationPlan(planPath: string, options: { confirmed: boolean }): Promise<ApplyResult> {
  const plan = await readMigrationPlan(planPath);
  return applyMigrationPlanObject(plan, options);
}

async function restoreIfExists(from: string, to: string, restored: string[]): Promise<void> {
  if (!(await exists(from))) {
    return;
  }
  await fs.rm(to, { recursive: true, force: true });
  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.cp(from, to, { recursive: true, force: true });
  restored.push(to);
}

export async function rollbackBackup(backupId: string, codexHome: string): Promise<RollbackResult> {
  const resolvedHome = path.resolve(codexHome);
  const backupPath = path.join(resolvedHome, BACKUP_DIR_NAME, backupId);
  ensureWithin(resolvedHome, backupPath);
  if (!(await exists(backupPath))) {
    throw new Error(`Backup not found: ${backupPath}`);
  }

  const restored: string[] = [];
  await restoreIfExists(path.join(backupPath, "sessions"), path.join(resolvedHome, "sessions"), restored);
  await restoreIfExists(path.join(backupPath, "archived_sessions"), path.join(resolvedHome, "archived_sessions"), restored);
  await restoreIfExists(path.join(backupPath, "session_index.jsonl"), path.join(resolvedHome, "session_index.jsonl"), restored);
  await restoreIfExists(path.join(backupPath, "config.toml"), path.join(resolvedHome, "config.toml"), restored);

  const entries = await fs.readdir(backupPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && entry.name.startsWith("state_5.sqlite")) {
      await restoreIfExists(path.join(backupPath, entry.name), path.join(resolvedHome, entry.name), restored);
    }
  }

  return {
    backupId,
    codexHome: resolvedHome,
    backupPath,
    restored
  };
}

export async function listSafetyBackups(codexHome: string): Promise<SafetyBackupSummary[]> {
  const resolvedHome = path.resolve(codexHome);
  const root = path.join(resolvedHome, BACKUP_DIR_NAME);
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const backups: SafetyBackupSummary[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const backupPath = path.join(root, entry.name);
    const metaPath = path.join(backupPath, "backup-meta.json");
    let createdAt: string | undefined;
    let files: string[] = [];
    try {
      const meta = JSON.parse(await fs.readFile(metaPath, "utf8")) as { createdAt?: string; copied?: string[] };
      createdAt = meta.createdAt;
      files = meta.copied ?? [];
    } catch {
      files = (await fs.readdir(backupPath).catch(() => [])).map((name) => path.join(backupPath, name));
    }
    backups.push({
      backupId: entry.name,
      codexHome: resolvedHome,
      backupPath,
      createdAt,
      files
    });
  }

  return backups.sort((a, b) => b.backupId.localeCompare(a.backupId));
}

export async function previewRollbackBackup(backupId: string, codexHome: string): Promise<RollbackPreview> {
  const resolvedHome = path.resolve(codexHome);
  const backupPath = path.join(resolvedHome, BACKUP_DIR_NAME, backupId);
  ensureWithin(resolvedHome, backupPath);
  if (!(await exists(backupPath))) {
    throw new Error(`Backup not found: ${backupPath}`);
  }

  const restoreTargets: string[] = [];
  const candidates = ["sessions", "archived_sessions", "session_index.jsonl", "config.toml"];
  for (const candidate of candidates) {
    if (await exists(path.join(backupPath, candidate))) {
      restoreTargets.push(path.join(resolvedHome, candidate));
    }
  }
  const entries = await fs.readdir(backupPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && entry.name.startsWith("state_5.sqlite")) {
      restoreTargets.push(path.join(resolvedHome, entry.name));
    }
  }

  return {
    backupId,
    codexHome: resolvedHome,
    backupPath,
    restoreTargets
  };
}
