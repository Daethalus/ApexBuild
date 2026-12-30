// Makes ApexBuild's data directory from ApexAgent's data:
//
//   APEX_SECRETS_KEY=… node import.ts --export export.gz --files <ApexAgent's files> --data <new folder>
//
// `export.sql` writes the export. The files are only checked here, not copied:
// they belong in `<new folder>/files` under the same names.
//
// It imports everything or nothing, and it stops at whatever it doesn't expect: a table
// or a column it doesn't know, a row that refers to nothing, a secret the key doesn't
// open, a file that is missing. What it leaves out on purpose it lists.
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createGunzip } from "node:zlib";

import { MODEL_PROVIDERS } from "@apex/protocol/model-secrets";
import type { RunStats } from "@apex/protocol/sessions";
import { defaultWorkerSettings } from "@apex/protocol/worker-settings";

import { assetDirectory } from "../../src/server/assets.ts";
import { Connection } from "../../src/server/db/connection.ts";
import { prepareDatabase, readScripts } from "../../src/server/db/create.ts";
import { decryptSecret, encryptSecret } from "../../src/server/secrets.ts";

type Value = string | number | null;
type Row = Record<string, Value>;

/** Tables that aren't imported, and why. */
const LEFT_OUT: Record<string, string> = {
  session_events: "the log pages follow while a run works; the conversations are in messages",
  deploys: "no deployments in ApexBuild",
  branch_deploys: "no deployments in ApexBuild",
  deploy_tickets: "no deployments in ApexBuild",
  builds: "no builds in ApexBuild",
  build_artifacts: "no builds in ApexBuild",
  executor_connections: "no Executor in ApexBuild; it can be added as a connector",
  executor_sessions: "no Executor in ApexBuild",
  sandbox_images: "images are Dockerfiles or from a registry",
  sandbox_image_versions: "images are Dockerfiles or from a registry",
  sandbox_image_builds: "images are Dockerfiles or from a registry",
  workers: "workers are added anew, each with a token of its own",
  worker_instances: "workers are added anew",
  worker_images: "workers are added anew",
  worker_metrics: "no history of workers in ApexBuild",
  worker_dismissals: "workers are added anew",
  session_disk_actions: "session files stay on the old workers",
  session_disk_action_acks: "session files stay on the old workers",
  model_secrets: "the workspaces' keys of earlier releases; accounts have their own since",
  workspace_invites: "not used by ApexAgent any more",
  control_plane: "the running server's own state",
};

type Rule = {
  /** Columns of ApexAgent's that ApexBuild has no place for. */
  gone?: string[];
  /** Columns only ApexBuild has, and what they get. */
  added?: Record<string, (row: Row) => Value>;
  /** Changes a row before it is written. Null leaves it out. */
  change?: (row: Row) => Row | null;
};

const json = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value));

/** "$1.2345" as ApexAgent showed it, or undefined for its dash. */
const dollars = (text: unknown): number | undefined => {
  const match = typeof text === "string" ? /^\$(\d+(?:\.\d+)?)$/.exec(text) : null;
  return match ? Number(match[1]) : undefined;
};

type AgentReport = {
  manager: { name: string; model: string; runtime?: string; stats: { cost?: string } & Record<string, unknown> };
};
type RunReport = { sessionId: string; createdAt: number; resumes?: string; total?: number };

class Import {
  readonly db: Connection;
  /** Ids of rows that were left out, by table. */
  private readonly skipped = new Map<string, Set<string>>();
  private readonly exported = new Map<string, number>();
  private readonly read = new Map<string, number>();
  private readonly written = new Map<string, number>();
  private readonly sourceColumns = new Map<string, string[]>();
  private readonly writers = new Map<string, (row: Row) => boolean>();
  private readonly runs = new Map<string, RunReport>();
  private readonly labels = new Map<string, number>();
  private lastSentAt = { session: "", at: 0 };
  private ended = false;
  private readonly notes: string[] = [];

  constructor(db: Connection) {
    this.db = db;
  }

