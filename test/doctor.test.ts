import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { doctorCodexHome } from "../src/doctor.js";

const fixtureHome = path.resolve("fixtures", "codex-home-broken-index");
const sqlitePath = path.join(fixtureHome, "state_5.sqlite");

function ensureBrokenSqlite(): void {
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
    const insert = db.prepare(`
      INSERT INTO threads (
        id, rollout_path, cwd, model_provider, model, title, archived, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(
      "mismatch-thread",
      path.join(fixtureHome, "sessions", "2026", "07", "06", "rollout-mismatch-thread.jsonl"),
      "F:\\work\\codes\\sqlite-cwd",
      "current_provider",
      "gpt-5.5",
      "Mismatch",
      0,
      "2026-07-06T01:00:00.000Z",
      "2026-07-06T01:00:00.000Z"
    );
    insert.run(
      "sqlite-missing-rollout",
      path.join(fixtureHome, "sessions", "missing-rollout.jsonl"),
      "F:\\work\\codes\\sqlite-only",
      "sqlite_only_provider",
      "gpt-5.5",
      "Missing rollout",
      0,
      "2026-07-06T01:00:00.000Z",
      "2026-07-06T01:00:00.000Z"
    );
  } finally {
    db.close();
  }
}

test.beforeEach(() => {
  ensureBrokenSqlite();
});

test.after(() => {
  if (fs.existsSync(sqlitePath)) {
    fs.rmSync(sqlitePath);
  }
});

test("doctorCodexHome reports index, sqlite, provider, cwd, and project issues without fixing them", async () => {
  const report = await doctorCodexHome(fixtureHome);
  const codes = new Set(report.issues.map((issue) => issue.code));

  assert.ok(codes.has("scan_bad_session_index_line"));
  assert.ok(codes.has("jsonl_missing_session_index"));
  assert.ok(codes.has("session_index_missing_jsonl"));
  assert.ok(codes.has("sqlite_rollout_path_missing"));
  assert.ok(codes.has("jsonl_sqlite_provider_mismatch"));
  assert.ok(codes.has("jsonl_sqlite_cwd_mismatch"));
  assert.ok(codes.has("historical_provider_missing_config"));
  assert.ok(codes.has("historical_cwd_missing_filesystem"));
  assert.ok(codes.has("frequent_historical_cwd_missing_config_project"));

  const sqliteProviderIssue = report.issues.find(
    (current) => current.code === "historical_provider_missing_config" && current.details?.provider === "sqlite_only_provider"
  );
  assert.deepEqual(sqliteProviderIssue?.details, {
    provider: "sqlite_only_provider",
    sources: ["sqlite_threads"],
    threadCount: 1
  });

  assert.equal(report.summary.error >= 2, true);
  assert.equal(report.summary.warning >= 5, true);
  assert.equal(report.summary.info >= 1, true);
});
