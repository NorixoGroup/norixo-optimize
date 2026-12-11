import { Pool, type PoolConfig } from "pg";
import { supabaseTlsTrustedCertificates } from "./supabase-root-ca";

/**
 * Dedicated server-side PostgreSQL access for the automatic contact selection (AUTO-CONTACT-ALT-01-C-02-B-02).
 *
 * The writer RPCs and the evaluator RPC authorize on `session_user`: each side needs a real connection with its own
 * login. There is no SET ROLE, no service_role fallback and no shared connection string. Nothing connects until the
 * first transaction. Errors carry constant codes only: never a connection string, a password, a token, an address or
 * a raw server message. This module logs nothing.
 */

export const AUTO_CONTACT_WRITER_ROLE = "norixo_auto_contact_selection_writer";
export const AUTO_CONTACT_EVALUATOR_ROLE = "norixo_contact_selection_evaluator";
export const AUTO_CONTACT_WRITER_DATABASE_URL_ENV = "BACKLINK_AUTO_CONTACT_WRITER_DATABASE_URL";
export const AUTO_CONTACT_EVALUATOR_DATABASE_URL_ENV = "BACKLINK_AUTO_CONTACT_EVALUATOR_DATABASE_URL";

export const AUTO_CONTACT_CONNECTION_TIMEOUT_MS = 5_000;
export const AUTO_CONTACT_STATEMENT_TIMEOUT_MS = 20_000;
/** Client-side margin over the server statement timeout: bounds a silent network, never shortens the server's answer. */
const CLIENT_TIMEOUT_MARGIN_MS = 5_000;

type Login = { port: number; database: string; user: string };
/** `socket` is reachable only through explicit code (disposable tests): the environment reader never produces it. */
export type AutoContactPostgresTarget =
  | (Login & { kind: "tls"; host: string; password: string })
  | (Login & { kind: "socket"; directory: string });

export type AutoContactPostgresConfig = { writer: AutoContactPostgresTarget; evaluator: AutoContactPostgresTarget };

export type AutoContactPostgresDisabledReason =
  | "WRITER_URL_MISSING" | "WRITER_URL_MASKED" | "WRITER_URL_INVALID" | "WRITER_TLS_UNSAFE" | "WRITER_LOGIN_FORBIDDEN"
  | "EVALUATOR_URL_MISSING" | "EVALUATOR_URL_MASKED" | "EVALUATOR_URL_INVALID" | "EVALUATOR_TLS_UNSAFE" | "EVALUATOR_LOGIN_FORBIDDEN"
  | "IDENTITIES_IDENTICAL";

export type AutoContactPostgresConfigResult =
  | { status: "enabled"; config: AutoContactPostgresConfig }
  | { status: "disabled"; reason: AutoContactPostgresDisabledReason };

const MASKS = ["[SENSITIVE]", "[REDACTED]", "[YOUR-PASSWORD]"];
const FORBIDDEN_LOGINS = new Set(["service_role", "postgres", "supabase_admin", "authenticator", "anon", "authenticated"]);
/** Every accepted value results in FULL certificate and host verification. */
const ACCEPTED_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);

type TargetProblem = "URL_MISSING" | "URL_MASKED" | "URL_INVALID" | "TLS_UNSAFE" | "LOGIN_FORBIDDEN";

