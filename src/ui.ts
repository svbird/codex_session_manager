import http from "node:http";
import path from "node:path";
import { URL } from "node:url";
import {
  applyMigrationPlanObject,
  listSafetyBackups,
  previewMigrationPlan,
  previewRollbackBackup,
  rollbackBackup
} from "./apply.js";
import { createRestorePlan, scanBackups } from "./backups.js";
import { doctorCodexHome } from "./doctor.js";
import { exportCodexData, parseExportFormat, parseExportTarget } from "./export.js";
import { resolveCodexHome } from "./paths.js";
import { createPathMigrationPlan, createProviderRewritePlan } from "./plans.js";
import { scanCodexHome, scanCodexHomeDetailed } from "./scan.js";
import type { CodexHomeScanDetails } from "./scan.js";
import type { MigrationPlan, ProviderRecord, ThreadRecord } from "./types.js";

interface UiServerOptions {
  codexHome?: string;
  port?: number;
  host?: string;
}

export interface UiServerHandle {
  server: http.Server;
  url: string;
  codexHome: string;
  port: number;
}

interface JsonRequest {
  [key: string]: unknown;
}

interface PlanEntry {
  id: string;
  createdAt: string;
  plan: MigrationPlan;
}

interface UiState {
  plans: Map<string, PlanEntry>;
}

function jsonResponse(response: http.ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(JSON.stringify(payload, null, 2));
}

function textResponse(response: http.ServerResponse, status: number, body: string, contentType: string): void {
  response.writeHead(status, {
    "content-type": contentType,
    "cache-control": "no-store"
  });
  response.end(body);
}

