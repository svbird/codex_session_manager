import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { scanCodexHome } from "../src/scan.js";

const sourceFixtureHome = path.resolve("fixtures", "codex-home-basic");
const tempRoot = path.resolve("tmp-test-fixtures", "scan");
let fixtureHome = "";
let sqlitePath = "";

function resetTempFixture(): void {
  fs.rmSync(tempRoot, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(tempRoot), { recursive: true });
  fs.cpSync(sourceFixtureHome, tempRoot, { recursive: true });
  fixtureHome = tempRoot;
  sqlitePath = path.join(fixtureHome, "state_5.sqlite");
}

function ensureFixtureSqlite(): void {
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
  resetTempFixture();
  ensureFixtureSqlite();
});

test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test("scanCodexHome merges jsonl, session_index, sqlite, and config sources", async () => {
  const snapshot = await scanCodexHome(fixtureHome);

  assert.equal(snapshot.codexHome, fixtureHome);
  assert.equal(snapshot.threads.length, 2);
  assert.equal(snapshot.providers.length, 1);
  assert.equal(snapshot.providers[0]?.name, "legacy_provider");
  assert.equal(snapshot.providers[0]?.baseUrl, "https://legacy-provider.example/v1");

  const active = snapshot.threads.find((thread) => thread.id === "019ef61d-b947-70b0-84f9-2bb2853ba816");
  assert.ok(active);
  assert.deepEqual(active.sources, ["sqlite_threads", "session_index", "jsonl_meta"]);
  assert.equal(active.cwd, "X:\\example\\project-a");
  assert.equal(active.modelProvider, "legacy_provider");
  assert.equal(active.archived, false);
  assert.equal(typeof active.sizeBytes, "number");

  const archived = snapshot.threads.find((thread) => thread.id === "019e433b-a4d2-7803-8e25-792fd54e5cca");
  assert.ok(archived);
  assert.equal(archived.archived, true);
  assert.ok(archived.sources.includes("jsonl_meta"));
  assert.ok(archived.sources.includes("session_index"));
});

test("scanCodexHome aggregates project history", async () => {
  const snapshot = await scanCodexHome(fixtureHome);
  const project = snapshot.projects.find((item) => item.path === "X:\\example\\project-a");

  assert.ok(project);
  assert.equal(project.source, "merged");
  assert.equal(project.threadCount, 1);
});
