const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * Promotion application ids whose finished contact resolution may run once more, to collect the observations that did
 * not exist when it ran. Comma-separated, empty by default; anything that is not a UUID is ignored.
 */
export function readBacklinkContactEvidenceRefreshIds(env: Readonly<Record<string, string | undefined>> = process.env): ReadonlySet<string> {
  return new Set((env.BACKLINK_CONTACT_EVIDENCE_REFRESH_APPLICATION_IDS ?? "").split(",").map((v) => v.trim().toLowerCase()).filter((v) => UUID.test(v)));
}