async function readJsonRequest(request: http.IncomingMessage): Promise<JsonRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const body = Buffer.concat(chunks).toString("utf8").trim();
  if (!body) {
    return {};
  }
  const parsed = JSON.parse(body) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object.");
  }
  return parsed as JsonRequest;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function createPlanId(): string {
  return `plan_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function registerPlan(state: UiState, plan: MigrationPlan): { planId: string; plan: MigrationPlan } {
  const planId = createPlanId();
  state.plans.set(planId, { id: planId, createdAt: new Date().toISOString(), plan });
  return { planId, plan };
}

function getPlan(state: UiState, planId: string | undefined): PlanEntry {
  if (!planId) {
    throw new Error("planId is required.");
  }
  const entry = state.plans.get(planId);
  if (!entry) {
    throw new Error(`Plan not found: ${planId}`);
  }
  return entry;
}

interface ProviderGroup {
  provider: string;
  threadCount: number;
  jsonlThreadCount: number;
  sqliteThreadCount: number;
  conflictThreadCount: number;
}

function providerGroups(details: CodexHomeScanDetails): ProviderGroup[] {
  const groups = new Map<string, { threadIds: Set<string>; jsonlIds: Set<string>; sqliteIds: Set<string> }>();
  const providersByThread = new Map<string, Set<string>>();

  const record = (thread: ThreadRecord, source: "jsonl" | "sqlite"): void => {
    if (!thread.modelProvider) {
      return;
    }
    const group = groups.get(thread.modelProvider) ?? { threadIds: new Set<string>(), jsonlIds: new Set<string>(), sqliteIds: new Set<string>() };
    group.threadIds.add(thread.id);
    if (source === "jsonl") {
      group.jsonlIds.add(thread.id);
    } else {
      group.sqliteIds.add(thread.id);
    }
    groups.set(thread.modelProvider, group);

    const threadProviders = providersByThread.get(thread.id) ?? new Set<string>();
    threadProviders.add(thread.modelProvider);
    providersByThread.set(thread.id, threadProviders);
  };

  for (const thread of details.jsonlThreads) {
    record(thread, "jsonl");
  }
  for (const thread of details.sqliteThreads) {
    record(thread, "sqlite");
  }

  return [...groups.entries()]
    .map(([provider, group]) => ({
      provider,
      threadCount: group.threadIds.size,
      jsonlThreadCount: group.jsonlIds.size,
      sqliteThreadCount: group.sqliteIds.size,
      conflictThreadCount: [...providersByThread.values()].filter((providers) => providers.size > 1 && providers.has(provider)).length
    }))
    .sort((a, b) => b.threadCount - a.threadCount || a.provider.localeCompare(b.provider));
}

async function providerReconciliation(codexHome: string): Promise<{
  currentProvider?: string;
  configuredProviders: ProviderRecord[];
  groups: Array<ProviderGroup & { status: "current" | "configured" | "missing" }>;
}> {
  const [snapshot, details] = await Promise.all([scanCodexHome(codexHome), scanCodexHomeDetailed(codexHome)]);
  const currentProvider = snapshot.providers.find((provider) => provider.isDefault)?.name;
  const configured = new Set(snapshot.providers.map((provider) => provider.name));
  return {
    currentProvider,
    configuredProviders: snapshot.providers,
    groups: providerGroups(details).map((group) => ({
      ...group,
      status: group.provider === currentProvider ? "current" : configured.has(group.provider) ? "configured" : "missing"
    }))
  };
}

function html(codexHome: string): string {
  const encodedHome = JSON.stringify(codexHome);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Codex Session Manager</title>
  <style>
    :root {
      --bg: #f6f7f8;
      --panel: #ffffff;
      --ink: #182026;
      --muted: #66727d;
      --line: #d9dee3;
      --accent: #116c5d;
      --danger: #a33a2c;
      --warn: #8a5a12;
      --shadow: 0 1px 2px rgba(24, 32, 38, 0.08);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Segoe UI, system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
      background: var(--bg);
      color: var(--ink);
      font-size: 14px;
    }
    header {
      display: grid;
      gap: 10px;
      padding: 14px 18px;
      border-bottom: 1px solid var(--line);
      background: var(--panel);
      position: sticky;
      top: 0;
      z-index: 10;
    }
    .topbar, .row, .toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
    .topbar { justify-content: space-between; }
    h1 { margin: 0; font-size: 18px; font-weight: 650; }
    h2 { margin: 0 0 10px; font-size: 16px; font-weight: 650; }
    h3 { margin: 14px 0 8px; font-size: 14px; }
    .home {
      color: var(--muted);
      font-family: Consolas, ui-monospace, monospace;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 60vw;
    }
    nav { display: flex; gap: 6px; overflow-x: auto; padding-bottom: 2px; }
    button, input, select, textarea {
      font: inherit;
      border: 1px solid var(--line);
      background: #fff;
      color: var(--ink);
      border-radius: 6px;
      min-height: 34px;
      padding: 6px 9px;
    }
    button {
      cursor: pointer;
      background: var(--accent);
      color: white;
      border-color: var(--accent);
      white-space: nowrap;
    }
    button.secondary, nav button {
      background: #fff;
      color: var(--ink);
      border-color: var(--line);
    }
    nav button.active { background: var(--accent); color: white; border-color: var(--accent); }
    button.danger { background: var(--danger); border-color: var(--danger); }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    main { padding: 14px; }
    section {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      box-shadow: var(--shadow);
      padding: 12px;
      min-width: 0;
      margin-bottom: 14px;
    }
    .page { display: none; }
    .page.active { display: block; }
    .grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(300px, 380px); gap: 14px; align-items: stretch; }
    .overview-panel { height: 430px; display: flex; flex-direction: column; }
    .overview-panel .table-wrap, .overview-scroll { flex: 1; min-height: 0; overflow: auto; }
    .stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-bottom: 12px; }
    .stat { border: 1px solid var(--line); border-radius: 6px; padding: 8px; background: #fbfcfc; }
    .stat strong { display: block; font-size: 20px; }
    .stat span, .muted, label { color: var(--muted); font-size: 12px; }
    .field { display: grid; gap: 5px; flex: 1 1 180px; min-width: 0; }
    .table-wrap { overflow: auto; border: 1px solid var(--line); border-radius: 6px; max-height: 58vh; background: #fff; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    th, td { padding: 8px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; overflow: hidden; text-overflow: ellipsis; }
    th { position: sticky; top: 0; background: #eef2f3; z-index: 1; font-weight: 650; color: #2d3942; }
    td small { color: var(--muted); display: block; margin-top: 3px; }
    .title-text {
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      line-height: 1.35;
      max-height: 2.7em;
      overflow-wrap: anywhere;
    }
    .preview-text, .provider-key { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .issue { border-left: 4px solid var(--warn); padding: 7px 8px; background: #fffaf0; border-radius: 4px; margin-bottom: 6px; }
    .issue.error, .issue.danger { border-left-color: var(--danger); background: #fff5f3; }
    pre {
      margin: 0;
      padding: 10px;
      overflow: auto;
      max-height: 300px;
      background: #101820;
      color: #e8eef2;
      border-radius: 6px;
      font-size: 12px;
    }
    .notice { border: 1px solid #e3cc91; background: #fff8e8; border-radius: 6px; padding: 10px; margin: 8px 0; }
    .danger-zone { border-color: #e0b2aa; background: #fff7f5; }
    .progress {
      height: 8px;
      overflow: hidden;
      border-radius: 999px;
      background: #f3d9d4;
      margin: 8px 0;
    }
    .progress span {
      display: block;
      width: 38%;
      height: 100%;
      border-radius: inherit;
      background: var(--danger);
      animation: progress-slide 1.1s ease-in-out infinite;
    }
    @keyframes progress-slide {
      0% { transform: translateX(-110%); }
      100% { transform: translateX(270%); }
    }
    @media (max-width: 980px) {
      .grid { grid-template-columns: 1fr; }
      .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .home { max-width: 100%; }
    }
  </style>
</head>
<body>
  <header>
    <div class="topbar">
      <div>
        <h1>Codex Session Manager</h1>
        <div class="home" id="home"></div>
      </div>
      <button id="refresh" title="Reload scan data and clear the current migration plan preview">Refresh / Clear Plan</button>
    </div>
    <nav id="nav">
      <button data-page="overview" class="active">Overview</button>
      <button data-page="threads">Threads</button>
      <button data-page="doctor">Doctor</button>
      <button data-page="export">Export</button>
      <button data-page="path">Path Migration</button>
      <button data-page="provider">Provider Migration</button>
      <button data-page="backups">Backups</button>
      <button data-page="restore">Restore Plan</button>
      <button data-page="history">Apply History / Rollback</button>
      <button data-page="about">About</button>
    </nav>
  </header>
  <main>
    <div id="page-overview" class="page active">
      <section>
        <h2>Overview</h2>
        <div class="stats">
          <div class="stat"><strong id="threadCount">0</strong><span>Threads</span></div>
          <div class="stat"><strong id="projectCount">0</strong><span>Projects</span></div>
          <div class="stat"><strong id="providerCount">0</strong><span>Providers</span></div>
          <div class="stat"><strong id="issueCount">0</strong><span>Doctor Issues</span></div>
        </div>
      </section>
      <div class="grid">
        <section class="overview-panel"><h2>Recent Threads</h2><div class="table-wrap"><table><thead><tr><th>Title</th><th>Project</th><th>Provider</th><th>Updated</th></tr></thead><tbody id="overviewThreads"></tbody></table></div></section>
        <section class="overview-panel"><h2>Doctor Summary</h2><div class="overview-scroll" id="overviewIssues"></div></section>
      </div>
    </div>

    <div id="page-threads" class="page">
      <section>
        <h2>Threads</h2>
        <div class="toolbar">
          <input id="search" placeholder="Search title, cwd, provider, preview" size="34">
          <select id="projectFilter"><option value="">All projects</option></select>
          <select id="providerFilter"><option value="">All providers</option></select>
          <select id="archiveFilter"><option value="">All states</option><option value="false">Active</option><option value="true">Archived</option></select>
        </div>
        <div class="table-wrap"><table><thead><tr><th style="width:24%">Title</th><th style="width:26%">Project</th><th style="width:13%">Provider</th><th style="width:10%">State</th><th style="width:17%">Updated</th><th style="width:10%">Size</th></tr></thead><tbody id="threads"></tbody></table></div>
      </section>
    </div>

    <div id="page-doctor" class="page">
      <section>
        <h2>Doctor</h2>
        <div class="toolbar"><input id="issueSearch" placeholder="Filter issues by severity, code, text, thread, path" size="52"></div>
        <div id="doctorIssues"></div>
      </section>
    </div>

    <div id="page-export" class="page">
      <section>
        <h2>Export</h2>
        <div class="row">
          <div class="field"><label>Target</label><select id="exportTarget"><option value="threads">threads</option><option value="projects">projects</option><option value="providers">providers</option><option value="recovery-projects">recovery-projects</option></select></div>
          <div class="field"><label>Format</label><select id="exportFormat"><option value="md">md</option><option value="csv">csv</option><option value="json">json</option></select></div>
          <div class="field"><label>Drive</label><input id="exportDrive" value="F" maxlength="3"></div>
          <button id="exportButton">Generate</button>
        </div>
        <p class="muted" id="exportResult"></p>
      </section>
    </div>

    <div id="page-path" class="page">
      <section>
        <h2>Path Migration</h2>
        <div class="row">
          <div class="field"><label>From</label><input id="pathFrom" value="F:\\work\\codes"></div>
          <div class="field"><label>To</label><input id="pathTo" value="D:\\restored\\codes"></div>
          <button id="pathPlanButton">Create Plan</button>
        </div>
      </section>
      <section id="pathPlanSection"></section>
    </div>

    <div id="page-provider" class="page">
      <section>
        <h2>Provider Migration</h2>
        <div class="notice">Provider config editing and switching is intentionally left to cc-switch. This page only rewrites historical thread metadata when thread provider tags differ from the current configured provider.</div>
        <div id="providerStatus"></div>
        <div class="row">
          <div class="field"><label>Source provider</label><select id="providerFrom"></select></div>
          <div class="field"><label>Target provider</label><select id="providerTo"></select></div>
          <button id="providerPlanButton">Create Rewrite Plan</button>
        </div>
      </section>
      <section id="providerPlanSection"></section>
    </div>

    <div id="page-backups" class="page">
      <section>
        <h2>Backups</h2>
        <div class="row">
          <div class="field"><label>Backup root</label><input id="backupRoot" value=""></div>
          <button id="scanBackupsButton">Scan Backups</button>
        </div>
        <div id="backupsResult"></div>
      </section>
    </div>

    <div id="page-restore" class="page">
      <section>
        <h2>Restore Plan</h2>
        <div class="notice">Restore is dry-run only in this UI. It creates a report showing files and index records that would be restored.</div>
        <div class="row">
          <div class="field"><label>From backup</label><input id="restoreBackup" value=""></div>
          <div class="field"><label>Thread IDs, separated by spaces</label><input id="restoreThreads" value=""></div>
          <button id="restorePlanButton">Create Restore Plan</button>
        </div>
        <pre id="restoreOutput">{}</pre>
      </section>
    </div>

    <div id="page-history" class="page">
      <section>
        <h2>Apply History / Rollback</h2>
        <button id="loadHistoryButton">Load Backups</button>
        <div id="historyResult"></div>
      </section>
      <section class="danger-zone">
        <h2>Rollback</h2>
        <div class="row">
          <div class="field"><label>Backup ID</label><input id="rollbackId" value=""></div>
          <button id="previewRollbackButton" class="secondary">Preview Rollback</button>
        </div>
        <div id="rollbackPreview"></div>
        <div class="row">
          <div class="field"><label>Type ROLLBACK to confirm</label><input id="rollbackConfirm" value=""></div>
          <button id="rollbackButton" class="danger">Rollback</button>
        </div>
      </section>
    </div>

    <div id="page-about" class="page">
      <section>
        <h2>About</h2>
        <p>This tool scans, diagnoses, exports, backs up, and migrates local Codex session records.</p>
        <p>Provider configuration management belongs to cc-switch. This UI only handles historical thread metadata reconciliation.</p>
        <pre>node dist/src/cli.js scan --codex-home "$env:USERPROFILE\\.codex"
node dist/src/cli.js doctor --codex-home "$env:USERPROFILE\\.codex"
node dist/src/cli.js ui --codex-home "$env:USERPROFILE\\.codex" --port 37373</pre>
      </section>
    </div>
  </main>
  <script>
    const CODEX_HOME = ${encodedHome};
    const state = { snapshot: null, doctor: null, provider: null, currentPlan: null, currentPlanId: null, backupRoot: '' };
    const $ = (id) => document.getElementById(id);
    $('home').textContent = CODEX_HOME;
    $('backupRoot').value = (CODEX_HOME.replace(/\\\\.codex$/i, '') + '\\\\.codex-backup');

    async function api(path, options = {}) {
      const response = await fetch(path, { ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Request failed');
      return data;
    }
    function text(value) { return value == null || value === '' ? '-' : String(value); }
    function esc(value) { return text(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
    function lower(value) { return text(value).toLowerCase(); }
    function size(bytes) { if (!bytes) return '-'; if (bytes < 1024) return bytes + ' B'; if (bytes < 1048576) return Math.round(bytes / 1024) + ' KB'; return (bytes / 1048576).toFixed(1) + ' MB'; }
    function providerHost(providerName) { const p = (state.snapshot?.providers || []).find((item) => item.name === providerName); if (!p?.baseUrl) return ''; try { return new URL(p.baseUrl).host; } catch { return p.baseUrl; } }
    function fillSelect(select, values, placeholder) { const current = select.value; select.innerHTML = '<option value="">' + placeholder + '</option>' + values.map((value) => '<option value="' + esc(value) + '">' + esc(value) + '</option>').join(''); select.value = values.includes(current) ? current : ''; }

    function showPage(page) {
      document.querySelectorAll('.page').forEach((item) => item.classList.remove('active'));
      document.querySelectorAll('nav button').forEach((item) => item.classList.toggle('active', item.dataset.page === page));
      $('page-' + page).classList.add('active');
    }
    document.querySelectorAll('nav button').forEach((button) => button.addEventListener('click', () => showPage(button.dataset.page)));

    function renderStats() {
      $('threadCount').textContent = state.snapshot?.threads?.length || 0;
      $('projectCount').textContent = state.snapshot?.projects?.length || 0;
      $('providerCount').textContent = state.snapshot?.providers?.length || 0;
      $('issueCount').textContent = state.doctor?.issues?.length || 0;
    }
    function renderThreadRows(target, threads, compact = false) {
      target.innerHTML = threads.map((thread) => '<tr>' +
        '<td title="' + esc(thread.title || thread.id) + '"><span class="title-text">' + esc(thread.title || thread.id) + '</span>' + (compact ? '' : '<small class="preview-text">' + esc(thread.preview) + '</small>') + '</td>' +
        '<td title="' + esc(thread.cwd) + '">' + esc(thread.cwd) + '</td>' +
        '<td><span class="provider-key">' + esc(thread.modelProvider) + '</span><small>' + esc(providerHost(thread.modelProvider) || thread.model) + '</small></td>' +
        (compact ? '<td>' + esc(thread.updatedAt || thread.createdAt) + '</td>' : '<td>' + (thread.archived ? 'Archived' : 'Active') + '</td><td>' + esc(thread.updatedAt || thread.createdAt) + '</td><td>' + size(thread.sizeBytes) + '</td>') +
      '</tr>').join('');
    }
    function renderOverview() {
      renderStats();
      renderThreadRows($('overviewThreads'), (state.snapshot?.threads || []).slice(0, 12), true);
      const issues = state.doctor?.issues || [];
      $('overviewIssues').innerHTML = issues.slice(0, 10).map(renderIssue).join('') || '<p class="muted">No issues found.</p>';
    }
    function renderFilters() {
      const threads = state.snapshot?.threads || [];
      fillSelect($('projectFilter'), [...new Set(threads.map((t) => t.cwd).filter(Boolean))].sort(), 'All projects');
      fillSelect($('providerFilter'), [...new Set(threads.map((t) => t.modelProvider).filter(Boolean))].sort(), 'All providers');
    }
    function filteredThreads() {
      const q = lower($('search').value);
      const project = $('projectFilter').value;
      const provider = $('providerFilter').value;
      const archived = $('archiveFilter').value;
      return (state.snapshot?.threads || []).filter((thread) => {
        if (project && thread.cwd !== project) return false;
        if (provider && thread.modelProvider !== provider) return false;
        if (archived && String(thread.archived) !== archived) return false;
        if (!q) return true;
        return [thread.title, thread.cwd, thread.modelProvider, providerHost(thread.modelProvider), thread.preview, thread.id].some((value) => lower(value).includes(q));
      });
    }
    function renderThreads() { renderThreadRows($('threads'), filteredThreads()); }
    function renderIssue(issue) {
      return '<div class="issue ' + esc(issue.severity) + '"><strong>' + esc(issue.severity) + '</strong> ' + esc(issue.message) + '<br><code>' + esc(issue.code) + (issue.threadId ? ' - ' + esc(issue.threadId) : '') + '</code></div>';
    }
    function renderDoctor() {
      const q = lower($('issueSearch').value);
      const issues = (state.doctor?.issues || []).filter((issue) => !q || [issue.severity, issue.code, issue.message, issue.threadId, issue.filePath].some((value) => lower(value).includes(q)));
      $('doctorIssues').innerHTML = issues.map(renderIssue).join('') || '<p class="muted">No issues found.</p>';
    }
    function renderProvider() {
      const data = state.provider;
      if (!data) return;
      $('providerStatus').innerHTML = '<p>Current config provider: <strong>' + esc(data.currentProvider) + '</strong></p>' +
        '<div class="table-wrap"><table><thead><tr><th>Provider</th><th>Threads</th><th>JSONL</th><th>SQLite</th><th>Conflicts</th><th>Status</th></tr></thead><tbody>' +
        data.groups.map((g) => '<tr><td>' + esc(g.provider) + '</td><td>' + g.threadCount + '</td><td>' + g.jsonlThreadCount + '</td><td>' + g.sqliteThreadCount + '</td><td>' + g.conflictThreadCount + '</td><td>' + esc(g.status) + '</td></tr>').join('') +
        '</tbody></table></div>';
      fillSelect($('providerFrom'), data.groups.filter((g) => g.provider !== data.currentProvider).map((g) => g.provider), 'Select source provider');
      fillSelect($('providerTo'), data.configuredProviders.map((p) => p.name), 'Select target provider');
      $('providerTo').value = data.currentProvider || '';
    }
    function renderAll() {
      renderOverview();
      renderFilters();
      renderThreads();
      renderDoctor();
      renderProvider();
    }
    function clearPlanDisplay() {
      state.currentPlan = null;
      state.currentPlanId = null;
      ['pathPlanSection', 'providerPlanSection'].forEach((id) => {
        const target = $(id);
        if (target) target.innerHTML = '';
      });
    }
    async function refresh(options = {}) {
      $('refresh').disabled = true;
      if (options.clearPlans) clearPlanDisplay();
      try {
        const query = '?codexHome=' + encodeURIComponent(CODEX_HOME);
        const [snapshot, doctor, provider] = await Promise.all([api('/api/scan' + query), api('/api/doctor' + query), api('/api/provider-reconciliation' + query)]);
        state.snapshot = snapshot;
        state.doctor = doctor;
        state.provider = provider;
        renderAll();
      } finally {
        $('refresh').disabled = false;
      }
    }
    function previewText(preview) {
      return '<div class="stats"><div class="stat"><strong>' + preview.affectedThreadCount + '</strong><span>Affected threads</span></div><div class="stat"><strong>' + preview.jsonlMetadataChangeCount + '</strong><span>JSONL changes</span></div><div class="stat"><strong>' + preview.sqliteThreadChangeCount + '</strong><span>SQLite changes</span></div><div class="stat"><strong>' + preview.configChangeCount + '</strong><span>Config changes</span></div></div>' +
        '<h3>Files to modify</h3><pre>' + esc([].concat(preview.jsonlFiles, preview.touchesSqlite ? [preview.sqlitePath] : [], preview.touchesConfig ? [preview.configPath] : []).join('\\n') || 'No files') + '</pre>' +
        (preview.reopenProjectFolders.length ? '<h3>Project folders to reopen</h3><pre>' + esc(preview.reopenProjectFolders.join('\\n')) + '</pre>' : '');
    }
    function planControls(planId, plan, mountId) {
      state.currentPlan = plan;
      state.currentPlanId = planId;
      api('/api/plan/' + planId + '/preview').then((preview) => {
        $(mountId).innerHTML = '<h2>Plan Review</h2>' + previewText(preview) +
          '<h3>Plan JSON</h3><pre>' + esc(JSON.stringify(plan, null, 2)) + '</pre>' +
          '<div class="danger-zone notice"><div class="row"><div class="field"><label>Type APPLY to confirm</label><input id="applyConfirm" value=""></div><button id="applyButton" class="danger">Apply Plan</button></div><div id="applyResult"></div></div>';
        $('applyButton').addEventListener('click', applyCurrentPlan);
      });
    }
    async function applyCurrentPlan() {
      const button = $('applyButton');
      const confirm = $('applyConfirm');
      const resultTarget = $('applyResult');
      button.disabled = true;
      confirm.disabled = true;
      resultTarget.innerHTML = '<div class="progress" aria-label="Applying migration plan"><span></span></div><p><strong>Applying plan...</strong> Creating backup, writing changes, then running doctor. Keep this page open.</p>';
      try {
        const result = await api('/api/apply-plan', { method: 'POST', body: JSON.stringify({ planId: state.currentPlanId, confirmation: confirm.value }) });
        resultTarget.innerHTML = '<p>Applied with backup <strong>' + esc(result.backup.backupId) + '</strong></p><pre>' + esc(JSON.stringify(result, null, 2)) + '</pre>';
        await refresh({ clearPlans: false });
      } catch (error) {
        resultTarget.innerHTML = '<div class="issue danger"><strong>Apply failed</strong> ' + esc(error.message) + '</div>';
        button.disabled = false;
        confirm.disabled = false;
      }
    }
    $('refresh').addEventListener('click', () => refresh({ clearPlans: true }));
    ['search', 'projectFilter', 'providerFilter', 'archiveFilter'].forEach((id) => $(id).addEventListener('input', renderThreads));
    $('issueSearch').addEventListener('input', renderDoctor);
    $('exportButton').addEventListener('click', async () => {
      const params = new URLSearchParams({ codexHome: CODEX_HOME, target: $('exportTarget').value, format: $('exportFormat').value, drive: $('exportDrive').value });
      const result = await api('/api/export?' + params.toString());
      $('exportResult').textContent = 'Wrote ' + result.rowCount + ' rows to ' + result.outPath;
    });
    $('pathPlanButton').addEventListener('click', async () => {
      const result = await api('/api/plan-path', { method: 'POST', body: JSON.stringify({ codexHome: CODEX_HOME, from: $('pathFrom').value, to: $('pathTo').value }) });
      planControls(result.planId, result.plan, 'pathPlanSection');
    });
    $('providerPlanButton').addEventListener('click', async () => {
      const result = await api('/api/plan-provider-rewrite', { method: 'POST', body: JSON.stringify({ codexHome: CODEX_HOME, from: $('providerFrom').value, to: $('providerTo').value }) });
      planControls(result.planId, result.plan, 'providerPlanSection');
    });
    $('scanBackupsButton').addEventListener('click', async () => {
      const data = await api('/api/backups?backupRoot=' + encodeURIComponent($('backupRoot').value));
      $('backupsResult').innerHTML = '<div class="table-wrap"><table><thead><tr><th>Path</th><th>Threads</th><th>JSONL</th><th>SQLite</th><th>Broken</th></tr></thead><tbody>' + data.backups.map((b) => '<tr><td>' + esc(b.path) + '</td><td>' + b.threadCount + '</td><td>' + b.jsonlFileCount + '</td><td>' + b.sqliteThreadCount + '</td><td>' + b.brokenJsonlCount + '</td></tr>').join('') + '</tbody></table></div>';
    });
    $('restorePlanButton').addEventListener('click', async () => {
      const plan = await api('/api/restore-plan', { method: 'POST', body: JSON.stringify({ codexHome: CODEX_HOME, fromBackup: $('restoreBackup').value, threadIds: $('restoreThreads').value.split(/\\s+/).filter(Boolean) }) });
      $('restoreOutput').textContent = JSON.stringify(plan, null, 2);
    });
    $('loadHistoryButton').addEventListener('click', async () => {
      const data = await api('/api/backups?codexHome=' + encodeURIComponent(CODEX_HOME));
      $('historyResult').innerHTML = '<div class="table-wrap"><table><thead><tr><th>Backup ID</th><th>Created</th><th>Path</th><th>Files</th></tr></thead><tbody>' + data.map((b) => '<tr><td>' + esc(b.backupId) + '</td><td>' + esc(b.createdAt) + '</td><td>' + esc(b.backupPath) + '</td><td>' + b.files.length + '</td></tr>').join('') + '</tbody></table></div>';
    });
    $('previewRollbackButton').addEventListener('click', async () => {
      const preview = await api('/api/backup/' + encodeURIComponent($('rollbackId').value) + '/preview?codexHome=' + encodeURIComponent(CODEX_HOME));
      $('rollbackPreview').innerHTML = '<pre>' + esc(JSON.stringify(preview, null, 2)) + '</pre>';
    });
    $('rollbackButton').addEventListener('click', async () => {
      const result = await api('/api/rollback', { method: 'POST', body: JSON.stringify({ codexHome: CODEX_HOME, backupId: $('rollbackId').value, confirmation: $('rollbackConfirm').value }) });
      $('rollbackPreview').innerHTML = '<pre>' + esc(JSON.stringify(result, null, 2)) + '</pre>';
      await refresh({ clearPlans: false });
    });
    refresh().catch((error) => { $('overviewIssues').innerHTML = '<div class="issue danger"><strong>error</strong> ' + esc(error.message) + '</div>'; });
  </script>
</body>
</html>`;
}

