import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { e2eRepositoryCapability } from "@konteks/backstage-plugin-common/remote-instance-internal";
import {
  RemoteAssignmentInputsEnvelopeSchema,
  RemoteAssignmentInputsPrepareRequestSchema,
  RemoteAssignmentInputsReadRequestSchema,
  RemoteAssignmentMemoryReadRequestSchema, RemoteAssignmentMemoryReadResultSchema,
  type RemoteAssignmentMemoryReadResult,
  RemoteRepositoryFetchRequestSchema,
  RemoteWorkAssignmentSchema,
  RemoteFileTreeSchema,
  RemoteWorkspaceBeginRequestSchema, RemoteWorkspaceAnySealRequestSchema, RemoteWorkspaceAcknowledgeRequestSchema, RemoteWorkspaceKeptAsideRequestSchema, RemoteWorkspaceAnyCheckpointSchema, RemoteWorkspaceChunkSchema, RemoteWorkspaceChunkWriteRequestSchema, RemoteWorkspaceChunkReadRequestSchema,
  RemoteInstanceError,
  allEqual,
  createLogger,
  computeRemoteTransferManifestDigest,
  validateRemoteTransfer,
  REMOTE_INPUT_METADATA_MAX_BYTES,
  REMOTE_INPUT_TREE_MAX_BYTES,
  REMOTE_REPOSITORY_BUNDLE_MAX_BYTES,
  type Clock,
  type FetchFn,
  type RemoteWorkAssignment,
  type RemoteAssignmentInputsEnvelope,
  type RemoteFileTree,
  type JsonValue,
  type Logger,
} from "@konteks/remote-common";
import type { EmbeddedReleaseRoot } from "@konteks/remote-release";
import { CoreSignatureVerifier } from "../control/core-signature.js";
import { continuedSession } from "../work/continued-session.js";
import { NATIVE_TRANSIENT_MAX_ATTEMPTS, logNativeRetryExhausted, transientHttpClassification, waitForNativeRetry,
  type NativeTransientClassification } from "./transient-retry.js";
import { abortable, coreOrigin, LEASE_REFUSAL_STATUSES, mediaType } from "./core-transport.js";

export interface NativeWorkflowRepository {
  workflowId: string;
  companionRef?: string;
}

interface NativeInputClientOptions {
  baseUrl: string;
  roots: readonly EmbeddedReleaseRoot[];
  clock: Clock;
  /** Current runtime lease only. Core independently refuses provisioning/drain-only credentials. */
  credential: () => string | null;
  fetchFn?: FetchFn;
  /** How long a lease rejection waits for the heartbeat's renewal to be adopted locally. */
  renewalWaitMs?: number;
  logger?: Logger;
  retrySleep?: (delayMs: number) => Promise<void>;
  retryBaseDelayMs?: number;
}

// SystemClock learns Core time from HTTP Date, whose wire precision is one
// second. Accept only that quantization uncertainty for a freshly issued
// envelope; expiry and assignment deadlines remain exact.
const CORE_HTTP_DATE_UNCERTAINTY_MS = 1_000;

/** Local to this exchange: the contract package does not carry it. */
const RecheckAnswerSchema = z.object({
  type: z.literal("assignment_inputs_recheck"), claimId: z.string(), selectionDigest: z.string(), expiresAt: z.string().datetime({ offset: true }),
}).strict();

type InputResponseFault = "response_status_invalid" | "response_content_type_invalid" | "response_body_missing";

/** Facts from the response owner, with the existing public refusal unchanged. */
export class NativeInputResponseError extends RemoteInstanceError {
  readonly fault: InputResponseFault;
  readonly status: number;

  constructor(response: Response) {
    const fault = jsonRefusal(response);
    super("capability_unavailable", "Required assignment inputs are unavailable or no longer authorized.", { diagnostic: fault });
    this.fault = fault;
    this.status = response.status;
  }
}

