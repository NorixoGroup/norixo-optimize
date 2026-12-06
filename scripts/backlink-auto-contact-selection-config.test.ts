import assert from "node:assert/strict";
import { isBacklinkAutoContactSelectionEnabled } from "../lib/automation/backlink-auto-contact-selection-config";

assert.equal(isBacklinkAutoContactSelectionEnabled({}), false);
for (const value of ["false", "TRUE", " true", "true ", "1", ""]) {
  assert.equal(isBacklinkAutoContactSelectionEnabled({ BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: value }), false);
}
assert.equal(isBacklinkAutoContactSelectionEnabled({ BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: "true" }), true);
console.log("auto contact selection config: PASS");
