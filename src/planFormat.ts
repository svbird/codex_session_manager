import type { MigrationPlan } from "./types.js";

export function formatMigrationPlan(plan: MigrationPlan): string {
  return [
    `Operation: ${plan.operation}`,
    `Codex home: ${plan.codexHome}`,
    `Affected threads: ${plan.summary.affectedThreadCount}`,
    `JSONL metadata changes: ${plan.summary.jsonlMetadataChangeCount}`,
    `SQLite thread changes: ${plan.summary.sqliteThreadChangeCount}`,
    `Config changes: ${plan.summary.configChangeCount}`,
    "",
    "Recommendations:",
    ...plan.recommendations.map((item) => `- ${item}`),
    "",
    "No files were modified. This is a dry-run migration plan."
  ].join("\n");
}