/** Artifact transport has tighter body/redirect/error rules than ordinary control JSON. */
export class NativeInputClient {
  /** Unfinished workspace retention is independent of successful output. */
  async workspace(assignment: RemoteWorkAssignment, operation: "begin" | "seal" | "read" | "acknowledge" | "write-chunk" | "read-chunk" | "kept", raw: unknown): Promise<unknown> {
    const schemas = { "write-chunk": RemoteWorkspaceChunkWriteRequestSchema, "read-chunk": RemoteWorkspaceChunkReadRequestSchema, begin: RemoteWorkspaceBeginRequestSchema, seal: RemoteWorkspaceAnySealRequestSchema,
      read: RemoteWorkspaceBeginRequestSchema, acknowledge: RemoteWorkspaceAcknowledgeRequestSchema, kept: RemoteWorkspaceKeptAsideRequestSchema };
    const body = schemas[operation].parse(raw);
    const result = await this.withTransientRetry(`workspace.${operation}`, () => this.requestAttempt(assignment,
      operation, body, workspaceResponseLimit(operation), "workspaces"));
    if (operation === "read") return RemoteWorkspaceAnyCheckpointSchema.parse(result);
    return operation === "read-chunk" ? RemoteWorkspaceChunkSchema.parse(result) : result;
  }

  private readonly verifier: CoreSignatureVerifier;
  private readonly origin: string;
  private readonly fetchFn: FetchFn;
  private readonly logger: Logger;
  private busy = false;

  constructor(private readonly options: NativeInputClientOptions) {
    const origin = coreOrigin(options.baseUrl);
    if (origin === null) throw unavailable("base_url_invalid");
    this.origin = origin;
    this.verifier = new CoreSignatureVerifier(options.roots);
    this.fetchFn = options.fetchFn ?? fetch;
    this.logger = options.logger ?? createLogger({ name: "native-input" });
  }

  async prepare(
    assignment: RemoteWorkAssignment,
    claimId: string,
    selectionDigest?: string,
  ): Promise<RemoteAssignmentInputsEnvelope> {
    return this.exclusive(async () => {
      const current = RemoteWorkAssignmentSchema.parse(assignment);
      const request = RemoteAssignmentInputsPrepareRequestSchema.parse({
        attempt: current.attempt,
        claimId,
        ...(selectionDigest ? { selectionDigest } : {}),
      });
      const response = await this.request(
        current,
        "prepare",
        request,
        REMOTE_INPUT_METADATA_MAX_BYTES,
      );
      const envelope = this.verify(response, current, claimId);
      if (selectionDigest !== undefined && envelope.selectionDigest !== selectionDigest)
        throw unavailable("selection_digest_mismatch");
      return envelope;
    });
  }

  /**
   * Core's word that a pinned selection still stands, for a delivery turn renewed
   * past that selection's stamps. It grants no bytes and replaces no envelope, and
   * Core's output endpoints authorize the acceptance themselves, so it is not a
   * signed control body (those are a closed set in the contract).
   */
  async recheck(assignment: RemoteWorkAssignment, claimId: string, selectionDigest: string): Promise<void> {
    return this.exclusive(async () => {
      const current = RemoteWorkAssignmentSchema.parse(assignment);
      const request = RemoteAssignmentInputsPrepareRequestSchema.parse({ attempt: current.attempt, claimId, selectionDigest });
      const answer = RecheckAnswerSchema.safeParse(await this.withTransientRetry("input.recheck", () =>
        this.requestAttempt(current, "recheck", request, REMOTE_INPUT_METADATA_MAX_BYTES)));
      if (!answer.success) throw unavailable("recheck_schema_invalid");
      if (answer.data.claimId !== claimId || answer.data.selectionDigest !== selectionDigest) throw unavailable("recheck_binding_mismatch");
      if (Date.parse(answer.data.expiresAt) <= this.options.clock.coreNow()) throw unavailable("recheck_window_invalid");
    });
  }

  async readEngineeringMemory(assignment: RemoteWorkAssignment, claimId: string, authorization: RemoteAssignmentInputsEnvelope): Promise<RemoteAssignmentMemoryReadResult> {
    return this.exclusive(async () => {
      const current = RemoteWorkAssignmentSchema.parse(assignment);
      const envelope = this.verify(authorization, current, claimId);
      const selected = envelope.selection.engineeringMemory;
      if (!selected || current.kind !== "delivery" || current.source.kind !== "harness_delivery") throw unavailable("engineering_memory_not_selected");
      const request = RemoteAssignmentMemoryReadRequestSchema.parse({ attempt: current.attempt, claimId,
        selectionDigest: envelope.selectionDigest, snapshotId: selected.approvalSnapshotId });
      const response = await this.withTransientRetry("input.memory-read", () => this.requestAttempt(current, "memory-read", request, 100 * 1024));
      const result = RemoteAssignmentMemoryReadResultSchema.safeParse(response);
      if (!result.success) throw unavailable("engineering_memory_schema_invalid");
      const { rendered, ...reference } = result.data;
      if (!isDeepStrictEqual(reference, selected) || createHash("sha256").update(rendered, "utf8").digest("hex") !== selected.renderedDigest)
        throw unavailable("engineering_memory_digest_mismatch");
      return result.data;
    });
  }

