import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { exportCodexData } from "../src/export.js";

const sourceFixtureHome = path.resolve("fixtures", "codex-home-basic");
const tempFixtureHome = path.resolve("tmp-test-fixtures", "export");
let fixtureHome = "";
let sqlitePath = "";
const outDir = path.resolve("tmp-test-reports");

function resetTempFixture(): void {
  fs.rmSync(tempFixtureHome, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(tempFixtureHome), { recursive: true });
  fs.cpSync(sourceFixtureHome, tempFixtureHome, { recursive: true });
  fixtureHome = tempFixtureHome;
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
  fs.rmSync(outDir, { recursive: true, force: true });
});

test.after(() => {
  fs.rmSync(tempFixtureHome, { recursive: true, force: true });
  fs.rmSync(outDir, { recursive: true, force: true });
});

test("exportCodexData writes threads JSON", async () => {
  const outPath = path.join(outDir, "threads.json");
  const result = await exportCodexData({ codexHome: fixtureHome, target: "threads", format: "json", out: outPath });

  assert.equal(result.rowCount, 2);
  const rows = JSON.parse(fs.readFileSync(outPath, "utf8")) as Array<{ id: string; provider: string }>;
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.provider, "legacy_provider");
});

test("exportCodexData writes recovery projects Markdown filtered by drive", async () => {
  const outPath = path.join(outDir, "recovery.md");
  const result = await exportCodexData({
    codexHome: fixtureHome,
    target: "recovery-projects",
    format: "md",
    drive: "X",
    out: outPath
  });

  assert.equal(result.rowCount, 2);
  const markdown = fs.readFileSync(outPath, "utf8");
  assert.match(markdown, /\| path \| threadCount \| archivedThreadCount \| exists \| representativeTitles \| latestUpdatedAt \| trusted \| source \|/);
  assert.match(markdown, /X:\\example\\project-a/);
  assert.match(markdown, /Project migration discussion/);
});

test("exportCodexData writes providers CSV", async () => {
  const outPath = path.join(outDir, "providers.csv");
  const result = await exportCodexData({ codexHome: fixtureHome, target: "providers", format: "csv", out: outPath });

  assert.equal(result.rowCount, 1);
  const csv = fs.readFileSync(outPath, "utf8");
  assert.match(csv, /^name,baseUrl,envKey,wireApi,isDefault,threadCount,source/m);
  assert.match(csv, /legacy_provider,https:\/\/legacy-provider\.example\/v1,LEGACY_PROVIDER_API_KEY,responses,true,2,config/);
});