function parseTarget(value: string | undefined): AutoContactPostgresTarget | TargetProblem {
  if (value == null || value.trim() === "") return "URL_MISSING";
  if (MASKS.some((mask) => value.includes(mask)) || /^\*+$/.test(value)) return "URL_MASKED";
  let url: URL;
  let user: string;
  let password: string;
  let database: string;
  try {
    url = new URL(value);
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return "URL_INVALID";
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") return "URL_INVALID";
  // "%" and "/" would let an encoded Unix socket path bypass TLS
  if (!url.hostname || /[%/]/.test(url.hostname) || !user || !password || !database || database.includes("/") || url.hash) return "URL_INVALID";
  if (/^\*+$/.test(password) || MASKS.includes(password)) return "URL_MASKED";
  for (const [key, mode] of url.searchParams) {
    if (key !== "sslmode") return "URL_INVALID";
    if (!ACCEPTED_SSL_MODES.has(mode)) return "TLS_UNSAFE";
  }
  // pooler logins are written "role.project": the part before the first dot names the role
  if (FORBIDDEN_LOGINS.has(user.split(".")[0]!)) return "LOGIN_FORBIDDEN";
  const port = url.port === "" ? 5432 : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return "URL_INVALID";
  return { kind: "tls", host: url.hostname.replace(/^\[|\]$/g, ""), port, database, user, password };
}

/** Server environment only. Any doubt disables the automatic step; the reason is a constant code without any value. */
export function readAutoContactPostgresConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AutoContactPostgresConfigResult {
  const writer = parseTarget(env[AUTO_CONTACT_WRITER_DATABASE_URL_ENV]);
  if (typeof writer === "string") return { status: "disabled", reason: `WRITER_${writer}` };
  const evaluator = parseTarget(env[AUTO_CONTACT_EVALUATOR_DATABASE_URL_ENV]);
  if (typeof evaluator === "string") return { status: "disabled", reason: `EVALUATOR_${evaluator}` };
  if (writer.user === evaluator.user) return { status: "disabled", reason: "IDENTITIES_IDENTICAL" };
  return { status: "enabled", config: { writer, evaluator } };
}

export type AutoContactPostgresErrorCode =
  | "AUTO_CONTACT_PG_CLOSED"
  | "AUTO_CONTACT_PG_INVALID_OPTIONS"
  | "AUTO_CONTACT_PG_CONNECTION_FAILED"
  | "AUTO_CONTACT_PG_IDENTITY_MISMATCH"
  | "AUTO_CONTACT_PG_QUERY_FAILED"
  | "AUTO_CONTACT_PG_COMMIT_FAILED"
  | "AUTO_CONTACT_PG_TRANSACTION_ABORTED"
  | "AUTO_CONTACT_PG_CONTRACT_VIOLATION"
  | "AUTO_CONTACT_PG_UNEXPECTED";

export class AutoContactPostgresError extends Error {
  readonly code: AutoContactPostgresErrorCode;
  readonly sqlState: string | null;
  /** The constant code raised by the SQL function (for example AUTO_CONTACT_RESUME_CHAIN_INVALID), never free text. */
  readonly databaseCode: string | null;
  /** "unknown": COMMIT was sent and its outcome was not proven; the effect may or may not be durable. */
  readonly commitOutcome: "not_committed" | "unknown";
  constructor(code: AutoContactPostgresErrorCode, detail: { sqlState?: string | null; databaseCode?: string | null; commitOutcome?: "not_committed" | "unknown" } = {}) {
    super(code);
    this.name = "AutoContactPostgresError";
    this.code = code;
    this.sqlState = detail.sqlState ?? null;
    this.databaseCode = detail.databaseCode ?? null;
    this.commitOutcome = detail.commitOutcome ?? "not_committed";
  }
}

/** Only SQLSTATE and an upper-case constant prefix survive; the original error is dropped, not chained. */
function sanitize(code: AutoContactPostgresErrorCode, error: unknown, commitOutcome: "not_committed" | "unknown" = "not_committed"): AutoContactPostgresError {
  const raw = (error ?? {}) as { code?: unknown; severity?: unknown; message?: unknown };
  const fromServer = typeof raw.severity === "string" && typeof raw.code === "string" && /^[0-9A-Z]{5}$/.test(raw.code);
  const constant = fromServer && typeof raw.message === "string" ? /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?=$|:)/.exec(raw.message)?.[1] ?? null : null;
  return new AutoContactPostgresError(code, { sqlState: fromServer ? (raw.code as string) : null, databaseCode: constant, commitOutcome });
}

export type AutoContactQuery = (text: string, values?: readonly unknown[]) => Promise<readonly Record<string, unknown>[]>;
/** One complete `read committed` transaction on one dedicated login. COMMIT has happened when the promise resolves. */
export type AutoContactTransaction = <T>(work: (query: AutoContactQuery) => Promise<T>) => Promise<T>;

export type AutoContactPostgres = { writer: AutoContactTransaction; evaluator: AutoContactTransaction; close: () => Promise<void> };

export type AutoContactPoolClient = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; command?: string }>;
  release: (destroy?: boolean) => void;
  on: (event: "error", listener: () => void) => unknown;
};
export type AutoContactPool = {
  connect: () => Promise<AutoContactPoolClient>;
  end: () => Promise<void>;
  on: (event: "error", listener: () => void) => unknown;
};

export type AutoContactPostgresOptions = {
  statementTimeoutMs?: number;
  connectionTimeoutMs?: number;
  /** Test seam; production uses `pg.Pool`. */
  createPool?: (config: PoolConfig) => AutoContactPool;
};

function bounded(value: number, maximum: number): number {
  if (!Number.isInteger(value) || value < 100 || value > maximum) throw new AutoContactPostgresError("AUTO_CONTACT_PG_INVALID_OPTIONS");
  return value;
}

