import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readCanonicalContactEligibility, type CanonicalEligibilityClient } from "../lib/backlinks/services/contactSelectionCanonicalExclusions";
const socket = process.env.TEST_PG_SOCKET;
if (!socket?.startsWith("/private/tmp/norixo-eligibility.") || process.env.TEST_PG_PORT !== "55432") throw new Error("DISPOSABLE_DATABASE_REQUIRED");
const psql = "/usr/local/opt/postgresql@16/bin/psql";
const ids = { workspaceId: "00000000-0000-4000-8000-000000000001", contactId: "30000000-0000-4000-8000-000000000001", opportunityId: "20000000-0000-4000-8000-000000000001" };
const db: CanonicalEligibilityClient = { rpc: async (_name, a) => {
  try {
    const out = execFileSync(psql, ["-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", "55432", "-U", "norixo_contact_eligibility_reader", "-d", "postgres", "-c", `select public.read_backlink_contact_selection_eligibility('${a.p_workspace}'::uuid,'${a.p_contact}'::uuid,'${a.p_opportunity}'::uuid)`], { encoding: "utf8" });
    return { data: JSON.parse(out), error: null };
  } catch { return { data: null, error: "failed" }; }
} };
async function main() {
  assert.equal((await readCanonicalContactEligibility(db, ids)).status, "ELIGIBLE");
  assert.equal((await readCanonicalContactEligibility({ rpc: async () => { throw new Error("unavailable"); } }, ids)).status, "UNKNOWN");
  assert.equal((await readCanonicalContactEligibility({ rpc: async () => ({ data: null, error: "unavailable" }) }, ids)).status, "UNKNOWN");
  console.log("PASS TypeScript reader PostgreSQL ELIGIBLE and unavailable UNKNOWN");
}
void main();
