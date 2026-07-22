import fs from "node:fs/promises";
import path from "node:path";
import { scanCodexHome } from "./scan.js";
import type {
  CodexHomeSnapshot,
  ExportFormat,
  ExportResult,
  ExportTarget,
  ProjectRecord,
  ProviderRecord,
  ThreadRecord
} from "./types.js";

type Cell = string | number | boolean | undefined;

interface ExportOptions {
  codexHome: string;
  target: ExportTarget;
  format: ExportFormat;
  out?: string;
  drive?: string;
}

interface TableData {
  headers: string[];
  rows: Cell[][];
}

function requireValidTarget(target: string | undefined): ExportTarget {
  const value = target ?? "threads";
  if (value === "threads" || value === "projects" || value === "providers" || value === "recovery-projects") {
    return value;
  }

  throw new Error(`Unsupported export target: ${value}`);
}

function requireValidFormat(format: string | undefined): ExportFormat {
  const value = format ?? "md";
  if (value === "md" || value === "csv" || value === "json") {
    return value;
  }

  throw new Error(`Unsupported export format: ${value}`);
}

export function parseExportTarget(target: string | undefined): ExportTarget {
  return requireValidTarget(target);
}

export function parseExportFormat(format: string | undefined): ExportFormat {
  return requireValidFormat(format);
}

function defaultOutPath(target: ExportTarget, format: ExportFormat): string {
  const extension = format === "json" ? "json" : format;
  return path.resolve("reports", `${target}.${extension}`);
}

function escapeMarkdown(value: Cell): string {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function escapeCsv(value: Cell): string {
  const text = String(value ?? "");
  if (!/[",\r\n]/.test(text)) {
    return text;
  }

  return `"${text.replace(/"/g, '""')}"`;
}

function renderMarkdown(table: TableData): string {
  const header = `| ${table.headers.map(escapeMarkdown).join(" | ")} |`;
  const separator = `| ${table.headers.map(() => "---").join(" | ")} |`;
  const rows = table.rows.map((row) => `| ${row.map(escapeMarkdown).join(" | ")} |`);
  return `${[header, separator, ...rows].join("\n")}\n`;
}

function renderCsv(table: TableData): string {
  const rows = [table.headers, ...table.rows];
  return `${rows.map((row) => row.map(escapeCsv).join(",")).join("\n")}\n`;
}

function renderJson(rows: Record<string, Cell>[]): string {
  return `${JSON.stringify(rows, null, 2)}\n`;
}

function titles(project: ProjectRecord): string {
  return (project.titles ?? []).slice(0, 5).join("; ");
}

function threadRows(threads: ThreadRecord[]): Record<string, Cell>[] {
  return threads.map((thread) => ({
    id: thread.id,
    title: thread.title,
    cwd: thread.cwd,
    provider: thread.modelProvider,
    model: thread.model,
    archived: thread.archived,
    filePath: thread.filePath,
    sizeBytes: thread.sizeBytes,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    preview: thread.preview,
    sources: thread.sources.join(";")
  }));
}

function projectRows(projects: ProjectRecord[]): Record<string, Cell>[] {
  return projects.map((project) => ({
    path: project.path,
    threadCount: project.threadCount ?? 0,
    archivedThreadCount: project.archivedThreadCount ?? 0,
    exists: project.exists,
    representativeTitles: titles(project),
    latestUpdatedAt: project.latestUpdatedAt,
    trusted: project.trusted,
    source: project.source
  }));
}

function providerRows(providers: ProviderRecord[], snapshot: CodexHomeSnapshot): Record<string, Cell>[] {
  const usage = new Map<string, number>();
  for (const thread of snapshot.threads) {
    if (thread.modelProvider) {
      usage.set(thread.modelProvider, (usage.get(thread.modelProvider) ?? 0) + 1);
    }
  }

  return providers.map((provider) => ({
    name: provider.name,
    baseUrl: provider.baseUrl,
    envKey: provider.envKey,
    wireApi: provider.wireApi,
    isDefault: provider.isDefault,
    threadCount: usage.get(provider.name) ?? 0,
    source: provider.source
  }));
}

function normalizeDrive(drive: string | undefined): string | undefined {
  if (!drive) {
    return undefined;
  }

  const trimmed = drive.trim().replace(/[:\\/]+$/g, "");
  return trimmed.length > 0 ? `${trimmed.toUpperCase()}:` : undefined;
}

function filterRecoveryProjects(projects: ProjectRecord[], drive: string | undefined): ProjectRecord[] {
  const normalizedDrive = normalizeDrive(drive);
  if (!normalizedDrive) {
    return projects;
  }

  const prefixA = `${normalizedDrive}\\`.toLowerCase();
  const prefixB = `${normalizedDrive}/`.toLowerCase();
  return projects.filter((project) => {
    const lower = project.path.toLowerCase();
    return lower.startsWith(prefixA) || lower.startsWith(prefixB);
  });
}

function rowsForTarget(snapshot: CodexHomeSnapshot, target: ExportTarget, drive: string | undefined): Record<string, Cell>[] {
  switch (target) {
    case "threads":
      return threadRows(snapshot.threads);
    case "projects":
      return projectRows(snapshot.projects);
    case "providers":
      return providerRows(snapshot.providers, snapshot);
    case "recovery-projects":
      return projectRows(filterRecoveryProjects(snapshot.projects, drive));
  }
}

function tableFromRows(rows: Record<string, Cell>[]): TableData {
  const headers = rows.length > 0 ? Object.keys(rows[0] ?? {}) : [];
  return {
    headers,
    rows: rows.map((row) => headers.map((header) => row[header]))
  };
}

export async function exportCodexData(options: ExportOptions): Promise<ExportResult> {
  const snapshot = await scanCodexHome(options.codexHome);
  const rows = rowsForTarget(snapshot, options.target, options.drive);
  const table = tableFromRows(rows);
  const outPath = path.resolve(options.out ?? defaultOutPath(options.target, options.format));

  let content: string;
  switch (options.format) {
    case "md":
      content = renderMarkdown(table);
      break;
    case "csv":
      content = renderCsv(table);
      break;
    case "json":
      content = renderJson(rows);
      break;
  }

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, content, "utf8");

  return {
    target: options.target,
    format: options.format,
    outPath,
    rowCount: rows.length
  };
}
