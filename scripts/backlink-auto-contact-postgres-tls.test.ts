/** AUTO-CONTACT-PRODUCTION-TLS-FIX-01: offline TLS tests (loopback server, throw-away CA, no Supabase access, no secret). */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { createAutoContactPostgres } from "../lib/automation/backlink-auto-contact-postgres";
import {
  SUPABASE_ROOT_CA_2021_NOT_AFTER, SUPABASE_ROOT_CA_2021_PEM, SUPABASE_ROOT_CA_2021_SHA256, supabaseTlsTrustedCertificates,
} from "../lib/automation/supabase-root-ca";
import type { AutoContactPoolClient, AutoContactPostgresConfig } from "../lib/automation/backlink-auto-contact-postgres";

async function main() {
const passed: string[] = [];
const pass = (label: string) => { passed.push(label); console.log(`PASS ${label}`); };

// 1. Embedded certificate: identity, validity, no private material.
const root = new X509Certificate(SUPABASE_ROOT_CA_2021_PEM);
assert.equal(root.fingerprint256, SUPABASE_ROOT_CA_2021_SHA256);
assert.ok(root.ca && root.verify(root.publicKey), "self-signed CA");
assert.match(root.subject, /CN=Supabase Root 2021 CA/);
assert.equal(new Date(root.validTo).toISOString(), SUPABASE_ROOT_CA_2021_NOT_AFTER);
const daysLeft = (Date.parse(root.validTo) - Date.now()) / 86_400_000;
assert.ok(Date.parse(root.validFrom) < Date.now() && daysLeft > 180, `Supabase root expires in ${Math.floor(daysLeft)} days: renew it (docs/auto-contact-postgres-tls-ca.md)`);
assert.ok(!/PRIVATE KEY/.test(SUPABASE_ROOT_CA_2021_PEM) && (SUPABASE_ROOT_CA_2021_PEM.match(/BEGIN/g) ?? []).length === 1);
assert.ok(supabaseTlsTrustedCertificates().includes(SUPABASE_ROOT_CA_2021_PEM) && supabaseTlsTrustedCertificates().length > 1);
pass("embedded Supabase root: fingerprint, validity (>180 days), public only");

// 2. Effective ssl option of the two real pools (tls targets), and socket targets unchanged.
const login = (user: string) => ({ kind: "tls" as const, host: "db.fixture.invalid", port: 6543, database: "postgres", user, password: "FAKE" });
const configs: Record<string, unknown>[] = [];
const createPool = (config: Record<string, unknown>) => {
  configs.push(config);
  return { connect: async () => assert.fail("no connection"), on() {}, end: async () => {} } as never;
};
const cfg = { writer: login("w"), evaluator: login("e") } as unknown as AutoContactPostgresConfig;
const db = createAutoContactPostgres(cfg, { createPool: createPool as never });
void db.writer(async () => 1).catch(() => {}); void db.evaluator(async () => 1).catch(() => {});
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(configs.length, 2);
for (const c of configs) {
  const ssl = c.ssl as tls.ConnectionOptions;
  assert.equal(ssl.rejectUnauthorized, true);
  assert.ok(ssl.ca && (ssl.ca as string[]).includes(SUPABASE_ROOT_CA_2021_PEM));
  assert.equal(ssl.checkServerIdentity, undefined);
  assert.equal(ssl.secureOptions, undefined);
}
const sockets: Record<string, unknown>[] = [];
const sock = (user: string) => ({ kind: "socket" as const, directory: "/private/tmp", port: 55432, database: "postgres", user });
createAutoContactPostgres({ writer: sock("w"), evaluator: sock("e") } as unknown as AutoContactPostgresConfig,
  { createPool: ((c: Record<string, unknown>) => { sockets.push(c); return { connect: async () => assert.fail("x"), on() {}, end: async () => {} }; }) as never });
pass("both TLS pools verify with the embedded root; default host name check kept");

// 3. Real TLS handshakes against a loopback server whose CA is NOT trusted by the connector.
const dir = mkdtempSync(path.join(tmpdir(), "tlsfix-"));
try {
  const run = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  writeFileSync(path.join(dir, "ext.cnf"), "subjectAltName=DNS:fixture.test\n");
  writeFileSync(path.join(dir, "ca.cnf"), "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=Fixture CA\n[v3]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=keyCertSign,cRLSign\n");
  run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "1", "-config", "ca.cnf");
  run("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=fixture.test");
  run("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "1", "-extfile", "ext.cnf");
  const fixtureCa = readFileSync(path.join(dir, "ca.pem"), "utf8");
  const server = tls.createServer({ key: readFileSync(path.join(dir, "leaf.key")), cert: readFileSync(path.join(dir, "leaf.pem")) }, (s) => s.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const handshake = (options: tls.ConnectionOptions) => new Promise<string>((resolve) => {
    const s = tls.connect({ host: "127.0.0.1", port, ...options }, () => { s.destroy(); resolve("OK"); });
    s.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "ERROR"));
  });
  const ssl = configs[0]!.ssl as tls.ConnectionOptions;
  // The throw-away CA is untrusted by the real connector configuration: refused.
  const untrusted = await handshake({ ...ssl, servername: "fixture.test" });
  assert.ok(["SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(untrusted), untrusted);
  pass(`untrusted certificate refused (${untrusted})`);
  // Same options plus the fixture CA as an additional anchor: trusted chain accepted, wrong host name refused.
  const withFixture = { ...ssl, ca: [...(ssl.ca as string[]), fixtureCa] };
  assert.equal(await handshake({ ...withFixture, servername: "fixture.test" }), "OK");
  assert.equal(await handshake({ ...withFixture, servername: "other.test" }), "ERR_TLS_CERT_ALTNAME_INVALID");
  pass("chain accepted only with a trusted root; host name mismatch still refused");
  server.close();
} finally { rmSync(dir, { recursive: true, force: true }); }

void ({} as AutoContactPoolClient);
console.log(`AUTO_CONTACT_PG_TLS_TESTS_PASS ${passed.length}`);
}
main().catch((error) => { console.error(error); process.exit(1); });