function poolConfig(target: AutoContactPostgresTarget, role: string, connectionTimeoutMs: number, statementTimeoutMs: number): PoolConfig {
  // Every connection field is set explicitly: no PG* variable, URL parameter or password file can redirect or weaken it.
  // The password is a function so that it is not a readable property of the pool configuration.
  const password = target.kind === "tls" ? target.password : "";
  return {
    host: target.kind === "tls" ? target.host : target.directory,
    port: target.port,
    database: target.database,
    user: target.user,
    password: async () => password,
    // Full verification: chain against the public roots plus the embedded Supabase root, and the host name (Node default
    // checkServerIdentity). No other option can weaken it.
    ssl: target.kind === "tls" ? { rejectUnauthorized: true, ca: supabaseTlsTrustedCertificates() } : false,
    application_name: role,
    max: 1,
    connectionTimeoutMillis: connectionTimeoutMs,
    idleTimeoutMillis: 10_000,
    query_timeout: statementTimeoutMs + CLIENT_TIMEOUT_MARGIN_MS,
    allowExitOnIdle: true,
  };
}

function dedicatedLogin(target: AutoContactPostgresTarget, role: string, options: Required<Omit<AutoContactPostgresOptions, "createPool">> & Pick<AutoContactPostgresOptions, "createPool">) {
  if (target.kind === "socket" && !target.directory.startsWith("/")) throw new AutoContactPostgresError("AUTO_CONTACT_PG_INVALID_OPTIONS");
  if (target.kind === "tls" && (!target.host || /[%/]/.test(target.host) || !target.password)) throw new AutoContactPostgresError("AUTO_CONTACT_PG_INVALID_OPTIONS");
  let config: PoolConfig;
  try {
    config = poolConfig(target, role, options.connectionTimeoutMs, options.statementTimeoutMs);
  } catch {
    // The embedded CA failed its integrity check: fail closed with a constant code, never fall back to weaker TLS.
    throw new AutoContactPostgresError("AUTO_CONTACT_PG_INVALID_OPTIONS");
  }
  const verified = new WeakSet<AutoContactPoolClient>();
  const watched = new WeakSet<AutoContactPoolClient>();
  let pool: AutoContactPool | null = null;
  let closing: Promise<void> | null = null;

  /** The session must BE the dedicated login (not become it), and that login must hold no administrative power. */
  async function verifyIdentity(client: AutoContactPoolClient) {
    let row: Record<string, unknown> | undefined;
    try {
      row = (await client.query(
        "select session_user::text as session_identity, current_user::text as current_identity, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb, r.rolreplication from pg_catalog.pg_roles r where r.rolname = session_user",
      )).rows[0];
    } catch (error) {
      throw sanitize("AUTO_CONTACT_PG_CONNECTION_FAILED", error);
    }
    if (row == null || row.session_identity !== role || row.current_identity !== role
      || [row.rolsuper, row.rolbypassrls, row.rolcreaterole, row.rolcreatedb, row.rolreplication].some((power) => power !== false)) {
      throw new AutoContactPostgresError("AUTO_CONTACT_PG_IDENTITY_MISMATCH");
    }
  }

  const transaction: AutoContactTransaction = async <T>(work: (query: AutoContactQuery) => Promise<T>): Promise<T> => {
    if (closing != null) throw new AutoContactPostgresError("AUTO_CONTACT_PG_CLOSED");
    let client: AutoContactPoolClient;
    try {
      if (pool == null) {
        pool = options.createPool ? options.createPool(config) : (new Pool(config) as unknown as AutoContactPool);
        pool.on("error", () => { /* an idle connection died: the pool discards it; the next transaction reconnects */ });
      }
      client = await pool.connect();
    } catch (error) {
      throw sanitize("AUTO_CONTACT_PG_CONNECTION_FAILED", error);
    }
    let destroy = false;
    let open = false;
    let live = true;
    const query: AutoContactQuery = async (text, values = []) => {
      if (!live) throw new AutoContactPostgresError("AUTO_CONTACT_PG_CLOSED");
      try {
        return (await client.query(text, [...values])).rows;
      } catch (error) {
        throw sanitize("AUTO_CONTACT_PG_QUERY_FAILED", error);
      }
    };
    try {
      if (!watched.has(client)) { client.on("error", () => { /* surfaced by the pending or next query */ }); watched.add(client); }
      if (!verified.has(client)) { await verifyIdentity(client); verified.add(client); }
      open = true;
      await query("begin isolation level read committed");
      await query("select pg_catalog.set_config('statement_timeout', $1, true), pg_catalog.set_config('idle_in_transaction_session_timeout', $1, true)", [String(options.statementTimeoutMs)]);
      const result = await work(query);
      live = false;
      let command: string | undefined;
      try {
        command = (await client.query("commit")).command;
      } catch (error) {
        destroy = true;
        open = false;
        throw sanitize("AUTO_CONTACT_PG_COMMIT_FAILED", error, "unknown");
      }
      open = false;
      // PostgreSQL answers ROLLBACK, without error, to the COMMIT of a failed transaction
      if (command !== "COMMIT") throw new AutoContactPostgresError("AUTO_CONTACT_PG_TRANSACTION_ABORTED");
      return result;
    } catch (error) {
      live = false;
      const failure = error instanceof AutoContactPostgresError ? error : new AutoContactPostgresError("AUTO_CONTACT_PG_UNEXPECTED");
      if (failure.code === "AUTO_CONTACT_PG_IDENTITY_MISMATCH" || failure.code === "AUTO_CONTACT_PG_CONNECTION_FAILED") destroy = true;
      // without a server answer the connection state is unknown: drop it, the server rolls back
      if (failure.code === "AUTO_CONTACT_PG_QUERY_FAILED" && failure.sqlState == null) destroy = true;
      if (open && !destroy) {
        try { await client.query("rollback"); } catch { destroy = true; }
      }
      throw failure;
    } finally {
      client.release(destroy);
    }
  };

  const close = () => {
    closing ??= (async () => {
      try { await pool?.end(); } catch { throw new AutoContactPostgresError("AUTO_CONTACT_PG_UNEXPECTED"); }
    })();
    return closing;
  };
  return { transaction, close };
}

