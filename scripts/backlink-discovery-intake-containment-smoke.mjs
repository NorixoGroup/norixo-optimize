// DISCOVERY containment, static guard (no database, no dependency): node scripts/backlink-discovery-intake-containment-smoke.mjs [migrationsDir]
// Fails when a migration other than the two reviewed ones touches record_backlink_discovery_intake_application or grants on all functions.
// Only lines that START with "--" are ignored: trailing and block comments are scanned too (a false positive asks for review; a smarter
// stripper can be fooled by comment markers inside strings).
// Limits: it cannot see SQL assembled at run time, role membership grants, or SQL outside the migrations directory; the PostgreSQL
// harness and containment-assert.sql check the resulting privileges.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] ?? "supabase/migrations";
const target = "record_backlink_discovery_intake_application";
// Reviewed files, pinned by content. A legitimate change (reopening after D-DISC-1 / D-DISC-2) adds an entry here in the same reviewed change.
const reviewed = {
  "20260810090000_add_backlink_discovery_intake_applications.sql": "a47192dd32553bcf5395e0b27416ad30c26db60147ff0ab127e083b48fedf284",
  "20261214210000_contain_backlink_discovery_intake_execute.sql": "c7085c986087f9227dea6c1eed2e1050b5b8d7d6cca87dd370e6263d8059e912",
};

const failures = [];
const names = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
for (const name of Object.keys(reviewed)) if (!names.includes(name)) failures.push(`${name}: reviewed migration is missing`);
const versions = names.map((name) => name.split("_")[0]);
for (const version of new Set(versions.filter((v, i) => versions.indexOf(v) !== i))) failures.push(`${version}: migration version used by more than one file`);
for (const name of names) {
  const text = readFileSync(join(dir, name), "utf8");
  if (name in reviewed) {
    if (createHash("sha256").update(text).digest("hex") !== reviewed[name]) failures.push(`${name}: reviewed migration was modified`);
    continue;
  }
  const code = text.replace(/^[ \t]*--[^\n]*$/gm, " ").toLowerCase();
  if (code.includes(target)) failures.push(`${name}: mentions ${target} (grant, recreation, drop or wrapper): security review required`);
  if (/\bgrant\b[^;]*\bon\s+all\s+(functions|routines)\s+in\s+schema\s+[^;]*\bpublic\b/.test(code)) failures.push(`${name}: grants on all functions of schema public`);
}

if (failures.length > 0) {
  console.error(`FAIL — discovery intake containment\n${failures.map((line) => `  ${line}`).join("\n")}`);
  process.exit(1);
}
console.log(`PASS — discovery intake containment static guard (${names.length} migrations)`);