  async read(
    assignment: RemoteWorkAssignment,
    claimId: string,
    authorization: RemoteAssignmentInputsEnvelope,
    transferId: string,
  ): Promise<RemoteFileTree> {
    return this.exclusive(async () => {
      const current = RemoteWorkAssignmentSchema.parse(assignment);
      const envelope = this.verify(authorization, current, claimId);
      const manifest = [
        envelope.selection.source,
        ...envelope.selection.skills.skills.map((skill) => skill.transfer),
      ].find((candidate) => candidate.transferId === transferId);
      if (!manifest) throw unavailable("transfer_not_selected");
      const manifestDigest = computeRemoteTransferManifestDigest(manifest);
      const request = RemoteAssignmentInputsReadRequestSchema.parse({
        attempt: current.attempt,
        claimId,
        selectionDigest: envelope.selectionDigest,
        transferId,
        manifestDigest,
      });
      const tree = await this.request(current, "read", request, REMOTE_INPUT_TREE_MAX_BYTES);
      this.verify(envelope, current, claimId);
      if (
        !validateRemoteTransfer(manifest, tree, {
          binding: envelope.selection.binding,
          manifestDigest,
          now: this.options.clock.coreNow(),
        }).valid
      )
        throw unavailable("transfer_invalid");
      const parsed = RemoteFileTreeSchema.safeParse(tree);
      if (!parsed.success) throw unavailable("transfer_schema_invalid");
      return parsed.data;
    });
  }

  /** Fetches Git objects through Core. The signed capability is a reference;
   * the runtime lease remains required and no origin credential crosses this boundary. */
  async fetchRepository(
    assignment: RemoteWorkAssignment,
    claimId: string,
    authorization: RemoteAssignmentInputsEnvelope,
    haveRevisions: string[],
    workflowRepository?: NativeWorkflowRepository,
  ): Promise<Uint8Array> {
    return this.exclusive(async () => {
      const current = RemoteWorkAssignmentSchema.parse(assignment);
      const envelope = this.verify(authorization, current, claimId);
      const repository = workflowRepository && envelope.selection.repository
        ? e2eRepositoryCapability(envelope.selection.source, claimId,
          workflowRepository.workflowId, workflowRepository.companionRef)
        : envelope.selection.repository;
      if (!repository) throw unavailable("repository_not_selected");
      const request = RemoteRepositoryFetchRequestSchema.parse({
        attempt: current.attempt,
        claimId,
        selectionDigest: envelope.selectionDigest,
        capabilityId: repository.capabilityId,
        repositoryId: repository.repositoryId,
        revision: repository.revision,
        haveRevisions,
      });
      const bytes = await this.requestBundle(current, request, repository.revision);
      this.verify(envelope, current, claimId);
      return bytes;
    });
  }

