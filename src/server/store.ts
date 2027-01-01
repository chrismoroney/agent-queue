import { EventEmitter } from 'node:events';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type {
  LogKind, LogLine, Project, ProjectInput, ProviderId, Run, Settings, Task,
} from '../shared/types.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  repoPath TEXT NOT NULL,
  baseBranch TEXT NOT NULL,
  setupCommand TEXT NOT NULL,
  checkCommand TEXT NOT NULL,
  allowedProviders TEXT NOT NULL,
  defaultProvider TEXT NOT NULL,
  autoPullRequest INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projectId INTEGER NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  provider TEXT NOT NULL,
  dependsOn INTEGER REFERENCES tasks(id),
  independent INTEGER NOT NULL,
  priority INTEGER NOT NULL,
  timeLimitMinutes REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  statusReason TEXT NOT NULL DEFAULT '',
  branch TEXT,
  worktree TEXT,
  baseCommit TEXT,
  sessionId TEXT,
  setupDone INTEGER NOT NULL DEFAULT 0,
  autoRetried INTEGER NOT NULL DEFAULT 0,
  resumeAtCheck INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  mergedAt INTEGER,
  archivedAt INTEGER,
  startAt INTEGER,
  repeat TEXT,
  repeatFrom INTEGER,
  pushedAt INTEGER
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  taskId INTEGER NOT NULL REFERENCES tasks(id),
  provider TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  branch TEXT,
  startedAt INTEGER NOT NULL,
  endedAt INTEGER,
  diffSummary TEXT,
  checkResult TEXT,
  checkOutput TEXT NOT NULL DEFAULT '',
  output TEXT NOT NULL DEFAULT '',
  usage TEXT,
  error TEXT NOT NULL DEFAULT '',
  pid INTEGER,
  pidStarted TEXT
);
CREATE INDEX IF NOT EXISTS runs_task ON runs(taskId);
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  runId INTEGER NOT NULL REFERENCES runs(id),
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS logs_run ON logs(runId);
CREATE TABLE IF NOT EXISTS providerPauses (
  provider TEXT PRIMARY KEY,
  until INTEGER NOT NULL,
  reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

const JSON_COLUMNS = new Set(['allowedProviders', 'diffSummary', 'usage']);
const BOOL_COLUMNS = new Set(['independent', 'setupDone', 'autoRetried', 'resumeAtCheck', 'autoPullRequest']);
const MAX_LOG_TEXT = 20_000;

type Row = Record<string, SQLInputValue>;
const SQLITE_BUSY = 5;

function fromRow<T>(row: unknown): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row as Row)) {
    out[key] = BOOL_COLUMNS.has(key) ? value === 1
      : JSON_COLUMNS.has(key) && typeof value === 'string' ? JSON.parse(value)
      : value;
  }
  return out as T;
}

function toRow(values: object): Row {
  const out: Row = {};
  for (const [key, value] of Object.entries(values)) {
    out[key] = typeof value === 'boolean' ? Number(value)
      : JSON_COLUMNS.has(key) && value !== null ? JSON.stringify(value)
      : value;
  }
  return out;
}

export type NewTask = Pick<Task,
  'projectId' | 'title' | 'prompt' | 'provider' | 'dependsOn' | 'independent' | 'priority' | 'timeLimitMinutes'>
  & Partial<Pick<Task, 'startAt' | 'repeat' | 'repeatFrom' | 'status' | 'statusReason'>>;

/** Emits 'change' when board data changes, and 'log' (line, taskId) for each new log line. */
export class Store extends EventEmitter<{ change: []; log: [LogLine, number] }> {
  private db: DatabaseSync;

  constructor(file: string) {
    super();
    this.setMaxListeners(0);
    this.db = new DatabaseSync(file);
    try {
      // An exclusive lock keeps a second server from running the same queue.
      // SQLite releases it even if this process crashes.
      this.db.exec(`PRAGMA busy_timeout = 500; PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;`);
      this.db.exec(SCHEMA);
      this.addMissingColumns();
      this.db.exec('BEGIN EXCLUSIVE; COMMIT');
    } catch (error) {
      this.db.close();
      // The low byte is the main error code. The rest is detail.
      if (((error as { errcode?: number }).errcode ?? 0) % 256 === SQLITE_BUSY) {
        throw new Error('Agent Queue is already running with this data folder.');
      }
      throw error;
    }
  }