async function route(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  defaultCodexHome: string,
  state: UiState
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  const codexHome = resolveCodexHome(url.searchParams.get("codexHome") ?? defaultCodexHome);

  if (request.method === "GET" && url.pathname === "/") {
    textResponse(response, 200, html(defaultCodexHome), "text/html; charset=utf-8");
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/scan") {
    jsonResponse(response, 200, await scanCodexHome(codexHome));
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/doctor") {
    jsonResponse(response, 200, await doctorCodexHome(codexHome));
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/provider-reconciliation") {
    jsonResponse(response, 200, await providerReconciliation(codexHome));
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/export") {
    const target = parseExportTarget(url.searchParams.get("target") ?? undefined);
    const format = parseExportFormat(url.searchParams.get("format") ?? undefined);
    const drive = url.searchParams.get("drive") ?? undefined;
    const out = path.resolve("reports", `ui-${target}.${format === "json" ? "json" : format}`);
    jsonResponse(response, 200, await exportCodexData({ codexHome, target, format, drive, out }));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/plan-path") {
    const body = await readJsonRequest(request);
    const plan = await createPathMigrationPlan({
      codexHome: resolveCodexHome(stringValue(body.codexHome) ?? defaultCodexHome),
      from: stringValue(body.from) ?? "",
      to: stringValue(body.to) ?? ""
    });
    jsonResponse(response, 200, registerPlan(state, plan));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/plan-provider-rewrite") {
    const body = await readJsonRequest(request);
    const from = stringValue(body.from);
    const to = stringValue(body.to);
    if (!from || !to) {
      throw new Error("from and to are required.");
    }
    const plan = await createProviderRewritePlan({
      codexHome: resolveCodexHome(stringValue(body.codexHome) ?? defaultCodexHome),
      from,
      to
    });
    jsonResponse(response, 200, registerPlan(state, plan));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/plan-provider") {
    const body = await readJsonRequest(request);
    const from = stringValue(body.from);
    const to = stringValue(body.to);
    if (!from || !to) {
      throw new Error("Provider config alias plans are no longer exposed in the GUI. Use cc-switch for config and provider rewrite for thread metadata.");
    }
    const plan = await createProviderRewritePlan({
      codexHome: resolveCodexHome(stringValue(body.codexHome) ?? defaultCodexHome),
      from,
      to
    });
    jsonResponse(response, 200, registerPlan(state, plan));
    return;
  }

  const planMatch = /^\/api\/plan\/([^/]+)(?:\/preview)?$/.exec(url.pathname);
  if (request.method === "GET" && planMatch) {
    const entry = getPlan(state, decodeURIComponent(planMatch[1] ?? ""));
    if (url.pathname.endsWith("/preview")) {
      jsonResponse(response, 200, previewMigrationPlan(entry.plan));
      return;
    }
    jsonResponse(response, 200, entry.plan);
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/apply-plan") {
    const body = await readJsonRequest(request);
    if (body.confirmation !== "APPLY") {
      throw new Error("Type APPLY to confirm.");
    }
    const entry = getPlan(state, stringValue(body.planId));
    jsonResponse(response, 200, await applyMigrationPlanObject(entry.plan, { confirmed: true }));
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/backups") {
    const backupRoot = url.searchParams.get("backupRoot");
    if (backupRoot) {
      jsonResponse(response, 200, await scanBackups(backupRoot));
      return;
    }
    jsonResponse(response, 200, await listSafetyBackups(codexHome));
    return;
  }

  const backupPreviewMatch = /^\/api\/backup\/([^/]+)\/preview$/.exec(url.pathname);
  if (request.method === "GET" && backupPreviewMatch) {
    jsonResponse(response, 200, await previewRollbackBackup(decodeURIComponent(backupPreviewMatch[1] ?? ""), codexHome));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/rollback") {
    const body = await readJsonRequest(request);
    if (body.confirmation !== "ROLLBACK") {
      throw new Error("Type ROLLBACK to confirm.");
    }
    jsonResponse(response, 200, await rollbackBackup(stringValue(body.backupId) ?? "", resolveCodexHome(stringValue(body.codexHome) ?? defaultCodexHome)));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/restore-plan") {
    const body = await readJsonRequest(request);
    jsonResponse(
      response,
      200,
      await createRestorePlan({
        fromBackup: stringValue(body.fromBackup) ?? "",
        threadIds: stringArray(body.threadIds),
        codexHome: resolveCodexHome(stringValue(body.codexHome) ?? defaultCodexHome)
      })
    );
    return;
  }

  jsonResponse(response, 404, { error: "Not found" });
}

function listen(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

export async function startUiServer(options: UiServerOptions = {}): Promise<UiServerHandle> {
  const codexHome = resolveCodexHome(options.codexHome);
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 37373;
  const state: UiState = { plans: new Map() };
  const server = http.createServer((request, response) => {
    route(request, response, codexHome, state).catch((error: unknown) => {
      jsonResponse(response, 500, { error: error instanceof Error ? error.message : "Internal server error" });
    });
  });

  let port: number;
  try {
    port = await listen(server, requestedPort, host);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || requestedPort === 0) {
      throw error;
    }
    port = await listen(server, 0, host);
  }

  return {
    server,
    url: `http://${host}:${port}/`,
    codexHome,
    port
  };
}