  private verify(
    value: unknown,
    assignment: RemoteWorkAssignment,
    claimId: string,
  ): RemoteAssignmentInputsEnvelope {
    const parsed = RemoteAssignmentInputsEnvelopeSchema.safeParse(value);
    if (!parsed.success) throw unavailable("envelope_schema_invalid");
    const envelope = parsed.data;
    const { signature, ...unsigned } = envelope;
    const now = this.options.clock.coreNow();
    if (!this.verifier.verify(unsigned as unknown as { [key: string]: JsonValue }, signature))
      throw unavailable("envelope_signature_invalid");
    const refusal = envelopeWindowRefusal(envelope, assignment, now) ?? envelopeBindingRefusal(envelope, assignment, claimId);
    if (refusal !== null) throw unavailable(refusal);
    return envelope;
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.busy) throw unavailable("request_concurrent");
    this.busy = true;
    try {
      return await operation();
    } catch (error) {
      if (error instanceof RemoteInstanceError) throw error;
      throw unavailable("request_unexpected");
    } finally {
      this.busy = false;
    }
  }

  private async awaitRenewedCredential(
    current: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    const deadline = Date.now() + (this.options.renewalWaitMs ?? 3_000);
    while (!signal.aborted && Date.now() < deadline) {
      await sleep(100, signal);
      const next = this.options.credential();
      if (next !== current) return next;
    }
    return this.options.credential();
  }

  private async request(
    assignment: RemoteWorkAssignment,
    operation: "prepare" | "read",
    body: unknown,
    maxBytes: number,
  ): Promise<unknown> {
    return this.withTransientRetry(`input.${operation}`, () => this.requestAttempt(assignment, operation, body, maxBytes));
  }

  private requestAttempt(
    assignment: RemoteWorkAssignment,
    operation: string,
    body: unknown,
    maxBytes: number,
    area: "inputs" | "workspaces" = "inputs",
  ): Promise<unknown> {
    return this.postOnce(assignment, operation, body, "application/json", async (response, signal, held) => {
      if (!response.ok || response.redirected || mediaType(response) !== "application/json" || !response.body) {
        void response.body?.cancel().catch(() => undefined);
        throw new NativeInputResponseError(response);
      }
      held.reader = response.body.getReader();
      const bytes = await readAll(held.reader, signal, maxBytes);
      try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        throw unavailable("response_decode_invalid");
      }
    }, area);
  }

  /**
   * One authorized POST to an input endpoint and its answer, read by `take`.
   * Lease renewal may invalidate the request while Core checks owner inputs:
   * it is reauthorized once with the locally renewed lease, never with stale
   * authority or unchanged credentials, and both attempts share a deadline.
   */
  private async postOnce<T>(
    assignment: RemoteWorkAssignment,
    endpoint: string,
    body: unknown,
    accept: string,
    take: (response: Response, signal: AbortSignal, held: { reader?: ReadableStreamDefaultReader<Uint8Array> }) => Promise<T>,
    area: "inputs" | "workspaces" = "inputs",
  ): Promise<T> {
    let credential = this.options.credential();
    if (!credential) throw unavailable("credential_missing");
    if (!this.verifier.configured) throw unavailable("trust_roots_missing");
    const url = `${this.origin}/api/remote-instances/internal/remote-instances/${encodeURIComponent(assignment.instanceId)}/assignments/${encodeURIComponent(assignment.id)}/${area}/${endpoint}`;
    const abort = new AbortController();
    // Core's own preparation budget is 90 s (NATIVE_INPUT_REQUEST_TIMEOUT_MS):
    // the delivery Session is materialized and a repository snapshot pinned
    // inside it. The client deadline must outlive that budget, not race it.
    const timer = setTimeout(() => abort.abort(), 100_000);
    const held: { reader?: ReadableStreamDefaultReader<Uint8Array> } = {};
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await this.send(url, { credential, accept, body }, abort.signal);
        const renewed = await this.renewedAfterRefusal(response, credential, attempt, abort.signal);
        if (renewed !== null) {
          void response.body?.cancel().catch(() => undefined);
          credential = renewed;
          continue;
        }
        refuseTransient(response);
        return await take(response, abort.signal, held);
      }
      throw unavailable("credential_renewal_exhausted");
    } finally {
      clearTimeout(timer);
      abort.abort();
      if (held.reader) void held.reader.cancel().catch(() => undefined);
    }
  }

  private async send(url: string, request: { credential: string; accept: string; body: unknown }, signal: AbortSignal): Promise<Response> {
    let pending: Promise<Response>;
    try {
      pending = this.fetchFn(url, {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        signal,
        headers: {
          authorization: `Bearer ${request.credential}`,
          accept: request.accept,
          "content-type": "application/json",
        },
        body: JSON.stringify(request.body),
      });
    } catch {
      throw unavailable("request_transport");
    }
    try {
      return await abortable(pending, signal, () => unavailable("request_deadline"));
    } catch {
      throw unavailable(signal.aborted ? "request_deadline" : "request_transport");
    }
  }

  /**
   * The renewed lease to retry with, once, after a lease refusal. Core
   * rotates the lease on a heartbeat and can refuse a request that raced
   * that rotation before the response carrying the new lease was adopted
   * here: the adoption gets a short, bounded chance rather than failing a
   * whole slow input preparation. Unchanged credentials never retry.
   */
  private async renewedAfterRefusal(response: Response, credential: string, attempt: number, signal: AbortSignal): Promise<string | null> {
    let renewed = this.options.credential();
    if (attempt !== 0 || response.redirected || !LEASE_REFUSAL_STATUSES.includes(response.status)) return null;
    if (renewed === credential) renewed = await this.awaitRenewedCredential(credential, signal);
    return renewed && renewed !== credential ? renewed : null;
  }

  private async requestBundle(
    assignment: RemoteWorkAssignment,
    body: unknown,
    revision: string,
  ): Promise<Uint8Array> {
    return this.withTransientRetry("input.fetch_repository", () => this.requestBundleAttempt(assignment, body, revision));
  }

  private requestBundleAttempt(
    assignment: RemoteWorkAssignment,
    body: unknown,
    revision: string,
  ): Promise<Uint8Array> {
    return this.postOnce(assignment, "fetch-repository", body, "application/x-git-bundle", async (response, signal, held) => {
      if (!bundleResponse(response, revision)) {
        void response.body?.cancel().catch(() => undefined);
        throw unavailable("repository_response_invalid");
      }
      held.reader = response.body!.getReader();
      return readAll(held.reader, signal, REMOTE_REPOSITORY_BUNDLE_MAX_BYTES);
    });
  }

  private async withTransientRetry<T>(operation: string, run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; attempt <= NATIVE_TRANSIENT_MAX_ATTEMPTS; attempt += 1) {
      try { return await run(); }
      catch (error) { await this.afterFailure(operation, attempt, error); }
    }
    throw unavailable("retry_exhausted");
  }

  /** A transient failure waits and retries, until the last attempt; any other is thrown at once. */
  private async afterFailure(operation: string, attempt: number, error: unknown): Promise<void> {
    const classification = nativeInputTransientClassification(error);
    if (!classification) throw error;
    const status = transientStatus(error);
    const retry = { logger: this.logger, operation, classification, ...(status === undefined ? {} : { status }) };
    if (attempt === NATIVE_TRANSIENT_MAX_ATTEMPTS) {
      logNativeRetryExhausted(retry);
      // Spent quick retries are not a refusal: the failure stays transient,
      // so the session resumes it with backoff instead of stopping (D132).
      throw transientlyUnavailable(error as RemoteInstanceError);
    }
    await waitForNativeRetry({ ...retry, attempt, sleep: this.options.retrySleep, baseDelayMs: this.options.retryBaseDelayMs });
  }}

