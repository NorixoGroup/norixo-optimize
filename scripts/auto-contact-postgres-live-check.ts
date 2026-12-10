/** Owner-run, read-only check of the two dedicated production logins through the REAL connector (embedded CA, full TLS).
 * Run from an interactive Terminal: the two connection URLs are typed hidden, never echoed, logged or written.
 * It only runs the connector's own identity verification (current_user/session_user/privileges) and `select 1`. */
import { createInterface } from "node:readline";
import {
  createAutoContactPostgres, readAutoContactPostgresConfig,
  AUTO_CONTACT_EVALUATOR_DATABASE_URL_ENV, AUTO_CONTACT_WRITER_DATABASE_URL_ENV, AutoContactPostgresError,
} from "../lib/automation/backlink-auto-contact-postgres";

function hidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) return reject(new Error("interactive terminal required"));
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void };
    process.stdout.write(prompt);
    out._writeToOutput = () => {};
    rl.question("", (answer) => { rl.close(); process.stdout.write("\n"); resolve(answer.trim()); });
  });
}

async function main() {
  const env = {
    [AUTO_CONTACT_WRITER_DATABASE_URL_ENV]: await hidden("Writer connection URL (hidden): "),
    [AUTO_CONTACT_EVALUATOR_DATABASE_URL_ENV]: await hidden("Evaluator connection URL (hidden): "),
  };
  const result = readAutoContactPostgresConfig(env);
  if (result.status !== "enabled") { console.log(`CONFIG_DISABLED ${result.reason}`); process.exitCode = 2; return; }
  const database = createAutoContactPostgres(result.config);
  try {
    for (const role of ["writer", "evaluator"] as const) {
      try {
        const rows = await database[role](async (query) => query("select 1 as ok"));
        console.log(`${role.toUpperCase()}_CONNECTED ${rows.length === 1 ? "identity_verified" : "unexpected"}`);
      } catch (error) {
        const e = error as AutoContactPostgresError;
        console.log(`${role.toUpperCase()}_FAILED ${e.code ?? "UNKNOWN"} sqlstate=${e.sqlState ?? "none"}`);
        process.exitCode = 1;
      }
    }
  } finally { await database.close(); }
  if (!process.exitCode) console.log("AUTO_CONTACT_PG_LIVE_CHECK_PASS");
}
main().catch(() => { console.log("LIVE_CHECK_ABORTED"); process.exit(2); });
