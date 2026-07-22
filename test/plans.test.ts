import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  createPathMigrationPlan,
  createProviderAliasPlan,
  createProviderRewritePlan,
  writeMigrationPlan
} from "../src/plans.js";

const sourceFixtureHome = path.resolve("fixtures", "codex-home-basic");
const fixtureHome = path.resolve("tmp-test-fixtures", "plans");
let sqlitePath = "";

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
      path.join(fixtureHome, "sessions", "2026", "07", "06", "rollout-019ef61d-b947-70b0-84f9-2bb2853ba816.jsonl"),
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

test.beforeEach(() => {
  resetFixture();
});

test.after(() => {
  fs.rmSync(fixtureHome, { recursive: true, force: true });
});

test("createPathMigrationPlan reports JSONL, SQLite, and config project changes", async () => {
  const plan = await createPathMigrationPlan({
    codexHome: fixtureHome,
    from: "X:\\example",
    to: "Y:\\migrated"
  });

  assert.equal(plan.operation, "path_migration");
  assert.equal(plan.summary.affectedThreadCount, 2);
  assert.equal(plan.summary.jsonlMetadataChangeCount, 2);
  assert.equal(plan.summary.sqliteThreadChangeCount, 1);
  assert.ok(plan.changes.config.some((change) => change.kind === "project"));
  assert.ok(plan.changes.jsonlMetadata.every((change) => String(change.to).startsWith("Y:\\migrated")));
});

test("createProviderAliasPlan recommends config alias without metadata rewrites", async () => {
  const plan = await createProviderAliasPlan({
    codexHome: fixtureHome,
    compatAlias: "legacy_provider",
    targetBaseUrl: "https://new-relay.example/v1",
    envKey: "NEW_RELAY_API_KEY"
  });

  assert.equal(plan.operation, "provider_alias");
  assert.equal(plan.summary.affectedThreadCount, 2);
  assert.equal(plan.summary.jsonlMetadataChangeCount, 0);
  assert.equal(plan.summary.sqliteThreadChangeCount, 0);
  assert.equal(plan.changes.config[0]?.key, "legacy_provider");
  assert.deepEqual(plan.changes.config[0]?.to, {
    base_url: "https://new-relay.example/v1",
    wire_api: "responses",
    env_key: "NEW_RELAY_API_KEY"
  });
});

test("createProviderRewritePlan reports metadata rewrites", async () => {
  const plan = await createProviderRewritePlan({
    codexHome: fixtureHome,
    from: "legacy_provider",
    to: "new_codex"
  });

  assert.equal(plan.operation, "provider_rewrite");
  assert.equal(plan.summary.affectedThreadCount, 2);
  assert.equal(plan.summary.jsonlMetadataChangeCount, 2);
  assert.equal(plan.summary.sqliteThreadChangeCount, 1);
  assert.equal(plan.changes.jsonlMetadata[0]?.to, "new_codex");
});

test("writeMigrationPlan writes stable JSON plan", async () => {
  const plan = await createProviderAliasPlan({
    codexHome: fixtureHome,
    compatAlias: "legacy_provider",
    targetBaseUrl: "https://new-relay.example/v1"
  });
  const outPath = await writeMigrationPlan(plan, path.join(fixtureHome, "plans", "provider-alias.json"));
  const parsed = JSON.parse(fs.readFileSync(outPath, "utf8")) as { operation: string; changes: { config: unknown[] } };

  assert.equal(parsed.operation, "provider_alias");
  assert.equal(parsed.changes.config.length, 1);
});
