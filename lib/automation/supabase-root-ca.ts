import { X509Certificate, createHash } from "node:crypto";
import { rootCertificates } from "node:tls";

/**
 * Supabase Root 2021 CA (public certificate, no secret). Embedded as source so that it is part of every Vercel
 * serverless bundle: no filesystem path, environment variable or NODE_EXTRA_CA_CERTS is needed at runtime.
 *
 * Provenance: byte-identical (SHA-256 fingerprint below) to the file published by Supabase,
 * https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt
 * (documented at https://supabase.com/docs/guides/platform/ssl-enforcement), and to the copy that validated the
 * production connection with psql. Renewal procedure: docs/auto-contact-postgres-tls-ca.md.
 */
export const SUPABASE_ROOT_CA_2021_SHA256 =
  "80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA";
export const SUPABASE_ROOT_CA_2021_NOT_AFTER = "2031-04-26T10:56:53.000Z";

export const SUPABASE_ROOT_CA_2021_PEM =
  "-----BEGIN CERTIFICATE-----\n" +
  "MIIDxDCCAqygAwIBAgIUbLxMod62P2ktCiAkxnKJwtE9VPYwDQYJKoZIhvcNAQEL\n" +
  "BQAwazELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5l\n" +
  "dyBDYXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJh\n" +
  "c2UgUm9vdCAyMDIxIENBMB4XDTIxMDQyODEwNTY1M1oXDTMxMDQyNjEwNTY1M1ow\n" +
  "azELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5ldyBD\n" +
  "YXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJhc2Ug\n" +
  "Um9vdCAyMDIxIENBMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqQXW\n" +
  "QyHOB+qR2GJobCq/CBmQ40G0oDmCC3mzVnn8sv4XNeWtE5XcEL0uVih7Jo4Dkx1Q\n" +
  "DmGHBH1zDfgs2qXiLb6xpw/CKQPypZW1JssOTMIfQppNQ87K75Ya0p25Y3ePS2t2\n" +
  "GtvHxNjUV6kjOZjEn2yWEcBdpOVCUYBVFBNMB4YBHkNRDa/+S4uywAoaTWnCJLUi\n" +
  "cvTlHmMw6xSQQn1UfRQHk50DMCEJ7Cy1RxrZJrkXXRP3LqQL2ijJ6F4yMfh+Gyb4\n" +
  "O4XajoVj/+R4GwywKYrrS8PrSNtwxr5StlQO8zIQUSMiq26wM8mgELFlS/32Uclt\n" +
  "NaQ1xBRizkzpZct9DwIDAQABo2AwXjALBgNVHQ8EBAMCAQYwHQYDVR0OBBYEFKjX\n" +
  "uXY32CztkhImng4yJNUtaUYsMB8GA1UdIwQYMBaAFKjXuXY32CztkhImng4yJNUt\n" +
  "aUYsMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAB8spzNn+4VU\n" +
  "tVxbdMaX+39Z50sc7uATmus16jmmHjhIHz+l/9GlJ5KqAMOx26mPZgfzG7oneL2b\n" +
  "VW+WgYUkTT3XEPFWnTp2RJwQao8/tYPXWEJDc0WVQHrpmnWOFKU/d3MqBgBm5y+6\n" +
  "jB81TU/RG2rVerPDWP+1MMcNNy0491CTL5XQZ7JfDJJ9CCmXSdtTl4uUQnSuv/Qx\n" +
  "Cea13BX2ZgJc7Au30vihLhub52De4P/4gonKsNHYdbWjg7OWKwNv/zitGDVDB9Y2\n" +
  "CMTyZKG3XEu5Ghl1LEnI3QmEKsqaCLv12BnVjbkSeZsMnevJPs1Ye6TjjJwdik5P\n" +
  "o/bKiIz+Fq8=\n" +
  "-----END CERTIFICATE-----\n";

let trusted: string[] | null = null;

/**
 * Trust list for the PostgreSQL TLS connection: Node's bundled public roots plus the Supabase root.
 * Fails closed (constant message, no certificate content) if the embedded certificate is not exactly the
 * expected one. Verification of the server chain and host name is still done by Node (rejectUnauthorized: true).
 */
export function supabaseTlsTrustedCertificates(): string[] {
  if (trusted) return trusted;
  let ok = false;
  try {
    const cert = new X509Certificate(SUPABASE_ROOT_CA_2021_PEM);
    const digest = createHash("sha256").update(cert.raw).digest("hex").toUpperCase().match(/../g)!.join(":");
    ok = cert.ca && digest === SUPABASE_ROOT_CA_2021_SHA256 && cert.fingerprint256 === SUPABASE_ROOT_CA_2021_SHA256;
  } catch {
    ok = false;
  }
  if (!ok) throw new Error("AUTO_CONTACT_PG_CA_INVALID");
  trusted = [...rootCertificates, SUPABASE_ROOT_CA_2021_PEM];
  return trusted;
}
