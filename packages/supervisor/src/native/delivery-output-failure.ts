import { RemoteInstanceError } from "@konteks/remote-common";
import type { RuntimeFailureFact } from "../runtime-failure-types.js";
import { diagnosticIdentifier, hasSyscall, NamedRefusal, refusalEvidence, reportedDiagnostic, type RefusalFacts } from "./named-refusal.js";

export { diagnosticIdentifier };

/**
 * Names for every refusal on the delivery-output path (10-30): seven attempts
 * each failed locally between authorization and Core's output client, and the
 * only trace was a bare `capture_unavailable` in a log nobody could read.
 * Identifiers only, never paths, file names or provider text.
 */

/** The Git call a capture refusal came from. */
export type OutputGitStep =
  | "rev_parse" | "baseline_commit" | "read_tree" | "ls_files" | "ls_files_stage" | "add" | "add_accepted" | "accepted_mode"
  | "write_tree" | "diff" | "ls_tree" | "cat_file" | "skip_worktree_list" | "hash_object" | "baseline_blob"
  | "graft_merge" | "graft_stage";

/** The step of one delivery output hand-back that refused. */
export type DeliveryOutputStage =
  | "output_busy" | "output_authorize" | "output_record_read" | "output_record_mismatch" | "output_promote"
  | "output_begin" | "output_source_verify" | "output_previous" | "output_capture" | "output_save"
  | "output_accept" | "output_claim_moved";

export interface OutputRefusalFacts extends RefusalFacts {
  gitStep?: OutputGitStep;
}

const CAPTURE_MESSAGE = "Generated delivery output is unavailable or changed during capture.";

/** A capture refusal: the same code and message as before, plus the check and Git step that refused. */
export class OutputCaptureRefusal extends NamedRefusal {
  declare readonly facts: OutputRefusalFacts;

  constructor(diagnostic: string, facts: OutputRefusalFacts = {}) {
    super("capability_unavailable", CAPTURE_MESSAGE, diagnostic, facts);
  }
}

const stages = new WeakMap<object, DeliveryOutputStage>();

/** Record the step an error left from; the innermost step wins, the error itself is unchanged. */
export function tagDeliveryOutputStage(error: unknown, stage: DeliveryOutputStage): void {
  if (error !== null && typeof error === "object" && !stages.has(error)) stages.set(error, stage);
}

function deliveryOutputStage(error: unknown): DeliveryOutputStage | undefined {
  return error !== null && typeof error === "object" ? stages.get(error) : undefined;
}

/** Run one step of the hand-back, naming it on whatever it throws. */
export async function deliveryStep<T>(stage: DeliveryOutputStage, operation: () => Promise<T> | T): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    tagDeliveryOutputStage(error, stage);
    throw error;
  }
}

function identifier(value: string, max: number, fallback: string): string {
  return diagnosticIdentifier(value, max) ?? fallback;
}

/** The refusal's stable identifier for a log line: its diagnostic when it has one. */
function deliveryOutputCode(error: unknown): string {
  if (error instanceof RemoteInstanceError) return identifier(reportedDiagnostic(error) ?? error.code, 64, error.code);
  return hasSyscall(error) ? "filesystem_error" : "delivery_output_transfer_failed";
}

function refusalFacts(error: unknown): OutputRefusalFacts {
  return error instanceof OutputCaptureRefusal ? error.facts : {};
}

/** Where the hand-back stopped, down to the Git call when capture refused. */
function deliveryOutputFailureStage(error: unknown): string {
  const gitStep = refusalFacts(error).gitStep;
  const stage = `delivery_${deliveryOutputStage(error) ?? "output_transfer"}${gitStep ? `_git_${gitStep}` : ""}`;
  return identifier(stage, 96, "delivery_output_transfer");
}

/** The retained retry as a `turn` runtime failure Konteks can read. */
export function deliveryOutputFailure(error: unknown): RuntimeFailureFact {
  return { phase: "turn", stage: deliveryOutputFailureStage(error), code: deliveryOutputCode(error),
    evidence: refusalEvidence(error), retryable: true };
}
