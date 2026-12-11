import { NextRequest, NextResponse } from "next/server";

import {
  createBacklinkAutonomyProductionDependencies,
  runBacklinkAutonomyProductionTick,
  type BacklinkAutonomyProductionDependencies,
} from "@/lib/automation/backlink-autonomy-production-composition";
import { readBacklinkAutonomyRuntimeConfig } from "@/lib/automation/backlink-autonomy-runtime-config";
import { hasValidBacklinkN8nCronAuthorization } from "@/lib/automation/backlink-n8n-cron-authorization";
import { BacklinkRepositoryError } from "@/lib/backlinks/repositories/errors";

/** The dedicated PostgreSQL logins need Node sockets (not the Edge runtime). */
export const runtime = "nodejs";

type CronDependencies = {
  cronSecret: () => string;
  n8nCronSecret?: () => string;
  runtimeConfig: typeof readBacklinkAutonomyRuntimeConfig;
  createProductionDependencies: () => BacklinkAutonomyProductionDependencies;
  runTick: typeof runBacklinkAutonomyProductionTick;
  now: () => string;
};

function unauthorizedResponse() {
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

/** A generic `Error.name` is attacker- or data-influenced in principle (any thrown object can set it); never log it unchecked. */
const KNOWN_GENERIC_ERROR_TYPES = new Set<string>([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
]);

function normalizeGenericErrorType(name: string): string {
  return KNOWN_GENERIC_ERROR_TYPES.has(name) ? name : "UnrecognizedErrorType";
}

/** Never logs `error.message`: a raw message may carry a query value, a URL, or other unbounded detail. */
function describeCronError(error: unknown): { errorType: string; errorCode: string } {
  if (error instanceof BacklinkRepositoryError) {
    return { errorType: error.name, errorCode: error.code };
  }
  if (error instanceof Error) {
    return { errorType: normalizeGenericErrorType(error.name), errorCode: "UNKNOWN" };
  }
  return { errorType: "non_error", errorCode: "UNKNOWN" };
}

/** The only production entrypoint: fixed bounds are owned by the composition, never request input. */
export function createBacklinkAutonomyCronHandler(deps: CronDependencies) {
  return async function GET(request: NextRequest) {
    const authorization = request.headers.get("authorization");
    const secret = deps.cronSecret();
    const isLegacyAuthorized = secret.length > 0 && authorization === `Bearer ${secret}`;
    const isN8nAuthorized = await hasValidBacklinkN8nCronAuthorization(authorization, {
      NORIXO_N8N_CRON_SECRET: deps.n8nCronSecret?.() ?? "",
    });
    if (!isLegacyAuthorized && !isN8nAuthorized) {
      return unauthorizedResponse();
    }

    // This must precede composition construction: global OFF has no business reads, claims, or writes.
    if (deps.runtimeConfig().autonomyEnabled !== true) {
      return NextResponse.json({ disposition: "disabled", reason: "BACKLINK_AUTONOMY_DISABLED" });
    }

    try {
      const result = await deps.runTick(deps.createProductionDependencies(), {
        at: deps.now(),
        workerId: "norixo-backlink-autonomy-cron",
      });
      if (result.disposition === "completed" && result.runsFailed > 0) {
        // Status stays 200: most runs still completed. This line is what makes a
        // degraded tick operationally visible to log-based monitoring, not just
        // to a caller that happens to inspect the JSON body.
        console.warn("[automation/backlinks/autonomy/cron] degraded tick", {
          runsFailed: result.runsFailed,
          runFailures: result.runFailures,
        });
      }
      const step = result.disposition === "completed" ? result.autoContact : undefined;
      if (step != null && (step.unavailable != null || step.stepFailed || step.closeFailed || step.deadlineReached || step.workspaces.truncated
        || step.workspaces.failed > 0 || step.selection.selectionErrors > 0 || (step.selection.technicalDeferrals?.total ?? 0) > 0 || step.resume.errors > 0 || step.continuation.workspacesFailed > 0
        || step.continuation.preTokenErrors > 0 || step.continuation.reportErrors > 0 || step.continuation.tokenAnomalies > 0 || step.continuation.circuitBreakerTrips > 0
        || (step.durable != null && (step.durable.lease.lost > 0 || step.durable.lease.renewErrors > 0 || step.durable.lease.unavailable > 0 || step.durable.cursor.commitErrors > 0
          || step.durable.deferrals.writeErrors > 0 || step.durable.deferrals.escalated > 0 || step.durable.recovery.errors > 0 || step.durable.recovery.orphans > 0 || step.durable.recovery.actorMissing > 0 || Object.keys(step.durable.persistenceErrors).length > 0 || step.durable.originUnproven > 0)))) {
        // aggregate counters and constant codes only: no identifier, address, token or message
        console.warn("[automation/backlinks/autonomy/cron] automatic contact step anomalies", {
          unavailable: step.unavailable, stepFailed: step.stepFailed, closeFailed: step.closeFailed, deadlineReached: step.deadlineReached,
          workspacesTruncated: step.workspaces.truncated, workspacesFailed: step.workspaces.failed, selectionErrors: step.selection.selectionErrors, technicalDeferrals: step.selection.technicalDeferrals,
          resumeErrors: step.resume.errors, continuationWorkspacesFailed: step.continuation.workspacesFailed, preTokenErrors: step.continuation.preTokenErrors,
          reportErrors: step.continuation.reportErrors, tokenAnomalies: step.continuation.tokenAnomalies, circuitBreakerTrips: step.continuation.circuitBreakerTrips,
          ...(step.durable == null ? {} : { leaseLost: step.durable.lease.lost, leaseRenewErrors: step.durable.lease.renewErrors, leaseUnavailable: step.durable.lease.unavailable, cursorCommitErrors: step.durable.cursor.commitErrors,
            deferralWriteErrors: step.durable.deferrals.writeErrors, recoveryErrors: step.durable.recovery.errors, recoveryOrphans: step.durable.recovery.orphans, recoveryActorMissing: step.durable.recovery.actorMissing, deferralsEscalated: step.durable.deferrals.escalated, persistenceErrors: step.durable.persistenceErrors, originUnproven: step.durable.originUnproven }),
        });
      }
      return NextResponse.json(result);
    } catch (error) {
      console.error("[automation/backlinks/autonomy/cron] request failed", describeCronError(error));
      return NextResponse.json({ error: "Unable to run backlink autonomy cron" }, { status: 500 });
    }
  };
}

export const GET = createBacklinkAutonomyCronHandler({
  cronSecret: () => process.env.CRON_SECRET ?? "",
  n8nCronSecret: () => process.env.NORIXO_N8N_CRON_SECRET ?? "",
  runtimeConfig: readBacklinkAutonomyRuntimeConfig,
  createProductionDependencies: createBacklinkAutonomyProductionDependencies,
  runTick: runBacklinkAutonomyProductionTick,
  now: () => new Date().toISOString(),
});