/** A transient network, timeout, rate-limit or upstream failure whose quick retries are spent. */
export interface TransientInputFailure {
  classification: NativeTransientClassification;
  status?: number;
  diagnostic: string;
}

/**
 * What a retryable input failure was, or null for any other failure. Only
 * these resume with backoff; a definite refusal (4xx, a lost claim, a bad
 * signature or schema) stays terminal.
 */
export function transientInputFailure(error: unknown): TransientInputFailure | null {
  if (!(error instanceof RemoteInstanceError) || !error.retryable || error.code !== "temporarily_unavailable") return null;
  const classification = nativeInputTransientClassification(error);
  if (!classification || error.diagnostic === undefined) return null;
  const status = transientStatus(error);
  return { classification, diagnostic: error.diagnostic, ...(status === undefined ? {} : { status }) };
}

function transientlyUnavailable(error: RemoteInstanceError): RemoteInstanceError {
  return new RemoteInstanceError("temporarily_unavailable", "Required assignment inputs are temporarily unavailable.",
    { retryable: true, ...(error.diagnostic === undefined ? {} : { diagnostic: error.diagnostic }) });
}

function nativeInputTransientClassification(error: unknown): NativeTransientClassification | null {
  if (!(error instanceof RemoteInstanceError)) return null;
  if (error.diagnostic === "request_deadline") return "timeout";
  if (error.diagnostic === "request_transport") return "transport";
  if (error.diagnostic === "response_body_read_failed") return "response_body";
  if (error.diagnostic?.startsWith("response_transient_")) {
    return transientHttpClassification(Number(error.diagnostic.slice("response_transient_".length)));
  }
  return null;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", done);
      resolve();
    }, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
  });
}

function unavailable(diagnostic: string) {
  return new RemoteInstanceError(
    "capability_unavailable",
    "Required assignment inputs are unavailable or no longer authorized.",
    { diagnostic },
  );
}

