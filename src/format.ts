import type { ThreadRecord } from "./types.js";
import type { HealthIssue } from "./types.js";

function text(value: unknown): string {
  if (value === undefined || value === null || value === "") {
    return "-";
  }

  return String(value);
}

function trimCell(value: unknown, maxLength = 48): string {
  const input = text(value).replace(/\r?\n/g, " ");
  if (input.length <= maxLength) {
    return input;
  }

  return `${input.slice(0, maxLength - 1)}…`;
}

export function formatThreadsTable(threads: ThreadRecord[]): string {
  const headers = ["id", "title", "cwd", "provider", "model", "archived", "filePath", "size"];
  const rows = threads.map((thread) => [
    thread.id,
    trimCell(thread.title, 32),
    trimCell(thread.cwd, 44),
    thread.modelProvider,
    thread.model,
    thread.archived === undefined ? "-" : String(thread.archived),
    trimCell(thread.filePath, 44),
    thread.sizeBytes
  ]);

  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => text(row[index]).length))
  );

  const renderRow = (row: unknown[]): string =>
    row.map((cell, index) => text(cell).padEnd(widths[index] ?? 0)).join("  ");

  return [renderRow(headers), renderRow(widths.map((width) => "-".repeat(width))), ...rows.map(renderRow)].join("\n");
}

export function formatIssuesTable(issues: HealthIssue[]): string {
  const headers = ["severity", "code", "threadId", "filePath", "message"];
  const rows = issues.map((issue) => [
    issue.severity,
    issue.code,
    issue.threadId,
    trimCell(issue.filePath, 44),
    trimCell(issue.message, 72)
  ]);

  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => text(row[index]).length))
  );

  const renderRow = (row: unknown[]): string =>
    row.map((cell, index) => text(cell).padEnd(widths[index] ?? 0)).join("  ");

  return [renderRow(headers), renderRow(widths.map((width) => "-".repeat(width))), ...rows.map(renderRow)].join("\n");
}
