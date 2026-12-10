# Auto-contact PostgreSQL: TLS trust anchor

`lib/automation/backlink-auto-contact-postgres.ts` connects to Supabase with `rejectUnauthorized: true`, Node's default
host name check, and a trust list made of Node's public roots plus the **Supabase Root 2021 CA** embedded in
`lib/automation/supabase-root-ca.ts` (public certificate, no secret). It is compiled into the serverless bundle:
no file path, `NODE_EXTRA_CA_CERTS` or Vercel variable is involved. The connector fails closed
(`AUTO_CONTACT_PG_INVALID_OPTIONS`) if the embedded PEM does not match the pinned SHA-256 fingerprint.

Current certificate: CN=Supabase Root 2021 CA, valid 2021-04-28 to 2031-04-26,
SHA-256 `80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA`.
Source: https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt

## Renewal (when Supabase rotates its CA, or ~6 months before 2031-04-26)
`scripts/backlink-auto-contact-postgres-tls.test.ts` fails when fewer than 180 days remain.
1. Download the new CA from the Supabase dashboard (Database > Settings > SSL) or the Supabase docs link, never from a third party.
2. `openssl x509 -in new-ca.crt -noout -subject -dates -fingerprint -sha256` and compare with the dashboard/docs.
3. Replace `SUPABASE_ROOT_CA_2021_PEM`, `..._SHA256` and `..._NOT_AFTER`; rename constants if the CA name changes.
   Keep the OLD certificate in the list during the rotation window (add a second constant to `trusted`).
4. Run `tsx scripts/backlink-auto-contact-postgres-tls.test.ts`, then the owner live check
   `tsx scripts/auto-contact-postgres-live-check.ts` (hidden prompts), then deploy.
Never commit a private key, password or connection URL.
