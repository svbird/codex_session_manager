import fs from "node:fs/promises";
import path from "node:path";
import { scanCodexHomeDetailed } from "./scan.js";
import type {
  MigrationPlan,
  PlannedConfigChange,
  PlannedJsonlMetadataChange,
  PlannedSqliteThreadChange,
  ProjectRecord,
  ThreadRecord
} from "./types.js";

const TOOL_VERSION = "0.1.0";

interface PathPlanOptions {
  codexHome: string;
  from: string;
  to: string;
}

interface ProviderRewritePlanOptions {
  codexHome: string;
  from: string;
  to: string;
}

interface ProviderAliasPlanOptions {
  codexHome: string;
  compatAlias: string;
  targetBaseUrl: string;
  envKey?: string;
}

function normalizePrefix(value: string): string {
  return path.resolve(value).replace(/[\\/]+$/g, "");
}

function startsWithPathPrefix(value: string, prefix: string): boolean {
  const normalizedValue = path.resolve(value).toLowerCase();
  const normalizedPrefix = normalizePrefix(prefix).toLowerCase();
  return normalizedValue === normalizedPrefix || normalizedValue.startsWith(`${normalizedPrefix}\\`) || normalizedValue.startsWith(`${normalizedPrefix}/`);
}

function replacePathPrefix(value: string, from: string, to: string): string {
  const normalizedFrom = normalizePrefix(from);
  const normalizedTo = normalizePrefix(to);
  const absolute = path.resolve(value);
  const suffix = absolute.slice(normalizedFrom.length).replace(/^[\\/]+/, "");
  return suffix.length > 0 ? path.join(normalizedTo, suffix) : normalizedTo;
}