  private readonly rules: Record<string, Rule> = {
    users: {
      // Who has worked in ApexAgent needs no welcome.
      added: { model_secret_strategy: () => "round-robin", setup_done_at: (row) => row.created_at },
    },
    workspaces: {
      gone: ["git_author_name", "git_author_email"],
      added: { wait_for_ci: () => 0 },
      change: (row) => {
        if (row.organization_id !== null) return row;
        this.notes.push(`Left out the workspace "${row.slug}": it is in no organization, so nobody could open it.`);
        return null;
      },
    },
    account_model_secrets: {
      added: {
        id: () => null,
        label: () => null,
        last_used_at: () => null,
        base_url: () => null,
        api: () => null,
        endpoint_catalog: () => null,
      },
      change: (row) => this.modelSecret(row),
    },
    git_credentials: { gone: ["workspace_id"] },
    github_installations: { gone: ["workspace_id"] },
    repositories: { gone: ["credential_id"] },
    agents: { gone: ["sandbox"], added: { full_access: () => 0 } },
    auth_sessions: { added: { device: () => null } },
    knowledge_articles: { gone: ["search"] },
    tasks: { gone: ["assignee_id"] },
    sessions: {
      gone: ["preview_public"],
      change: (row) => {
        if (row.kind === "deploy") return null;
        if (row.active_run !== null) throw new Error(`The session ${row.id} has a run. Let ApexAgent's runs end first.`);
        return row;
      },
    },
    runs: {
      gone: ["sandbox", "image_version_id"],
      added: {
        model_secret_id: () => null,
        // The engine has the files of ApexBuild's own workers. These runs' are elsewhere.
        engine: () => null,
        started_at: (row) => (row.attached ? row.claimed_at : null),
        agent_name: () => null,
        model: () => null,
        runtime: () => null,
        stats: () => null,
      },
      change: (row) => this.run(row),
    },
    messages: {
      added: { sent_at: () => null, ci: () => null },
      change: (row) => this.message(row),
    },
    queued_messages: {
      change: (row) => {
        throw new Error(`A message waits in the session ${row.session_id}. Let ApexAgent's runs end first.`);
      },
    },
    run_transcripts: { added: { model_secret_id: () => null } },
    subagents: { gone: ["stats"] },
  };

  /** ApexBuild binds a value to the secret's id, which ApexAgent hasn't got, and gives each a name. */
  private modelSecret(row: Row): Row {
    const id = randomUUID();
    const name = String(row.name);
    const secret = MODEL_PROVIDERS.flatMap((provider) => [...provider.secrets]).find((s) => s.name === name);
    if (!secret) throw new Error(`ApexBuild has no model secret named ${name}.`);
    const value = decryptSecret(String(row.value_ciphertext), `account_model_secrets:${row.user_id}:${name}`);
    const nth = (this.labels.get(`${row.user_id}:${secret.label}`) ?? 0) + 1;
    this.labels.set(`${row.user_id}:${secret.label}`, nth);
    return {
      ...row,
      id,
      label: nth === 1 ? secret.label : `${secret.label} ${nth}`,
      value_ciphertext: encryptSecret(value, `account_model_secrets:${id}:${row.user_id}:${name}`),
    };
  }

  private run(row: Row): Row {
    if (row.status === "queued" || row.status === "running") {
      throw new Error(`The run ${row.id} is ${row.status}. Let ApexAgent's runs end first.`);
    }
    const { _agent, ...run } = row;
    const report = _agent === null ? null : (JSON.parse(String(_agent)) as AgentReport["manager"]);
    const { resume } = JSON.parse(String(row.assignment)) as { resume?: { runId: string } };
    this.runs.set(String(row.id), {
      sessionId: String(row.session_id),
      createdAt: Number(row.created_at),
      resumes: resume?.runId,
      total: dollars(report?.stats?.cost),
    });
    return {
      ...run,
      agent_name: report?.name ?? null,
      model: report?.model ?? null,
      runtime: report?.runtime ?? null,
      // Bound to the run and only read while it works.
      environment_variables_ciphertext: null,
    };
  }

  private message(row: Row): Row {
    const { _added_at, _queued_at, _finished_at, ...message } = row;
    const known = row.role === "assistant" ? (_finished_at ?? _added_at) : (_added_at ?? _queued_at);
    // One whose time nobody wrote down: the message before it was sent then, or later.
    const before = this.lastSentAt.session === row.session_id ? this.lastSentAt.at : null;
    const at = known ?? before ?? _finished_at ?? _queued_at;
    if (at === null) throw new Error(`Nothing says when the message ${row.id} was sent.`);
    this.lastSentAt = { session: String(row.session_id), at: Number(at) };
    return { ...message, sent_at: at };
  }