  close() { this.db.close(); }

  /** Brings a database from an earlier version up to date. */
  private addMissingColumns() {
    const existing = this.db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    const added = { mergedAt: 'INTEGER', archivedAt: 'INTEGER', startAt: 'INTEGER', repeat: 'TEXT', repeatFrom: 'INTEGER', pushedAt: 'INTEGER' };
    for (const [column, type] of Object.entries(added)) {
      if (!existing.includes(column)) this.db.exec(`ALTER TABLE tasks ADD COLUMN ${column} ${type}`);
    }
    if (!this.db.prepare('PRAGMA table_info(projects)').all().some((c) => c.name === 'autoPullRequest')) {
      this.db.exec('ALTER TABLE projects ADD COLUMN autoPullRequest INTEGER NOT NULL DEFAULT 0');
    }
    if (!this.db.prepare('PRAGMA table_info(runs)').all().some((c) => c.name === 'output')) {
      // An agent's last message is its final answer, if it got to the end.
      this.db.exec(`BEGIN;
        ALTER TABLE runs ADD COLUMN output TEXT NOT NULL DEFAULT '';
        UPDATE runs SET output=COALESCE((SELECT text FROM logs WHERE runId=runs.id AND kind='agent' ORDER BY id DESC LIMIT 1), '')
          WHERE status IN ('succeeded', 'check_failed');
        COMMIT`);
    }
  }

