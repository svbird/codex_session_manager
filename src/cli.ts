#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { applyMigrationPlan, createSafetyBackup, rollbackBackup } from "./apply.js";
import { formatBackupScanReport, formatRestorePlan } from "./backupFormat.js";
import { createRestorePlan, scanBackups } from "./backups.js";
import { doctorCodexHome } from "./doctor.js";
import { exportCodexData, parseExportFormat, parseExportTarget } from "./export.js";
import { formatIssuesTable, formatThreadsTable } from "./format.js";
import { resolveCodexHome } from "./paths.js";
import { formatMigrationPlan } from "./planFormat.js";
import {
  createPathMigrationPlan,
  createProviderAliasPlan,
  createProviderRewritePlan,
  writeMigrationPlan
} from "./plans.js";
import { scanCodexHome } from "./scan.js";
import { startUiServer } from "./ui.js";

function requireOption(value: string | undefined, message: string): string {
  if (!value) {
    throw new Error(message);
  }
  return value;
}

export function buildCli(): Command {
  const program = new Command();

  program
    .name("codex-session-manager")
    .description("Inspect, diagnose, export, back up, restore, and plan migrations for local Codex sessions.")
    .version("0.1.0")
    .option("--codex-home <path>", "Codex home directory. Defaults to CODEX_HOME or %USERPROFILE%\\.codex.");

  const getCodexHome = (local?: { codexHome?: string }): string =>
    resolveCodexHome(local?.codexHome ?? program.opts<{ codexHome?: string }>().codexHome);

  program
    .command("scan")
    .description("Scan local Codex sessions.")
    .option("--codex-home <path>", "Codex home directory.")
    .option("--json", "Output JSON.")
    .action(async (options: { codexHome?: string; json?: boolean }) => {
      const codexHome = getCodexHome(options);
      const snapshot = await scanCodexHome(codexHome);
      if (options.json) {
        process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
        return;
      }

      process.stdout.write(`Codex home: ${snapshot.codexHome}\n`);
      process.stdout.write(`Threads: ${snapshot.threads.length}\n`);
      process.stdout.write(`Providers: ${snapshot.providers.length}\n`);
      process.stdout.write(`Projects: ${snapshot.projects.length}\n`);
      if (snapshot.warnings?.length) {
        process.stdout.write(`Warnings: ${snapshot.warnings.length}\n`);
      }
      process.stdout.write("\n");
      process.stdout.write(`${formatThreadsTable(snapshot.threads)}\n`);
    });

  program
    .command("doctor")
    .description("Diagnose Codex session/index/provider/project health.")
    .option("--codex-home <path>", "Codex home directory.")
    .option("--json", "Output JSON.")
    .action(async (options: { codexHome?: string; json?: boolean }) => {
      const codexHome = getCodexHome(options);
      const report = await doctorCodexHome(codexHome);
      if (options.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return;
      }

      process.stdout.write(`Codex home: ${report.codexHome}\n`);
      process.stdout.write(
        `Issues: ${report.issues.length} (danger ${report.summary.danger}, error ${report.summary.error}, warning ${report.summary.warning}, info ${report.summary.info})\n\n`
      );
      if (report.issues.length === 0) {
        process.stdout.write("No issues found.\n");
        return;
      }
      process.stdout.write(`${formatIssuesTable(report.issues)}\n`);
    });

  program
    .command("export")
    .description("Export threads, projects, providers, or recovery reports.")
    .argument("[target]", "threads|projects|providers|recovery-projects")
    .option("--codex-home <path>", "Codex home directory.")
    .option("--format <format>", "md|csv|json", "md")
    .option("--out <path>", "Output path.")
    .option("--drive <drive>", "Drive letter for recovery-projects.")
    .action(async (target: string | undefined, options: { codexHome?: string; format?: string; out?: string; drive?: string }) => {
      const codexHome = getCodexHome(options);
      const result = await exportCodexData({
        codexHome,
        target: parseExportTarget(target),
        format: parseExportFormat(options.format),
        out: options.out,
        drive: options.drive
      });
      process.stdout.write(
        `Exported ${result.rowCount} ${result.target} rows as ${result.format}: ${result.outPath}\n`
      );
    });

  program
    .command("scan-backups")
    .description("Scan Codex backup directories.")
    .option("--codex-home <path>", "Codex home directory.")
    .requiredOption("--backup-root <path>", "Backup root directory.")
    .option("--json", "Output JSON.")
    .action(async (options: { backupRoot: string; json?: boolean }) => {
      const report = await scanBackups(options.backupRoot);
      if (options.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${formatBackupScanReport(report)}\n`);
    });

  const restore = program
    .command("restore")
    .description("Restore planning commands. Run 1 placeholder.");

  restore
    .command("plan")
    .description("Create a restore plan from a backup.")
    .option("--codex-home <path>", "Codex home directory.")
    .requiredOption("--from-backup <path>", "Backup path.")
    .option("--threads <ids...>", "Thread IDs to restore.")
    .option("--out <path>", "Migration plan output path.")
    .option("--json", "Print JSON when --out is not provided.")
    .action(async (options: { codexHome?: string; fromBackup: string; threads?: string[]; out?: string; json?: boolean }) => {
      const codexHome = getCodexHome(options);
      const plan = await createRestorePlan({
        fromBackup: options.fromBackup,
        threadIds: options.threads ?? [],
        codexHome
      });

      if (options.out) {
        const outPath = path.resolve(options.out);
        await fs.mkdir(path.dirname(outPath), { recursive: true });
        await fs.writeFile(outPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
        process.stdout.write(`Wrote restore plan for ${plan.affectedThreadIds.length} threads: ${outPath}\n`);
        return;
      }

      if (options.json) {
        process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
        return;
      }

      process.stdout.write(`${formatRestorePlan(plan)}\n`);
    });

  program
    .command("plan-path")
    .description("Create a path migration dry-run plan.")
    .option("--codex-home <path>", "Codex home directory.")
    .requiredOption("--from <oldPrefix>", "Old path prefix.")
    .requiredOption("--to <newPrefix>", "New path prefix.")
    .option("--out <path>", "Migration plan output path.")
    .option("--json", "Print JSON when --out is not provided.")
    .action(async (options: { codexHome?: string; from: string; to: string; out?: string; json?: boolean }) => {
      const codexHome = getCodexHome(options);
      const plan = await createPathMigrationPlan({ codexHome, from: options.from, to: options.to });
      if (options.out) {
        const outPath = await writeMigrationPlan(plan, options.out);
        process.stdout.write(`Wrote path migration plan for ${plan.summary.affectedThreadCount} threads: ${outPath}\n`);
        return;
      }
      if (options.json) {
        process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${formatMigrationPlan(plan)}\n`);
    });

  program
    .command("plan-provider")
    .description("Create a provider migration dry-run plan.")
    .option("--codex-home <path>", "Codex home directory.")
    .option("--from <oldProvider>", "Old provider name.")
    .option("--to <newProvider>", "New provider name.")
    .option("--compat-alias <provider>", "Provider alias to preserve for historical sessions.")
    .option("--target-base-url <url>", "Target provider base URL for compat alias.")
    .option("--env-key <name>", "Environment variable name for compat alias API key.")
    .option("--out <path>", "Migration plan output path.")
    .option("--json", "Print JSON when --out is not provided.")
    .action(
      async (options: {
        codexHome?: string;
        from?: string;
        to?: string;
        compatAlias?: string;
        targetBaseUrl?: string;
        envKey?: string;
        out?: string;
        json?: boolean;
      }) => {
      const codexHome = getCodexHome(options);
      const plan =
        options.compatAlias || options.targetBaseUrl
          ? await createProviderAliasPlan({
              codexHome,
              compatAlias: requireOption(options.compatAlias, "--compat-alias is required for provider alias plans."),
              targetBaseUrl: requireOption(options.targetBaseUrl, "--target-base-url is required for provider alias plans."),
              envKey: options.envKey
            })
          : await createProviderRewritePlan({
              codexHome,
              from: requireOption(options.from, "--from is required for provider rewrite plans."),
              to: requireOption(options.to, "--to is required for provider rewrite plans.")
            });

      if (options.out) {
        const outPath = await writeMigrationPlan(plan, options.out);
        process.stdout.write(`Wrote provider migration plan for ${plan.summary.affectedThreadCount} threads: ${outPath}\n`);
        return;
      }
      if (options.json) {
        process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
        return;
      }
      process.stdout.write(`${formatMigrationPlan(plan)}\n`);
    }
    );

  const backup = program
    .command("backup")
    .description("Backup commands.");

  backup
    .command("create")
    .description("Create a safety backup.")
    .option("--codex-home <path>", "Codex home directory.")
    .action(async (options: { codexHome?: string }) => {
      const codexHome = getCodexHome(options);
      const result = await createSafetyBackup(codexHome);
      process.stdout.write(`Created backup ${result.backupId}: ${result.backupPath}\n`);
      process.stdout.write(`Copied ${result.copied.length} items.\n`);
    });

  program
    .command("apply")
    .description("Apply an explicit migration plan.")
    .argument("<plan>", "Migration plan JSON path.")
    .option("--codex-home <path>", "Codex home directory.")
    .option("--apply", "Required confirmation flag for future write operations.")
    .action(async (planPath: string, options: { apply?: boolean }) => {
      const result = await applyMigrationPlan(planPath, { confirmed: Boolean(options.apply) });
      process.stdout.write(`Applied migration plan with backup ${result.backup.backupId}: ${result.backup.backupPath}\n`);
      process.stdout.write(`JSONL updated: ${result.jsonlUpdated}\n`);
      process.stdout.write(`SQLite rows updated: ${result.sqliteUpdated}\n`);
      process.stdout.write(`Config changes applied: ${result.configUpdated}\n`);
      if (result.reopenProjectFolders.length > 0) {
        process.stdout.write("Project folders to reopen:\n");
        for (const folder of result.reopenProjectFolders) {
          process.stdout.write(`- ${folder}\n`);
        }
      }
      process.stdout.write(
        `Doctor after apply: danger ${result.doctorIssueSummary.danger}, error ${result.doctorIssueSummary.error}, warning ${result.doctorIssueSummary.warning}, info ${result.doctorIssueSummary.info}\n`
      );
    });

  program
    .command("rollback")
    .description("Rollback a backup.")
    .argument("<backup-id>", "Backup ID.")
    .option("--codex-home <path>", "Codex home directory.")
    .action(async (backupId: string, options: { codexHome?: string }) => {
      const codexHome = getCodexHome(options);
      const result = await rollbackBackup(backupId, codexHome);
      process.stdout.write(`Rolled back backup ${result.backupId}: ${result.backupPath}\n`);
      process.stdout.write(`Restored ${result.restored.length} items.\n`);
    });

  program
    .command("ui")
    .description("Start local read-only web UI.")
    .option("--codex-home <path>", "Codex home directory.")
    .option("--port <port>", "Local HTTP port.", "37373")
    .action(async (options: { codexHome?: string; port?: string }) => {
      const codexHome = getCodexHome(options);
      const parsedPort = Number.parseInt(options.port ?? "37373", 10);
      const handle = await startUiServer({ codexHome, port: Number.isFinite(parsedPort) ? parsedPort : 37373 });
      process.stdout.write(`Codex Session Manager UI: ${handle.url}\n`);
      process.stdout.write(`Codex home: ${handle.codexHome}\n`);
    });

  return program;
}

const currentFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : "";

if (currentFile === invokedFile) {
  await buildCli().parseAsync(process.argv);
}
