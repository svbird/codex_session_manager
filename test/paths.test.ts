import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { getDefaultCodexHome, resolveCodexHome } from "../src/paths.js";

test("getDefaultCodexHome prefers CODEX_HOME", () => {
  assert.equal(getDefaultCodexHome({ CODEX_HOME: "C:\\custom\\codex" }), path.resolve("C:\\custom\\codex"));
});

test("getDefaultCodexHome falls back to USERPROFILE .codex", () => {
  assert.equal(
    getDefaultCodexHome({ USERPROFILE: "C:\\Users\\example-user" }),
    path.join("C:\\Users\\example-user", ".codex")
  );
});

test("resolveCodexHome resolves explicit paths", () => {
  assert.equal(resolveCodexHome("."), process.cwd());
});
