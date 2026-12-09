/** Independent opt-in. This flag does not authorize validation or sending. */
export function isBacklinkAutoContactSelectionEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env.BACKLINK_AUTO_CONTACT_SELECTION_ENABLED === "true";
}

/**
 * Independent opt-in of the automatic continuation after an undeliverable selection (OD-3), closed by default. Neither
 * flag implies the other. This flag does not authorize validation or sending.
 */
export function isBacklinkAutoContactContinuationEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env.BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED === "true";
}
