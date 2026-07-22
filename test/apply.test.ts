import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { applyMigrationPlan, createSafetyBackup, rollbackBackup } from "../src/apply.js";
import { createPathMigrationPlan, createProviderAliasPlan, writeMigrationPlan } from "../src/plans.js";

const sourceFixtureHome = path.resolve("fixtures", "codex-home-basic");
const fixtureHome = path.resolve("tmp-test-fixtures", "apply");
let sqlitePath = "";

function sha256(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function activeJsonlPath(): string {
  return path.join(
    fixtureHome,
    "sessions",
    "2026",
    "07",
    "06",
    "rollout-019ef61d-b947-70b0-84f9-2bb2853ba816.jsonl"
  );
}

function resetFixture(): void {
  fs.rmSync(fixtureHome, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(fixtureHome), { recursive: true });
  fs.cpSync(sourceFixtureHome, fixtureHome, { recursive: true });
  sqlitePath = path.join(fixtureHome, "state_5.sqlite");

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
      activeJsonlPath(),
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

function readFirstJsonlPayload(): Record<string, unknown> {
  const first = fs.readFileSync(activeJsonlPath(), "utf8").split(/\r?\n/, 1)[0] ?? "";
  const parsed = JSON.parse(first) as { payload: Record<string, unknown> };
  return parsed.payload;
}

function readSqliteCwd(): string {
  const db = new DatabaseSync(sqlitePath);
  try {
    const row = db.prepare("SELECT cwd FROM threads WHERE id = ?").get("019ef61d-b947-70b0-84f9-2bb2853ba816") as {
      cwd: string;
    };
    return row.cwd;
  } finally {
    db.close();
  }
}

test.beforeEach(() => {
  resetFixture();
});

test.after(() => {
  fs.rmSync(fixtureHome, { recursive: true, force: true });
});

test("createSafetyBackup copies writable boundary files", async () => {
  const result = await createSafetyBackup(fixtureHome);

  assert.ok(fs.existsSync(path.join(result.backupPath, "sessions")));
  assert.ok(fs.existsSync(path.join(result.backupPath, "archived_sessions")));
  assert.ok(fs.existsSync(path.join(result.backupPath, "session_index.jsonl")));
  assert.ok(fs.existsSync(path.join(result.backupPath, "state_5.sqlite")));
  assert.ok(fs.existsSync(path.join(result.backupPath, "config.toml")));
});

test("applyMigrationPlan updates JSONL, SQLite, config, and rollback restores hashes", async () => {
  const jsonlHash = sha256(activeJsonlPath());
  const sqliteHash = sha256(sqlitePath);
  const configPath = path.join(fixtureHome, "config.toml");
  const configHash = sha256(configPath);

  const plan = await createPathMigrationPlan({
    codexHome: fixtureHome,
    from: "X:\\example",
    to: "Y:\\migrated"
  });
  const planPath = await writeMigrationPlan(plan, path.join(fixtureHome, "plans", "path-plan.json"));

  await assert.rejects(() => applyMigrationPlan(planPath, { confirmed: false }), /--apply/);

  const result = await applyMigrationPlan(planPath, { confirmed: true });
  assert.equal(result.jsonlUpdated, 2);
  assert.equal(result.sqliteUpdated, 1);
  assert.equal(result.configUpdated >= 1, true);
  assert.deepEqual(result.reopenProjectFolders, [
    "Y:\\migrated\\old-project",
    "Y:\\migrated\\project-a"
  ]);
  assert.equal(readFirstJsonlPayload().cwd, "Y:\\migrated\\project-a");
  assert.equal(readSqliteCwd(), "Y:\\migrated\\project-a");
  assert.match(fs.readFileSync(configPath, "utf8"), /\[projects\.'Y:\\migrated\\project-a'\]/);

  await rollbackBackup(result.backup.backupId, fixtureHome);
  assert.equal(sha256(activeJsonlPath()), jsonlHash);
  assert.equal(sha256(sqlitePath), sqliteHash);
  assert.equal(sha256(configPath), configHash);
});

test("applyMigrationPlan can apply provider alias config without metadata changes", async () => {
  const plan = await createProviderAliasPlan({
    codexHome: fixtureHome,
    compatAlias: "legacy_provider",
    targetBaseUrl: "https://new-relay.example/v1",
    envKey: "NEW_RELAY_API_KEY"
  });
  const planPath = await writeMigrationPlan(plan, path.join(fixtureHome, "plans", "provider-alias.json"));
  const result = await applyMigrationPlan(planPath, { confirmed: true });
  const config = fs.readFileSync(path.join(fixtureHome, "config.toml"), "utf8");

  assert.equal(result.jsonlUpdated, 0);
  assert.equal(result.sqliteUpdated, 0);
  assert.deepEqual(result.reopenProjectFolders, []);
  assert.match(config, /base_url = "https:\/\/new-relay\.example\/v1"/);
  assert.match(config, /env_key = "NEW_RELAY_API_KEY"/);
});