  /** The function that writes one row of `table`. Checks first that every column has its place. */
  private writer(table: string): (row: Row) => boolean {
    const rule = this.rules[table] ?? {};
    const target = this.db.all(`select name from pragma_table_info('${table}')`).map((column) => String(column.name));
    if (!target.length) throw new Error(`ApexBuild has no table ${table}.`);
    const source = this.sourceColumns.get(table) ?? [];
    const added = Object.keys(rule.added ?? {});
    const gone = rule.gone ?? [];
    const unknown = source.filter((column) => !target.includes(column) && !gone.includes(column));
    const missing = target.filter((column) => !source.includes(column) && !added.includes(column));
    if (unknown.length || missing.length) {
      throw new Error(
        `The columns of ${table} aren't the ones this importer knows. ` +
          `Without a place in ApexBuild: ${unknown.join(", ") || "none"}. Without a value: ${missing.join(", ") || "none"}.`
      );
    }
    const references = this.db
      .all(`select "from" as own, "table" as parent, on_delete from pragma_foreign_key_list('${table}')`)
      .map((row) => ({ own: String(row.own), parent: String(row.parent), clears: row.on_delete === "SET NULL" }));
    const insert = `insert into "${table}" (${target.map((c) => `"${c}"`).join(", ")}) values (${target.map(() => "?").join(", ")})`;

    return (original) => {
      const row: Row = { ...original };
      for (const [column, value] of Object.entries(rule.added ?? {})) row[column] = value(original);
      for (const { own, parent, clears } of references) {
        if (row[own] === null || !this.skipped.get(parent)?.has(String(row[own]))) continue;
        if (!clears) return false;
        row[own] = null;
      }
      const changed = rule.change ? rule.change(row) : row;
      if (!changed) return false;
      this.db.run(insert, target.map((column) => changed[column]));
      return true;
    };
  }

  line(line: string): void {
    if (this.ended) throw new Error("The export goes on after its end.");
    const tab = line.indexOf("\t");
    if (tab < 0) throw new Error(`This line isn't from export.sql: ${line.slice(0, 80)}`);
    const table = line.slice(0, tab);
    // COPY doubles the backslashes. JSON has escaped everything else it would escape.
    const row = JSON.parse(line.slice(tab + 1).replaceAll("\\\\", "\\"));
    if (table === "_columns") {
      this.sourceColumns.set(row.table, row.columns);
      return;
    }
    if (table === "_count") {
      this.exported.set(row.table, row.rows);
      return;
    }
    if (table === "_end") {
      this.ended = true;
      return;
    }
    let write = this.writers.get(table);
    if (!write) {
      write = this.writer(table);
      this.writers.set(table, write);
    }
    this.read.set(table, (this.read.get(table) ?? 0) + 1);
    if (write(row)) {
      this.written.set(table, (this.written.get(table) ?? 0) + 1);
    } else if (typeof row.id === "string") {
      let ids = this.skipped.get(table);
      if (!ids) this.skipped.set(table, (ids = new Set()));
      ids.add(row.id);
    }
  }

