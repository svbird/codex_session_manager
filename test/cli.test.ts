import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

const cliPath = path.resolve("dist", "src", "cli.js");

test("CLI help lists Run 1 command surface", () => {
  const result = spawnSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });

  assert.equal(result.status, 0);
  for (const command of [
    "scan",
    "doctor",
    "export",
    "scan-backups",
    "restore",
    "plan-path",
    "plan-provider",
    "backup",
    "apply",
    "rollback",
    "ui"
  ]) {
    assert.match(result.stdout, new RegExp(`\\b${command}\\b`));
  }
});

test("scan emits an empty snapshot for a nonexistent explicit codex home", () => {
  const codexHome = path.resolve("fixtures", "nonexistent-codex-home");
  const result = spawnSync(process.execPath, [cliPath, "--codex-home", codexHome, "scan", "--json"], {
    encoding: "utf8"
  });

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as { codexHome: string; threads: unknown[]; providers: unknown[]; projects: unknown[] };
  assert.equal(parsed.codexHome, codexHome);
  assert.deepEqual(parsed.threads, []);
  assert.deepEqual(parsed.providers, []);
  assert.deepEqual(parsed.projects, []);
});

test("scan supports --codex-home after the subcommand", () => {
  const codexHome = path.resolve("fixtures", "codex-home-basic");
  const result = spawnSync(process.execPath, [cliPath, "scan", "--codex-home", codexHome, "--json"], {
    encoding: "utf8"
  });

  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout) as { codexHome: string; threads: unknown[] };
  assert.equal(parsed.codexHome, codexHome);
  assert.equal(parsed.threads.length, 2);
});
