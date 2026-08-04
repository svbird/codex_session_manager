import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { startUiServer } from "../src/ui.js";

const sourceFixtureHome = path.resolve("fixtures", "codex-home-basic");
const brokenFixtureSource = path.resolve("fixtures", "codex-home-broken-index");
const fixtureHome = path.resolve("tmp-test-fixtures", "ui");
const providerFixtureHome = path.resolve("tmp-test-fixtures", "ui-provider");
const backupRoot = path.resolve("tmp-test-fixtures", "ui-backups");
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

function readActiveCwd(): string {
  const first = fs.readFileSync(activeJsonlPath(), "utf8").split(/\r?\n/, 1)[0] ?? "";
  const parsed = JSON.parse(first) as { payload: { cwd: string } };
  return parsed.payload.cwd;
}

test.beforeEach(() => {
  resetFixture();
});

test.after(() => {
  fs.rmSync(fixtureHome, { recursive: true, force: true });
  fs.rmSync(providerFixtureHome, { recursive: true, force: true });
  fs.rmSync(backupRoot, { recursive: true, force: true });
});

test("startUiServer serves multi-page UI and read-only APIs", async () => {
  const handle = await startUiServer({ codexHome: fixtureHome, port: 0 });
  try {
    const html = await fetch(handle.url).then((response) => response.text());
    assert.match(html, /Codex Session Manager/);
    assert.match(html, /data-page="overview"/);
    assert.match(html, /data-page="threads"/);
    assert.match(html, /data-page="doctor"/);
    assert.match(html, /data-page="export"/);
    assert.doesNotMatch(html, /<h2>Provider Plan<\/h2>/);

    const scan = (await fetch(`${handle.url}api/scan`).then((response) => response.json())) as { threads: unknown[] };
    assert.equal(scan.threads.length, 2);

    const doctor = (await fetch(`${handle.url}api/doctor`).then((response) => response.json())) as { issues: unknown[] };
    assert.ok(Array.isArray(doctor.issues));

    const provider = (await fetch(`${handle.url}api/provider-reconciliation`).then((response) => response.json())) as {
      currentProvider?: string;
      groups: Array<{ provider: string; status: string }>;
    };
    assert.equal(provider.currentProvider, "legacy_provider");
    assert.ok(provider.groups.some((group) => group.provider === "legacy_provider" && group.status === "current"));

    const planEnvelope = (await fetch(`${handle.url}api/plan-provider-rewrite`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from: "legacy_provider",
        to: "OpenAI"
      })
    }).then((response) => response.json())) as {
      planId: string;
      plan: { operation: string; summary: { jsonlMetadataChangeCount: number } };
    };
    assert.equal(planEnvelope.plan.operation, "provider_rewrite");
    assert.equal(planEnvelope.plan.summary.jsonlMetadataChangeCount, 2);

    const preview = (await fetch(`${handle.url}api/plan/${planEnvelope.planId}/preview`).then((response) =>
      response.json()
    )) as { jsonlMetadataChangeCount: number; jsonlFiles: string[] };
    assert.equal(preview.jsonlMetadataChangeCount, 2);
    assert.equal(preview.jsonlFiles.length, 2);

    const exported = (await fetch(`${handle.url}api/export?target=providers&format=json`).then((response) =>
      response.json()
    )) as { rowCount: number; outPath: string };
    assert.equal(exported.rowCount, 1);
    assert.ok(fs.existsSync(exported.outPath));
  } finally {
    await new Promise<void>((resolve, reject) => {
      handle.server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("UI backup scan and restore plan APIs are dry-run", async () => {
  fs.rmSync(backupRoot, { recursive: true, force: true });
  const backupHome = path.join(backupRoot, "codex-current-full");
  fs.mkdirSync(backupRoot, { recursive: true });
  fs.cpSync(sourceFixtureHome, backupHome, { recursive: true });

  const handle = await startUiServer({ codexHome: fixtureHome, port: 0 });
  try {
    const scan = (await fetch(`${handle.url}api/backups?backupRoot=${encodeURIComponent(backupRoot)}`).then((response) =>
      response.json()
    )) as { backups: Array<{ path: string; threadCount: number }> };
    assert.equal(scan.backups.length, 1);
    assert.equal(scan.backups[0]?.threadCount, 2);

    const restore = (await fetch(`${handle.url}api/restore-plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        fromBackup: backupHome,
        threadIds: ["019ef61d-b947-70b0-84f9-2bb2853ba816"]
      })
    }).then((response) => response.json())) as { operation: string; affectedThreadIds: string[]; copyFiles: unknown[] };
    assert.equal(restore.operation, "restore_threads");
    assert.deepEqual(restore.affectedThreadIds, ["019ef61d-b947-70b0-84f9-2bb2853ba816"]);
    assert.equal(restore.copyFiles.length, 1);
  } finally {
    await new Promise<void>((resolve, reject) => {
      handle.server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("UI provider migration reconciles thread provider metadata to current config provider", async () => {
  fs.rmSync(providerFixtureHome, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(providerFixtureHome), { recursive: true });
  fs.cpSync(brokenFixtureSource, providerFixtureHome, { recursive: true });

  const providerDbPath = path.join(providerFixtureHome, "state_5.sqlite");
  fs.rmSync(providerDbPath, { force: true });
  const providerDb = new DatabaseSync(providerDbPath);
  try {
    providerDb.exec(`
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
    providerDb.prepare(`
      INSERT INTO threads (
        id, rollout_path, cwd, model_provider, model, title, archived, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "mismatch-thread",
      path.join(providerFixtureHome, "sessions", "2026", "07", "06", "rollout-mismatch-thread.jsonl"),
      "F:\\work\\codes\\sqlite-cwd",
      "sqlite_only_provider",
      "gpt-5.5",
      "Mismatch",
      0,
      "2026-07-06T01:00:00.000Z",
      "2026-07-06T01:00:00.000Z"
    );
  } finally {
    providerDb.close();
  }

  const handle = await startUiServer({ codexHome: providerFixtureHome, port: 0 });
  try {
    const reconciliation = (await fetch(`${handle.url}api/provider-reconciliation`).then((response) =>
      response.json()
    )) as {
      currentProvider: string;
      groups: Array<{ provider: string; status: string; jsonlThreadCount: number; sqliteThreadCount: number; conflictThreadCount: number }>;
    };
    assert.equal(reconciliation.currentProvider, "current_provider");
    assert.ok(reconciliation.groups.some((group) => group.provider === "old_provider" && group.status === "missing"));
    assert.deepEqual(reconciliation.groups.find((group) => group.provider === "sqlite_only_provider"), {
      provider: "sqlite_only_provider",
      threadCount: 1,
      jsonlThreadCount: 0,
      sqliteThreadCount: 1,
      conflictThreadCount: 1,
      status: "missing"
    });

    const envelope = (await fetch(`${handle.url}api/plan-provider-rewrite`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: "old_provider", to: "current_provider" })
    }).then((response) => response.json())) as {
      planId: string;
      plan: { operation: string; summary: { jsonlMetadataChangeCount: number; sqliteThreadChangeCount: number } };
    };
    assert.equal(envelope.plan.operation, "provider_rewrite");
    assert.equal(envelope.plan.summary.jsonlMetadataChangeCount, 2);
    assert.equal(envelope.plan.summary.sqliteThreadChangeCount, 0);

    const sqliteEnvelope = (await fetch(`${handle.url}api/plan-provider-rewrite`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: "sqlite_only_provider", to: "current_provider" })
    }).then((response) => response.json())) as {
      planId: string;
      plan: { summary: { jsonlMetadataChangeCount: number; sqliteThreadChangeCount: number } };
    };
    assert.equal(sqliteEnvelope.plan.summary.jsonlMetadataChangeCount, 0);
    assert.equal(sqliteEnvelope.plan.summary.sqliteThreadChangeCount, 1);

    const sqliteApplied = (await fetch(`${handle.url}api/apply-plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ planId: sqliteEnvelope.planId, confirmation: "APPLY" })
    }).then((response) => response.json())) as { sqliteUpdated: number };
    assert.equal(sqliteApplied.sqliteUpdated, 1);

    const sqliteRow = providerDbRow(providerFixtureHome, "mismatch-thread");
    assert.equal(sqliteRow, "current_provider");

    const applied = (await fetch(`${handle.url}api/apply-plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ planId: envelope.planId, confirmation: "APPLY" })
    }).then((response) => response.json())) as { jsonlUpdated: number };
    assert.equal(applied.jsonlUpdated, 2);

    const jsonlPath = path.join(providerFixtureHome, "sessions", "2026", "07", "06", "rollout-jsonl-only-thread.jsonl");
    const first = fs.readFileSync(jsonlPath, "utf8").split(/\r?\n/, 1)[0] ?? "";
    const parsed = JSON.parse(first) as { payload: { model_provider: string } };
    assert.equal(parsed.payload.model_provider, "current_provider");
  } finally {
    await new Promise<void>((resolve, reject) => {
      handle.server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

function providerDbRow(home: string, threadId: string): string {
  const db = new DatabaseSync(path.join(home, "state_5.sqlite"));
  try {
    const row = db.prepare("SELECT model_provider FROM threads WHERE id = ?").get(threadId) as { model_provider: string };
    return row.model_provider;
  } finally {
    db.close();
  }
}

test("UI path plan requires confirmation before applying to fixture codex home", async () => {
  const handle = await startUiServer({ codexHome: fixtureHome, port: 0 });
  try {
    const envelope = (await fetch(`${handle.url}api/plan-path`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from: "X:\\example",
        to: "Y:\\migrated"
      })
    }).then((response) => response.json())) as { planId: string; plan: { operation: string } };
    assert.equal(envelope.plan.operation, "path_migration");

    const preview = (await fetch(`${handle.url}api/plan/${envelope.planId}/preview`).then((response) =>
      response.json()
    )) as { jsonlMetadataChangeCount: number; touchesConfig: boolean; touchesSqlite: boolean };
    assert.equal(preview.jsonlMetadataChangeCount, 2);
    assert.equal(preview.touchesConfig, true);
    assert.equal(preview.touchesSqlite, true);

    const rejected = await fetch(`${handle.url}api/apply-plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ planId: envelope.planId, confirmation: "NOPE" })
    });
    assert.equal(rejected.status, 500);
    assert.equal(readActiveCwd(), "X:\\example\\project-a");

    const applied = (await fetch(`${handle.url}api/apply-plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ planId: envelope.planId, confirmation: "APPLY" })
    }).then((response) => response.json())) as { backup: { backupId: string }; jsonlUpdated: number };
    assert.equal(applied.jsonlUpdated, 2);
    assert.ok(fs.existsSync(path.join(fixtureHome, ".csm-backups", applied.backup.backupId)));
    assert.equal(readActiveCwd(), "Y:\\migrated\\project-a");

    const history = (await fetch(`${handle.url}api/backups`).then((response) => response.json())) as Array<{
      backupId: string;
    }>;
    assert.ok(history.some((backup) => backup.backupId === applied.backup.backupId));

    const rollbackPreview = (await fetch(`${handle.url}api/backup/${applied.backup.backupId}/preview`).then((response) =>
      response.json()
    )) as { restoreTargets: string[] };
    assert.ok(rollbackPreview.restoreTargets.some((target) => target.endsWith("config.toml")));

    const rejectedRollback = await fetch(`${handle.url}api/rollback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ backupId: applied.backup.backupId, confirmation: "NOPE" })
    });
    assert.equal(rejectedRollback.status, 500);
    assert.equal(readActiveCwd(), "Y:\\migrated\\project-a");

    const rollback = (await fetch(`${handle.url}api/rollback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ backupId: applied.backup.backupId, confirmation: "ROLLBACK" })
    }).then((response) => response.json())) as { restored: string[] };
    assert.ok(rollback.restored.length > 0);
    assert.equal(readActiveCwd(), "X:\\example\\project-a");
  } finally {
    await new Promise<void>((resolve, reject) => {
      handle.server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