  /**
   * What each run cost. ApexAgent showed the total of the runtime's saved session, which goes
   * on from the run that was resumed: that one's total is taken off, as ApexBuild's runtimes
   * do (docs/architecture.md §5.6). Where that isn't known (a stopped run, an old one whose
   * log was cut) the one before it counts, so a session's sum is always right. The tokens
   * were kept as one rounded number, which ApexBuild has no place for.
   */
  private runCosts(): void {
    const latest = new Map<string, { at: number; stats: RunStats }>();
    let withOthers = 0;
    for (const [id, run] of this.runs) {
      if (run.total === undefined) continue;
      let before: RunReport | undefined = run.resumes === undefined ? undefined : this.runs.get(run.resumes);
      if (before && before.total === undefined) withOthers++;
      for (const seen = new Set([run]); before && before.total === undefined && !seen.has(before); ) {
        seen.add(before);
        before = before.resumes === undefined ? undefined : this.runs.get(before.resumes);
      }
      const known = before?.total ?? 0;
      // Less than before: the runtime began a session of its own after all.
      const own = run.total >= known ? run.total - known : run.total;
      const stats: RunStats = { costUsd: Math.round(own * 10_000) / 10_000 };
      this.db.run("update runs set stats = ? where id = ?", [json(stats), id]);
      if (run.createdAt >= (latest.get(run.sessionId)?.at ?? 0)) latest.set(run.sessionId, { at: run.createdAt, stats });
    }
    if (withOthers) {
      this.notes.push(`The cost of ${withOthers} runs includes that of the runs before them, whose own isn't known any more.`);
    }
    // The panel of a session shows its last run's.
    for (const { id, agent } of this.db.all("select id, agent from sessions where agent is not null")) {
      const report = JSON.parse(String(agent)) as AgentReport;
      const stats = latest.get(String(id))?.stats ?? {};
      const converted = { ...report, manager: { ...report.manager, stats } };
      this.db.run("update sessions set agent = ? where id = ?", [json(converted), id]);
    }
  }

  /** Everything after the last row. Returns the report. */
  finish(filesDirectory: string | undefined): string {
    if (!this.ended) throw new Error("The export is cut off: its last line is missing.");
    this.runCosts();

    // The server comes without the engine's socket: external workers do the runs.
    const settings = { ...defaultWorkerSettings("server"), enabled: false };
    this.db.run(
      "insert into worker_settings (worker_id, revision, runtime_revision, value, updated_at) values ('local', 1, 1, ?, ?)",
      [json(settings), Date.now()]
    );

    const lines: string[] = [];
    for (const [table, rows] of [...this.exported].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const reason = LEFT_OUT[table];
      if (reason) {
        if (this.read.has(table)) throw new Error(`${table} is exported, but this importer leaves it out.`);
        if (rows) lines.push(`${table}: ${rows} rows left out (${reason})`);
        continue;
      }
      const read = this.read.get(table) ?? 0;
      if (read !== rows) throw new Error(`The export has ${read} of the ${rows} rows of ${table}.`);
      const written = this.written.get(table) ?? 0;
      const stored = rows ? Number(this.db.all(`select count(*) as n from "${table}"`)[0].n) : 0;
      if (stored !== written) throw new Error(`${table} has ${stored} rows instead of ${written}.`);
      if (rows) lines.push(`${table}: ${written} rows${written < rows ? `, ${rows - written} left out` : ""}`);
    }
    for (const table of this.read.keys()) {
      if (!this.exported.has(table)) throw new Error(`Nothing says how many rows ${table} has.`);
    }

    const [broken] = this.db.all("pragma foreign_key_check");
    if (broken) throw new Error(`A row of ${broken.table} refers to one of ${broken.parent} that isn't there.`);
    lines.push(`Secrets that open with the key: ${this.checkSecrets()}`);
    if (filesDirectory) lines.push(`Files that are there with the right size: ${this.checkFiles(filesDirectory)}`);
    return [...lines, ...this.notes].join("\n");
  }

  /** Decrypts every secret the way ApexBuild will, and returns how many there are. */
  private checkSecrets(): number {
    const contexts: Record<string, (row: Record<string, unknown>) => string> = {
      "account_model_secrets.value_ciphertext": (row) => `account_model_secrets:${row.id}:${row.user_id}:${row.name}`,
      "git_credentials.token_ciphertext": (row) => `git_credentials:${row.id}`,
      "github_app.private_key_ciphertext": (row) => `github_app:${row.app_id}:private_key`,
      "github_app.client_secret_ciphertext": (row) => `github_app:${row.app_id}:client_secret`,
      "github_app.webhook_secret_ciphertext": (row) => `github_app:${row.app_id}:webhook_secret`,
      "connectors.secrets_ciphertext": (row) => `connectors:${row.id}:secrets`,
      "connectors.grant_ciphertext": (row) => `connectors:${row.id}:grant`,
      "connectors.pending_ciphertext": (row) => `connectors:${row.id}:pending`,
      "workspace_environment_variables.value_ciphertext": (row) =>
        `workspace_environment_variables:${row.workspace_id}:${row.name}`,
      // ApexAgent has none.
      "server_updates.restart_token_ciphertext": () => "server_updates:restart_token",
      // Emptied above.
      "runs.environment_variables_ciphertext": (row) => `runs:${row.id}:environment_variables`,
    };
    const columns = this.db.all(
      "select m.name as tbl, c.name as col from sqlite_master m join pragma_table_info(m.name) c where m.type = 'table' and c.name like '%ciphertext%'"
    );
    let count = 0;
    for (const { tbl, col } of columns) {
      const context = contexts[`${tbl}.${col}`];
      if (!context) throw new Error(`This importer doesn't know the secrets in ${tbl}.${col}.`);
      for (const row of this.db.all(`select * from "${tbl}" where "${col}" is not null`)) {
        try {
          decryptSecret(String(row[String(col)]), context(row));
        } catch (err) {
          throw new Error(`A secret in ${tbl}.${col} doesn't open with APEX_SECRETS_KEY.`, { cause: err });
        }
        count++;
      }
    }
    return count;
  }

