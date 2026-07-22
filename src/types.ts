export type ThreadSource = "jsonl_meta" | "session_index" | "sqlite_threads";

export type HealthIssueSeverity = "info" | "warning" | "error" | "danger";

export interface ThreadRecord {
  id: string;
  title?: string;
  cwd?: string;
  modelProvider?: string;
  model?: string;
  archived?: boolean;
  filePath?: string;
  sizeBytes?: number;
  createdAt?: string;
  updatedAt?: string;
  rolloutPath?: string;
  preview?: string;
  sources: ThreadSource[];
}

export interface ScanWarning {
  code: string;
  message: string;
  filePath?: string;
  line?: number;
  details?: Record<string, unknown>;
}

export interface ProviderRecord {
  name: string;
  baseUrl?: string;
  envKey?: string;
  wireApi?: string;
  isDefault?: boolean;
  source: "config";
}

export interface ProjectRecord {
  path: string;
  trusted?: boolean;
  threadCount?: number;
  archivedThreadCount?: number;
  latestUpdatedAt?: string;
  exists?: boolean;
  titles?: string[];
  source: "config" | "history" | "merged";
}

export type ExportTarget = "threads" | "projects" | "providers" | "recovery-projects";
export type ExportFormat = "md" | "csv" | "json";

export interface ExportResult {
  target: ExportTarget;
  format: ExportFormat;
  outPath: string;
  rowCount: number;
}

export interface HealthIssue {
  severity: HealthIssueSeverity;
  code: string;
  message: string;
  threadId?: string;
  filePath?: string;
  details?: Record<string, unknown>;
}

export interface CodexHomeSnapshot {
  codexHome: string;
  generatedAt: string;
  threads: ThreadRecord[];
  providers: ProviderRecord[];
  projects: ProjectRecord[];
  issues: HealthIssue[];
  warnings?: ScanWarning[];
}

export interface DoctorReport {
  codexHome: string;
  generatedAt: string;
  summary: Record<HealthIssueSeverity, number>;
  issues: HealthIssue[];
}

export interface BackupSummary {
  path: string;
  jsonlFileCount: number;
  sessionIndexRecordCount: number;
  sqliteThreadCount: number;
  providerCounts: Record<string, number>;
  cwdCounts: Record<string, number>;
  brokenJsonlCount: number;
  threadCount: number;
}

export interface BackupScanReport {
  backupRoot: string;
  generatedAt: string;
  backups: BackupSummary[];
}

export type MigrationOperation = "path_migration" | "provider_alias" | "provider_rewrite" | "restore_threads";

export interface PlannedJsonlMetadataChange {
  threadId: string;
  filePath?: string;
  field: "cwd" | "model_provider";
  from?: string;
  to: string;
}

export interface PlannedSqliteThreadChange {
  threadId: string;
  field: "cwd" | "model_provider";
  from?: string;
  to: string;
}

export interface PlannedConfigChange {
  kind: "project" | "provider_alias";
  key: string;
  from?: string;
  to: string | Record<string, string>;
}

export interface MigrationPlan {
  toolVersion: string;
  generatedAt: string;
  codexHome: string;
  operation: Exclude<MigrationOperation, "restore_threads">;
  affectedThreadIds: string[];
  changes: {
    jsonlMetadata: PlannedJsonlMetadataChange[];
    sqliteThreads: PlannedSqliteThreadChange[];
    config: PlannedConfigChange[];
  };
  summary: {
    affectedThreadCount: number;
    jsonlMetadataChangeCount: number;
    sqliteThreadChangeCount: number;
    configChangeCount: number;
  };
  recommendations: string[];
  preconditions: string[];
  rollbackBackupId?: string;
}

export interface BackupCreateResult {
  backupId: string;
  codexHome: string;
  backupPath: string;
  copied: string[];
}

export interface ApplyResult {
  backup: BackupCreateResult;
  jsonlUpdated: number;
  sqliteUpdated: number;
  configUpdated: number;
  reopenProjectFolders: string[];
  doctorIssueSummary: Record<HealthIssueSeverity, number>;
}

export interface RollbackResult {
  backupId: string;
  codexHome: string;
  backupPath: string;
  restored: string[];
}

export interface ApplyPreview {
  operation: MigrationPlan["operation"];
  affectedThreadCount: number;
  jsonlFiles: string[];
  touchesSqlite: boolean;
  touchesConfig: boolean;
  sqlitePath: string;
  configPath: string;
  configChangeCount: number;
  sqliteThreadChangeCount: number;
  jsonlMetadataChangeCount: number;
  reopenProjectFolders: string[];
}

export interface SafetyBackupSummary {
  backupId: string;
  codexHome: string;
  backupPath: string;
  createdAt?: string;
  files: string[];
}

export interface RollbackPreview {
  backupId: string;
  codexHome: string;
  backupPath: string;
  restoreTargets: string[];
}

export interface RestorePlanConflict {
  threadId: string;
  kind: "duplicate_thread_id" | "possible_duplicate_title" | "missing_source_jsonl";
  message: string;
  details?: Record<string, unknown>;
}

export interface RestorePlan {
  toolVersion: string;
  generatedAt: string;
  codexHome?: string;
  operation: "restore_threads";
  fromBackup: string;
  affectedThreadIds: string[];
  copyFiles: Array<{
    threadId: string;
    from: string;
    to?: string;
  }>;
  addSessionIndexRecords: ThreadRecord[];
  sqliteThreads: ThreadRecord[];
  conflicts: RestorePlanConflict[];
  preconditions: string[];
  rollbackBackupId?: string;
}

export interface CliPlaceholderResult {
  command: string;
  codexHome: string;
  readOnly: true;
  implemented: false;
  message: string;
}