/** The immutable owner revision is source-kind specific; never infer one from a missing union member. */
function sourceRevision(assignment: RemoteWorkAssignment): string | undefined {
  switch (assignment.source.kind) {
    case "planning_intake":
      return assignment.source.inputDigest;
    case "harness_delivery":
      return undefined; // Source is pinned by its owner after the native claim.
    case "harness_task_checkout":
      return assignment.source.revision;
    case "repository_snapshot":
      return assignment.source.revision;
    case "conversation":
    case "direct_session":
      return undefined;
    case "ai_manager_search":
      return String(assignment.source.inputRevision);
  }
}

/** The status a `response_transient_<status>` refusal names. */
function transientStatus(error: unknown): number | undefined {
  return error instanceof RemoteInstanceError && error.diagnostic?.startsWith("response_transient_")
    ? Number(error.diagnostic.slice("response_transient_".length)) : undefined;
}

/** A transient status is refused here; the caller's retry decides whether to send again. */
function refuseTransient(response: Response): void {
  if (response.redirected || !transientHttpClassification(response.status)) return;
  void response.body?.cancel().catch(() => undefined);
  throw unavailable(`response_transient_${response.status}`);
}

/** Why a JSON answer is not acceptable: its status, a missing body, or its content type. */
function jsonRefusal(response: Response): InputResponseFault {
  if (!response.ok || response.redirected) return "response_status_invalid";
  return response.body ? "response_content_type_invalid" : "response_body_missing";
}

/** A Git bundle of exactly the expected revision, within the bundle limit when its length is declared. */
function bundleResponse(response: Response, revision: string): boolean {
  const contentLength = Number(response.headers.get("content-length"));
  return response.ok && !response.redirected && mediaType(response) === "application/x-git-bundle" &&
    response.headers.get("x-konteks-revision") === revision && response.body !== null &&
    !(Number.isFinite(contentLength) && contentLength > REMOTE_REPOSITORY_BUNDLE_MAX_BYTES);
}

/** The whole body, refusing more than `maxBytes`; a read cut by the deadline says so. */
async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await abortable(reader.read(), signal, () => unavailable("request_deadline"));
    } catch {
      throw unavailable(signal.aborted ? "request_deadline" : "response_body_read_failed");
    }
    if (chunk.done) return Buffer.concat(chunks);
    size += chunk.value.byteLength;
    if (size > maxBytes) throw unavailable("response_body_too_large");
    chunks.push(chunk.value);
  }
}

/** SystemClock learns Core time from HTTP Date; an envelope outside its window, or the assignment's, is refused. */
function envelopeWindowRefusal(envelope: RemoteAssignmentInputsEnvelope, assignment: RemoteWorkAssignment, now: number): string | null {
  if (!Number.isFinite(now)) return "clock_invalid";
  if (Date.parse(envelope.issuedAt) > now + CORE_HTTP_DATE_UNCERTAINTY_MS) return "envelope_issued_future";
  if (Date.parse(envelope.expiresAt) <= now) return "envelope_expired";
  if (Date.parse(envelope.expiresAt) > Date.parse(assignment.expiresAt)) return "envelope_exceeds_assignment";
  return null;
}

/** The envelope must name this claim, this assignment's binding, and its source revision. */
function envelopeBindingRefusal(envelope: RemoteAssignmentInputsEnvelope, assignment: RemoteWorkAssignment, claimId: string): string | null {
  if (envelope.selection.claimId !== claimId) return "envelope_claim_mismatch";
  if (!bindingMatchesAssignment(envelope.selection.binding, assignment)) return "envelope_binding_mismatch";
  const revision = sourceRevision(assignment);
  if (revision !== undefined && revision !== envelope.selection.source.revision) return "envelope_source_revision_mismatch";
  return null;
}

function bindingMatchesAssignment(binding: RemoteAssignmentInputsEnvelope["selection"]["binding"], assignment: RemoteWorkAssignment): boolean {
  const continued = continuedSession(assignment.source);
  return allEqual([
    [binding.instanceId, assignment.instanceId],
    [binding.workspaceId, assignment.workspaceId],
    [binding.assignmentId, assignment.id],
    [binding.attempt, assignment.attempt],
  ]) && (continued === null || binding.sessionId === continued.sessionId);
}

function workspaceResponseLimit(operation: string): number {
  if (operation === "read") return 90 * 1024 * 1024;
  return operation === "read-chunk" ? 2 * 1024 * 1024 : 128 * 1024;
}