/** Lazy: no pool and no connection exist before the first transaction. The returned object exposes no configuration. */
export function createAutoContactPostgres(config: AutoContactPostgresConfig, options: AutoContactPostgresOptions = {}): AutoContactPostgres {
  if (config.writer.user === config.evaluator.user) throw new AutoContactPostgresError("AUTO_CONTACT_PG_INVALID_OPTIONS");
  const settings = {
    statementTimeoutMs: bounded(options.statementTimeoutMs ?? AUTO_CONTACT_STATEMENT_TIMEOUT_MS, 60_000),
    connectionTimeoutMs: bounded(options.connectionTimeoutMs ?? AUTO_CONTACT_CONNECTION_TIMEOUT_MS, 30_000),
    createPool: options.createPool,
  };
  const writer = dedicatedLogin(config.writer, AUTO_CONTACT_WRITER_ROLE, settings);
  const evaluator = dedicatedLogin(config.evaluator, AUTO_CONTACT_EVALUATOR_ROLE, settings);
  return {
    writer: writer.transaction,
    evaluator: evaluator.transaction,
    close: async () => {
      const outcomes = await Promise.allSettled([writer.close(), evaluator.close()]);
      if (outcomes.some((outcome) => outcome.status === "rejected")) throw new AutoContactPostgresError("AUTO_CONTACT_PG_UNEXPECTED");
    },
  };
}

/* The observation producer is a third, independent dedicated login: contact resolution writes with it, nothing else. */
export const CONTACT_OBSERVATION_PRODUCER_ROLE = "norixo_contact_observation_producer";
export const CONTACT_OBSERVATION_DATABASE_URL_ENV = "BACKLINK_CONTACT_OBSERVATION_DATABASE_URL";

export type ContactObservationPostgresConfigResult =
  | { status: "enabled"; target: AutoContactPostgresTarget }
  | { status: "disabled"; reason: `PRODUCER_${TargetProblem}` };

export function readContactObservationPostgresConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ContactObservationPostgresConfigResult {
  const target = parseTarget(env[CONTACT_OBSERVATION_DATABASE_URL_ENV]);
  return typeof target === "string" ? { status: "disabled", reason: `PRODUCER_${target}` } : { status: "enabled", target };
}

export function createContactObservationPostgres(
  target: AutoContactPostgresTarget, options: AutoContactPostgresOptions = {},
): { transaction: AutoContactTransaction; close: () => Promise<void> } {
  return dedicatedLogin(target, CONTACT_OBSERVATION_PRODUCER_ROLE, {
    statementTimeoutMs: bounded(options.statementTimeoutMs ?? AUTO_CONTACT_STATEMENT_TIMEOUT_MS, 60_000),
    connectionTimeoutMs: bounded(options.connectionTimeoutMs ?? AUTO_CONTACT_CONNECTION_TIMEOUT_MS, 30_000),
    createPool: options.createPool,
  });
}
