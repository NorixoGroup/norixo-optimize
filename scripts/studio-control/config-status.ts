import { resolveControlRuntime } from "../../lib/studio-control/runtime";

// Offline diagnostic: never prints endpoint, project IDs or credentials.
const config = resolveControlRuntime(process.env, async () => {
    throw new Error("offline_configuration_check");
});
console.log(JSON.stringify({ configuration: config.status, networkChecked: false }));
process.exitCode = config.status === "configured" ? 0 : 2;
