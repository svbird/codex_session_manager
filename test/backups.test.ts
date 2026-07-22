import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createRestorePlan, scanBackups } from "../src/backups.js";

const sourceFixtureHome = path.resolve("fixtures", "codex-home-basic");
const backupRoot = path.resolve("tmp-test-fixtures", "backups");
const backupA = path.join(backupRoot, ".codex-backup-provider-LegacyRelay-20260706");
const targetHome = path.join(backupRoot, "target-codex");

function createSqlite(codexHome: string): void {
  const sqlitePath = path.join(codexHome, "state_5.sqlite");
  if (fs.existsSync(sqlitePath)) {
    fs.rmSync(sqlitePath);
  }

  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT,
        cwd TEXT,
        model_provider TEXT,
        model TEXT,
        title TEXT,
        archived INTEGER,
        created_at TEXT,
        updated_at TEXT
      )
    `);
    db.prepare(`
      INSERT INTO threads (
        id, rollout_path, cwd, model_provider, model, title, archived, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "019ef61d-b947-70b0-84f9-2bb2853ba816",
      path.join(codexHome, "sessions", "2026", "07", "06", "rollout-019ef61d-b947-70b0-84f9-2bb2853ba816.jsonl"),
      "X:\\example\\project-a",
      "legacy_provider",
      "gpt-5.5",
      "Project migration discussion",
      0,
      "2026-07-06T01:00:00.000Z",
      "2026-07-06T02:30:00.000Z"
    );
  } finally {
    db.close();
  }
}

function resetBackups(): void {
  fs.rmSync(backupRoot, { recursive: true, force: true });
  fs.mkdirSync(backupRoot, { recursive: true });
  fs.cpSync(sourceFixtureHome, backupA, { recursive: true });
  createSqlite(backupA);
  fs.mkdirSync(path.join(backupA, "sessions", "broken"), { recursive: true });
  fs.writeFileSync(path.join(backupA, "sessions", "broken", "bad.jsonl"), "not-json\n", "utf8");

  fs.cpSync(sourceFixtureHome, targetHome, { recursive: true });
  createSqlite(targetHome);
}

test.beforeEach(() => {
  resetBackups();
});

test.after(() => {
  fs.rmSync(backupRoot, { recursive: true, force: true });
});

test("scanBackups reports codex-like backup summaries", async () => {
  const report = await scanBackups(backupRoot);

  assert.equal(report.backups.length, 2);
  const backup = report.backups.find((item) => item.path === backupA);
  assert.ok(backup);
  assert.equal(backup.threadCount, 2);
  assert.equal(backup.jsonlFileCount, 3);
  assert.equal(backup.sessionIndexRecordCount, 2);
  assert.equal(backup.sqliteThreadCount, 1);
  assert.equal(backup.providerCounts.legacy_provider, 2);
  assert.equal(backup.brokenJsonlCount, 1);
});

test("createRestorePlan produces a dry-run plan with duplicate and missing conflicts", async () => {
  const plan = await createRestorePlan({
    fromBackup: backupA,
    codexHome: targetHome,
    threadIds: ["019ef61d-b947-70b0-84f9-2bb2853ba816", "missing-thread"]
  });

  assert.equal(plan.operation, "restore_threads");
  assert.deepEqual(plan.affectedThreadIds, ["019ef61d-b947-70b0-84f9-2bb2853ba816"]);
  assert.equal(plan.copyFiles.length, 1);
  assert.equal(plan.addSessionIndexRecords.length, 1);
  assert.ok(plan.copyFiles[0]?.to?.startsWith(targetHome));
  assert.ok(plan.conflicts.some((conflict) => conflict.kind === "duplicate_thread_id"));
  assert.ok(plan.conflicts.some((conflict) => conflict.threadId === "missing-thread"));
});
