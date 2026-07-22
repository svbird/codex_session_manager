import type { BackupScanReport, BackupSummary, RestorePlan } from "./types.js";

function text(value: unknown): string {
  if (value === undefined || value === null || value === "") {
    return "-";
  }
  return String(value);
}

function topCounts(counts: Record<string, number>, limit = 3): string {
  return Object.entries(counts)
    .sort(([, a], [, b]) => b - a)
    .slice(0, limit)
    .map(([key, count]) => `${key} (${count})`)
    .join("; ");
}

function renderTable(headers: string[], rows: unknown[][]): string {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => text(row[index]).length))
  );
  const renderRow = (row: unknown[]): string =>
    row.map((cell, index) => text(cell).padEnd(widths[index] ?? 0)).join("  ");
  return [renderRow(headers), renderRow(widths.map((width) => "-".repeat(width))), ...rows.map(renderRow)].join("\n");
}

export function formatBackupScanReport(report: BackupScanReport): string {
  const rows = report.backups.map((backup: BackupSummary) => [
    backup.path,
    backup.threadCount,
    backup.jsonlFileCount,
    backup.sessionIndexRecordCount,
    backup.sqliteThreadCount,
    backup.brokenJsonlCount,
    topCounts(backup.providerCounts),
    topCounts(backup.cwdCounts)
  ]);

  return [
    `Backup root: ${report.backupRoot}`,
    `Backups: ${report.backups.length}`,
    "",
    renderTable(["path", "threads", "jsonl", "index", "sqlite", "broken", "providers", "cwd"], rows)
  ].join("\n");
}

export function formatRestorePlan(plan: RestorePlan): string {
  const rows = plan.copyFiles.map((file) => [file.threadId, file.from, file.to]);
  const conflictRows = plan.conflicts.map((conflict) => [
    conflict.threadId,
    conflict.kind,
    conflict.message
  ]);

  const parts = [
    `Operation: ${plan.operation}`,
    `From backup: ${plan.fromBackup}`,
    `Affected threads: ${plan.affectedThreadIds.length}`,
    `Files to copy: ${plan.copyFiles.length}`,
    `Conflicts: ${plan.conflicts.length}`,
    ""
  ];

  if (rows.length > 0) {
    parts.push(renderTable(["threadId", "from", "to"], rows), "");
  }

  if (conflictRows.length > 0) {
    parts.push("Conflicts:", renderTable(["threadId", "kind", "message"], conflictRows), "");
  }

  parts.push("No files were copied. This is a dry-run plan.");
  return parts.join("\n");
}