  // Table and column names below always come from this codebase, never from requests.
  private insert(table: string, values: object): number {
    const row = toRow(values);
    const keys = Object.keys(row);
    const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map((k) => `@${k}`).join(',')})`;
    return Number(this.db.prepare(sql).run(row).lastInsertRowid);
  }

  private update(table: string, id: number, values: object) {
    const row = toRow(values);
    const sets = Object.keys(row).map((k) => `${k}=@${k}`).join(',');
    this.db.prepare(`UPDATE ${table} SET ${sets} WHERE id=@id`).run({ ...row, id });
  }

  private all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args).map((row) => fromRow<T>(row));
  }

  private one<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    const row = this.db.prepare(sql).get(...args);
    return row === undefined ? undefined : fromRow<T>(row);
  }

  // Projects
  listProjects() { return this.all<Project>('SELECT * FROM projects ORDER BY name'); }
  getProject(id: number) { return this.one<Project>('SELECT * FROM projects WHERE id=?', id); }
  findProject(name: string) { return this.one<Project>('SELECT * FROM projects WHERE name=?', name); }
  createProject(input: ProjectInput): Project {
    const id = this.insert('projects', input);
    this.emit('change');
    return this.getProject(id)!;
  }
  updateProject(id: number, input: ProjectInput): Project {
    this.update('projects', id, input);
    this.emit('change');
    return this.getProject(id)!;
  }

  // Tasks
  listTasks() { return this.all<Task>('SELECT * FROM tasks ORDER BY priority DESC, id'); }
  getTask(id: number) { return this.one<Task>('SELECT * FROM tasks WHERE id=?', id); }
  createTask(input: NewTask): Task {
    const now = Date.now();
    const id = this.insert('tasks', { ...input, createdAt: now, updatedAt: now });
    this.emit('change');
    return this.getTask(id)!;
  }
  updateTask(id: number, values: Partial<Omit<Task, 'id'>>): Task {
    this.update('tasks', id, { ...values, updatedAt: Date.now() });
    this.emit('change');
    return this.getTask(id)!;
  }

  /** Only for a task that never ran, since runs and logs belong to one. */
  deleteSuggestion(id: number) {
    this.db.prepare("DELETE FROM tasks WHERE id=? AND status='suggested'").run(id);
    this.emit('change');
  }

  /** Adds the next task in a series and passes the repeat on to it, so that one start never adds two. */
  addNextInSeries(task: Task, startAt: number) {
    const { projectId, title, prompt, provider, dependsOn, independent, priority, timeLimitMinutes, repeat, repeatFrom } = task;
    this.db.exec('BEGIN');
    try {
      this.createTask({
        projectId, title, prompt, provider, dependsOn, independent, priority, timeLimitMinutes, startAt, repeat, repeatFrom,
      });
      this.updateTask(task.id, { repeat: null, repeatFrom: null });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Unlike updateTask, this leaves updatedAt alone, since that is when the task finished. */
  markTask(id: number, values: Partial<Pick<Task, 'pushedAt' | 'mergedAt' | 'archivedAt'>>) {
    this.update('tasks', id, values);
    this.emit('change');
  }

  // Runs
  getRun(id: number) { return this.one<Run>('SELECT * FROM runs WHERE id=?', id); }
  listRuns(taskId: number) { return this.all<Run>('SELECT * FROM runs WHERE taskId=? ORDER BY id', taskId); }
  lastRuns() {
    return this.all<Run>('SELECT * FROM runs WHERE id IN (SELECT MAX(id) FROM runs GROUP BY taskId)');
  }
  openRuns() { return this.all<Run>('SELECT * FROM runs WHERE endedAt IS NULL'); }
  createRun(task: Task): Run {
    const id = this.insert('runs', {
      taskId: task.id, provider: task.provider, branch: task.branch, startedAt: Date.now(),
    });
    this.emit('change');
    return this.getRun(id)!;
  }
  updateRun(id: number, values: Partial<Omit<Run, 'id'>>) {
    this.update('runs', id, values);
    this.emit('change');
  }

  // Logs
  addLog(taskId: number, runId: number, kind: LogKind, text: string) {
    if (text.length > MAX_LOG_TEXT) text = `${text.slice(0, MAX_LOG_TEXT)}… (truncated)`;
    const line = { runId, at: Date.now(), kind, text };
    const id = this.insert('logs', line);
    this.emit('log', { id, ...line }, taskId);
  }
  /** The newest `limit` lines after `afterId`, oldest first. */
  listLogs(taskId: number, afterId = 0, limit = 5000) {
    return this.all<LogLine>(
      `SELECT * FROM (SELECT logs.* FROM logs JOIN runs ON runs.id=logs.runId
        WHERE runs.taskId=? AND logs.id>? ORDER BY logs.id DESC LIMIT ?) ORDER BY id`,
      taskId, afterId, limit,
    );
  }

  // Provider pauses
  getPause(provider: ProviderId, now = Date.now()) {
    return this.one<{ until: number; reason: string }>(
      'SELECT until, reason FROM providerPauses WHERE provider=? AND until>?', provider, now);
  }
  setPause(provider: ProviderId, until: number, reason: string) {
    this.db.prepare('INSERT OR REPLACE INTO providerPauses VALUES (?,?,?)').run(provider, until, reason);
    this.emit('change');
  }
  clearPause(provider: ProviderId) {
    this.db.prepare('DELETE FROM providerPauses WHERE provider=?').run(provider);
    this.emit('change');
  }

  // Settings
  getSettings(): Settings {
    const row = this.one<{ value: string }>("SELECT value FROM settings WHERE key='maxConcurrent'");
    return { maxConcurrent: row ? Number(row.value) : 2 };
  }
  getSummarySince(): number {
    return Number(this.one<{ value: string }>("SELECT value FROM settings WHERE key='summarySince'")?.value ?? 0);
  }
  setSummarySince(since: number) {
    this.db.prepare("INSERT OR REPLACE INTO settings VALUES ('summarySince',?)").run(String(since));
    this.emit('change');
  }
  setSettings(settings: Settings) {
    this.db.prepare("INSERT OR REPLACE INTO settings VALUES ('maxConcurrent',?)")
      .run(String(settings.maxConcurrent));
    this.emit('change');
  }
}