function stableUnique(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function createBasePlan(
  codexHome: string,
  operation: MigrationPlan["operation"],
  affectedThreadIds: string[],
  jsonlMetadata: PlannedJsonlMetadataChange[],
  sqliteThreads: PlannedSqliteThreadChange[],
  config: PlannedConfigChange[],
  recommendations: string[],
  preconditions: string[]
): MigrationPlan {
  return {
    toolVersion: TOOL_VERSION,
    generatedAt: new Date().toISOString(),
    codexHome: path.resolve(codexHome),
    operation,
    affectedThreadIds: stableUnique(affectedThreadIds),
    changes: {
      jsonlMetadata,
      sqliteThreads,
      config
    },
    summary: {
      affectedThreadCount: stableUnique(affectedThreadIds).length,
      jsonlMetadataChangeCount: jsonlMetadata.length,
      sqliteThreadChangeCount: sqliteThreads.length,
      configChangeCount: config.length
    },
    recommendations,
    preconditions,
    rollbackBackupId: undefined
  };
}

function jsonlCwdChange(thread: ThreadRecord, to: string): PlannedJsonlMetadataChange {
  return {
    threadId: thread.id,
    filePath: thread.filePath,
    field: "cwd",
    from: thread.cwd,
    to
  };
}

function sqliteCwdChange(thread: ThreadRecord, to: string): PlannedSqliteThreadChange {
  return {
    threadId: thread.id,
    field: "cwd",
    from: thread.cwd,
    to
  };
}

function providerJsonlChange(thread: ThreadRecord, to: string): PlannedJsonlMetadataChange {
  return {
    threadId: thread.id,
    filePath: thread.filePath,
    field: "model_provider",
    from: thread.modelProvider,
    to
  };
}

function providerSqliteChange(thread: ThreadRecord, to: string): PlannedSqliteThreadChange {
  return {
    threadId: thread.id,
    field: "model_provider",
    from: thread.modelProvider,
    to
  };
}

function affectedProjects(projects: ProjectRecord[], from: string, to: string): PlannedConfigChange[] {
  return projects
    .filter((project) => startsWithPathPrefix(project.path, from))
    .map((project) => ({
      kind: "project" as const,
      key: project.path,
      from: project.path,
      to: replacePathPrefix(project.path, from, to)
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

export async function createPathMigrationPlan(options: PathPlanOptions): Promise<MigrationPlan> {
  const details = await scanCodexHomeDetailed(options.codexHome);
  const jsonlMetadata = details.jsonlThreads
    .filter((thread) => thread.cwd && startsWithPathPrefix(thread.cwd, options.from))
    .map((thread) => jsonlCwdChange(thread, replacePathPrefix(thread.cwd ?? "", options.from, options.to)))
    .sort((a, b) => a.threadId.localeCompare(b.threadId));

  const sqliteThreads = details.sqliteThreads
    .filter((thread) => thread.cwd && startsWithPathPrefix(thread.cwd, options.from))
    .map((thread) => sqliteCwdChange(thread, replacePathPrefix(thread.cwd ?? "", options.from, options.to)))
    .sort((a, b) => a.threadId.localeCompare(b.threadId));

  const affectedThreadIds = [...jsonlMetadata.map((change) => change.threadId), ...sqliteThreads.map((change) => change.threadId)];
  const config = affectedProjects(details.snapshot.projects, options.from, options.to);

  return createBasePlan(
    options.codexHome,
    "path_migration",
    affectedThreadIds,
    jsonlMetadata,
    sqliteThreads,
    config,
    ["Review the generated config project changes before applying; project keys are display/index hints, not conversation data."],
    [
      "This is a dry-run path migration plan. No files have been modified.",
      "Create a full backup before applying this plan.",
      "Verify the destination project directories exist or are intentionally pending restore."
    ]
  );
}

export async function createProviderRewritePlan(options: ProviderRewritePlanOptions): Promise<MigrationPlan> {
  const details = await scanCodexHomeDetailed(options.codexHome);
  const jsonlMetadata = details.jsonlThreads
    .filter((thread) => thread.modelProvider === options.from)
    .map((thread) => providerJsonlChange(thread, options.to))
    .sort((a, b) => a.threadId.localeCompare(b.threadId));

  const sqliteThreads = details.sqliteThreads
    .filter((thread) => thread.modelProvider === options.from)
    .map((thread) => providerSqliteChange(thread, options.to))
    .sort((a, b) => a.threadId.localeCompare(b.threadId));

  return createBasePlan(
    options.codexHome,
    "provider_rewrite",
    [...jsonlMetadata.map((change) => change.threadId), ...sqliteThreads.map((change) => change.threadId)],
    jsonlMetadata,
    sqliteThreads,
    [],
    [
      "Prefer provider_alias when possible. Rewriting historical model_provider values changes session metadata and should be treated as an advanced operation."
    ],
    [
      "This is a dry-run provider rewrite plan. No files have been modified.",
      "Create a full backup before applying this plan.",
      "Ensure the target provider exists in config.toml before applying."
    ]
  );
}

async function configContainsProvider(codexHome: string, provider: string): Promise<boolean> {
  try {
    const text = await fs.readFile(path.join(codexHome, "config.toml"), "utf8");
    return new RegExp(`^\\s*\\[model_providers\\.${provider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\s*$`, "m").test(text);
  } catch {
    return false;
  }
}

export async function createProviderAliasPlan(options: ProviderAliasPlanOptions): Promise<MigrationPlan> {
  const details = await scanCodexHomeDetailed(options.codexHome);
  const affectedThreadIds = details.snapshot.threads
    .filter((thread) => thread.modelProvider === options.compatAlias)
    .map((thread) => thread.id);

  const providerConfig: Record<string, string> = {
    base_url: options.targetBaseUrl,
    wire_api: "responses"
  };
  if (options.envKey) {
    providerConfig.env_key = options.envKey;
  }

  const alreadyExists = await configContainsProvider(options.codexHome, options.compatAlias);
  const config: PlannedConfigChange[] = [
    {
      kind: "provider_alias",
      key: options.compatAlias,
      from: alreadyExists ? "existing provider block" : undefined,
      to: providerConfig
    }
  ];

  return createBasePlan(
    options.codexHome,
    "provider_alias",
    affectedThreadIds,
    [],
    [],
    config,
    [
      "Recommended approach: keep the historical provider name as a compatibility alias and point it to the new relay/base URL.",
      "This avoids rewriting old session metadata while keeping historical threads displayable after config changes."
    ],
    [
      "This is a dry-run provider alias plan. No files have been modified.",
      "Create a full backup before applying this plan.",
      "Confirm the target base URL and environment key match the new Codex provider configuration."
    ]
  );
}

export async function writeMigrationPlan(plan: MigrationPlan, outPath: string): Promise<string> {
  const resolved = path.resolve(outPath);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  return resolved;
}