  private checkFiles(directory: string): number {
    const rows = this.db.all("select storage_key, size from files union all select storage_key, size from run_transcripts");
    const wrong = rows.filter(({ storage_key: key, size }) => {
      const found = statSync(path.join(directory, ...String(key).split("/")), { throwIfNoEntry: false });
      return found?.size !== Number(size);
    });
    if (wrong.length) {
      throw new Error(
        `${wrong.length} of ${rows.length} files aren't in ${directory} or have another size, ` +
          `for example ${wrong.slice(0, 3).map((row) => row.storage_key).join(", ")}.`
      );
    }
    return rows.length;
  }
}

export type ImportOptions = {
  /** What `export.sql` wrote. */
  source: Readable;
  /** The new data directory. */
  data: string;
  /** ApexAgent's `files` folder, or a copy of it. Absent: nothing says whether the files are there. */
  files?: string;
};

/** Make `apex.db` and `secrets.key` in `data`. Returns the report. */
export async function importApexAgent({ source, data, files }: ImportOptions): Promise<string> {
  const key = process.env.APEX_SECRETS_KEY?.trim();
  if (!key) throw new Error("Set APEX_SECRETS_KEY to ApexAgent's.");
  const database = path.join(data, "apex.db");
  const secretsKey = path.join(data, "secrets.key");
  for (const file of [database, secretsKey]) {
    if (existsSync(file)) throw new Error(`${file} exists already. The importer only makes a new data directory.`);
  }
  mkdirSync(data, { recursive: true });

  // Under another name until it is complete, so a server never opens half of it.
  const draft = `${database}.importing`;
  const remove = () => ["", "-wal", "-shm", "-journal"].forEach((suffix) => rmSync(`${draft}${suffix}`, { force: true }));
  remove();
  const db = new Connection(draft);
  try {
    prepareDatabase(db, draft, readScripts(assetDirectory("database")));
    // A crash means to start again, so nothing has to wait for the disk.
    db.exec("pragma journal_mode = delete; pragma synchronous = off; pragma foreign_keys = off; pragma cache_size = -200000;");
    db.exec("begin");
    const run = new Import(db);
    for await (const line of createInterface({ input: source, crlfDelay: Infinity })) run.line(line);
    const report = run.finish(files);
    db.exec("commit");
    const [check] = db.all("pragma quick_check");
    if (check.quick_check !== "ok") throw new Error(`The new database is damaged: ${check.quick_check}`);
    db.close();
    writeFileSync(secretsKey, `${key}\n`, { mode: 0o600, flag: "wx" });
    renameSync(draft, database);
    return report;
  } catch (err) {
    db.close();
    remove();
    throw err;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { export: { type: "string" }, files: { type: "string" }, data: { type: "string" } },
  });
  if (!values.export || !values.data) {
    console.error("Usage: APEX_SECRETS_KEY=… node import.ts --export <export.gz> --data <new folder> [--files <folder>]");
    process.exit(2);
  }
  const file = createReadStream(values.export);
  const source = values.export.endsWith(".gz") ? file.pipe(createGunzip()) : file;
  file.on("error", (err) => source.destroy(err));
  try {
    console.log(await importApexAgent({ source, data: values.data, files: values.files }));
  } catch (err) {
    console.error(`Nothing was imported. ${(err as Error).message}`);
    process.exit(1);
  }
}
