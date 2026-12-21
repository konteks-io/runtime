import { generateKeyPairSync, sign } from "node:crypto";
import { RequestError, type RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FixedClock,
  RemoteInstanceError,
  generateEd25519,
  ed25519Sign,
  remoteControlSigningBytes,
  computeExecutionRevisionControlIntentDigest,
  computeRemoteExecutionOperationDigest,
  verifyRemoteExecutionOperationSignature,
  type RemoteDeliveryAcceptanceReceipt,
  type RemoteWorkAssignment,
} from "@konteks/remote-common";
import { CoreSignatureVerifier } from "../control/core-signature.js";
import { PermissionAnswerReceiver } from "../control/permission-answer-receiver.js";
import { SupervisorJournal } from "../state/journal.js";
import { NativeExecutionGate, NATIVE_EXECUTION_RENEWAL_BUDGET_MS } from "../native/execution-gate.js";
import { OutputCaptureRefusal, tagDeliveryOutputStage } from "../native/delivery-output-failure.js";
import { terminalOperationDispositions } from "../state/operation-dispositions.js";
import { localDeadlineFor, RelayedSession, type RelayedSessionDeps } from "../session/relayed-session.js";
import type { CapabilityTokenIssue } from "../core/client.js";
import { PermissionBroker } from "../session/permissions.js";
import { EvaluatorPolicyResponder } from "../session/policy-responder.js";
import type { RunnerPort } from "../runner-port.js";
import type { TransportManager } from "../transport/relay-transport.js";
import { dshCoordinationArguments, dshCoordinationCall, dshCoordinationPermission } from "./fixtures/dsh-acp-coordination.js";
import { RunnerEventBus } from "../../../agent-runner/src/events.js";
import { SessionManager, InMemorySessionRefStore } from "../../../agent-runner/src/sessions/manager.js";
import type { BridgeProcess } from "../../../agent-runner/src/bridge/process.js";
import { WorkOrchestrator, closedSessionResult, routeUnavailableCauseAccepted } from "../work/orchestrator.js";

let root: string;
const gates: NativeExecutionGate[] = [];
const sessions: RelayedSession[] = [];
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "native-gate-")); });
afterEach(async () => { for (const session of sessions.splice(0)) session.fenceForRecovery(); for (const gate of gates.splice(0)) gate.stop(); vi.useRealTimers(); await rm(root, { recursive: true, force: true }); });
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys = new Map([["core", pair.publicKey]]);
function signed(value: unknown, signingKey = pair.privateKey, kid = "core") {
  const encoded = (part: unknown) => Buffer.from(JSON.stringify(part)).toString("base64url");
  const body = `${encoded({ alg: "RS256", kid })}.${encoded(value)}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), signingKey).toString("base64url")}`;
}
const expiresAt = "2026-09-10T01:00:00Z";
const assignment: RemoteWorkAssignment = { id: "assignment", attempt: 1, workspaceId: "tenant", instanceId: "instance", placementId: "placement", kind: "assistant_execution", taskId: "turn", correlationId: "correlation", expiresAt, requiredCapabilities: [], agentRoute: { agentId: "codex", requiredRole: "assistant" }, source: { kind: "conversation", portability: "portable_before_claim", sessionId: "session", turnRef: "turn" }, policy: { maxDurationSeconds: 60, maxArtifactBytes: 1, evidenceUpload: "structured_only", allowedArtifactKinds: [], recoveryMode: "report_interrupted", latestResumeAt: expiresAt, permissionResponderDeadlineSeconds: 60, humanDeferralAllowed: false } };
const message = { kind: "acp", method: "session/prompt", id: "request", params: { sessionId: "acp", prompt: [{ type: "text", text: "hello" }] } };

async function fixture(agentId = "codex") {
  const clock = new FixedClock(Date.parse("2026-09-10T00:00:00Z"));
  const journal = new SupervisorJournal(root); await journal.load();
  const ready = { workspaceId: "tenant", instanceId: "instance", sessionId: "session", channelId: "session:session", assignmentId: "assignment", attempt: 1,
    claimId: "claim", recoveryEpoch: 0, runnerIncarnation: "runner", agentId, acpSessionRef: "acp", readyRevision: 1, registeredAt: clock.nowIso() };
  await journal.assignments.put({ assignmentId: "assignment", attempt: 1, claimId: "claim", kind: "assistant_execution", placementId: "placement", workspaceId: "tenant", agentId, state: "running", recoveryEpoch: 0, executionReady: ready,
    reports: { nextSequence: 1, durableWatermark: 0 }, evidenceUpload: "structured_only", expiresAt, latestResumeAt: expiresAt, updatedAt: clock.nowIso() });
  const { registeredAt: _time, ...binding } = ready;
  const authority = { ...binding, executionId: "execution", delegationRef: "delegation", turnRef: "turn", principal: "assistant",
    actorId: "user:default/owner", actorPrincipalId: "human", leaseSetId: "set", executionRevision: 1, state: "active", expiresAt };
  // Fixed JCS digest vector for the exact message above.
  const { createHash } = await import("node:crypto");
  const digest = createHash("sha256").update('{"id":"request","kind":"acp","method":"session/prompt","params":{"prompt":[{"text":"hello","type":"text"}],"sessionId":"acp"}}').digest("base64url");
  const claims = { ...authority, operationId: "operation", permitId: "permit", kind: "acp", method: "session/prompt", requestId: "request", payloadDigest: digest,
    sender: { kind: "holder", principal: "assistant" }, iss: "konteks:control-plane", aud: "konteks:remote-execution-operation", iat: clock.coreNow() / 1000, exp: clock.coreNow() / 1000 + 30 };
  const receipt = signed({ ...claims, aud: "konteks:remote-execution-admission", admissionId: "admission", admittedAt: clock.nowIso(), checkExpiresAt: "2026-09-10T00:00:30Z" });
  const envelope = { kind: "authorized_operation", operationId: "operation", permit: signed(claims), message };
  const client = {
    executionSigningKeys: vi.fn(async () => keys),
    consumeExecution: vi.fn(async () => ({ outcome: "admitted" as const, admissionId: "admission", receipt })),
    checkExecution: vi.fn(async () => ({ executionId: "execution", executionRevision: 1, expiresAt: new Date(clock.coreNow() + 30_000).toISOString(),
      lease: signed({ ...authority, iss: "konteks:control-plane", aud: "konteks:remote-execution-lease", checkId: "check",
        iat: clock.coreNow() / 1000, exp: clock.coreNow() / 1000 + 30 }) })),
  };
  let monotonic = 0;
  const assertOwned = vi.fn();
  const onAuthorityLost = vi.fn(async () => undefined);
  const makeGate = (overrides: Record<string, unknown> = {}) => { const gate = new NativeExecutionGate({ assignment: { ...assignment, agentRoute: { ...assignment.agentRoute, agentId } }, journal, clock, runnerIncarnation: "runner", client,
    assertOwned, onAuthorityLost, currentRevisionFenceConnection: () => ({ connectionRef: "connection", connectionEpoch: 2 }), monotonicNow: () => monotonic, ...overrides } as never); gates.push(gate); return gate; };
  return { journal, clock, ready, claims, client, envelope, gate: makeGate(), makeGate, onAuthorityLost, assertOwned,
    monotonicNow: () => monotonic,
    advance: (milliseconds: number) => { monotonic += milliseconds; clock.advance(milliseconds); } };
}

async function deliveryFixture(agentId = "codex") {
  const f = await fixture(agentId);
  const assigned: RemoteWorkAssignment = { ...assignment, kind: "delivery", taskId: "task", correlationId: "invocation",
    agentRoute: { agentId, requiredRole: "generator", sessionConfig: { model: "model-a" } },
    source: { kind: "harness_delivery", portability: "instance_bound", ownerInstanceId: "instance", executionSessionId: "session",
      repositoryId: "https://git.example.com/acme/store", modelBinding: { canonicalProviderId: "openai", canonicalModelId: "model-a" },
      turn: { invocationId: "invocation", dispatchGeneration: 0 } } };
  const entry = f.journal.assignments.get("assignment:1")!;
  await f.journal.assignments.put({ ...entry, kind: "delivery" });
  const { delegationRef: _delegation, turnRef: _turn, ...base } = f.claims;
  const claims = { ...base, workloadKind: "harness_delivery", principal: "harness", sender: { kind: "holder", principal: "harness" },
    aud: "konteks:delivery-execution-operation", invocationOwnerId: "owner", modelBindingDigest: "b".repeat(64),
    deliveryIdentity: { version: 1, tenantId: "tenant", requestingUserId: base.actorId, authorizationId: "approval",
      proposalId: "proposal", proposalVersion: 1, planId: "plan", taskId: "task", taskScopeDigest: `sha256:${"a".repeat(64)}`,
      repositoryId: "https://git.example.com/acme/store",
      routeId: "executor", routeManifestHash: "a".repeat(64), invocationId: "invocation", dispatchGeneration: 0,
      publicSessionId: "public", executionSessionId: "session", instanceId: "instance", requiredRuntimeRole: "generator",
      agentId, modelBinding: { selectedValue: "model-a", canonicalProviderId: "openai", canonicalModelId: "model-a" } },
    modelSelection: { mappingId: "mapping", mappingRevision: 1, mappingDigest: "m".repeat(43), snapshotId: "snapshot",
      snapshotRevision: 1, snapshotDigest: "s".repeat(43), configId: "model", selectedValue: "model-a",
      canonicalIdentity: { canonicalProviderId: "openai", canonicalModelId: "model-a" } } };
  const { operationId: _op, permitId: _permit, kind: _kind, method: _method, requestId: _id,
    payloadDigest: _digest, sender: _sender, iss: _issuer, aud: _aud, iat: _iat, exp: _exp, ...authority } = claims;
  const client = { ...f.client,
    consumeDeliveryExecution: vi.fn(async () => ({ outcome: "admitted" as const, admissionId: "delivery-admission",
      receipt: signed({ ...claims, aud: "konteks:delivery-execution-admission", admissionId: "delivery-admission",
        admittedAt: f.clock.nowIso(), checkExpiresAt: new Date(claims.exp * 1000).toISOString() }) })),
    checkDeliveryExecution: vi.fn(async () => ({ executionId: "execution", executionRevision: 1,
      expiresAt: new Date(f.clock.coreNow() + 30000).toISOString(), lease: signed({ ...authority,
        checkId: "check", iss: "konteks:control-plane", aud: "konteks:delivery-execution-lease",
        iat: f.clock.coreNow() / 1000, exp: f.clock.coreNow() / 1000 + 30 }) })) };
  const makeGate = (journal = f.journal) => { const gate = new NativeExecutionGate({ assignment: assigned, journal,
    clock: f.clock, runnerIncarnation: "runner", client, assertOwned: f.assertOwned, onAuthorityLost: f.onAuthorityLost, monotonicNow: f.monotonicNow });
    gates.push(gate); return gate; };
  return { ...f, gate: makeGate(), makeGate, client, claims, assigned,
    envelope: { ...f.envelope, permit: signed(claims) } };
}

it("passes an operation key identifier to the configured-origin trust cache", async () => {
  const f = await fixture();
  const rotated = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rotatedKeys = new Map([["rotated", rotated.publicKey]]);
  const receipt = signed({ ...f.claims, aud: "konteks:remote-execution-admission", admissionId: "admission",
    admittedAt: f.clock.nowIso(), checkExpiresAt: "2026-09-10T00:00:30Z" }, rotated.privateKey, "rotated");
  f.client.executionSigningKeys.mockResolvedValue(rotatedKeys);
  f.client.consumeExecution.mockResolvedValue({ outcome: "admitted", admissionId: "admission", receipt });

  await f.gate.admit({ ...f.envelope, permit: signed(f.claims, rotated.privateKey, "rotated") });

  expect(f.client.executionSigningKeys).toHaveBeenCalledWith(undefined, "rotated");
});

it("waits out Core's slow key endpoint during admission instead of refusing the prompt", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const unavailable = new RemoteInstanceError("execution_authority_unavailable", "Core execution signing trust is unavailable.", { diagnostic: "temporarily_unavailable" });
  f.client.executionSigningKeys.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
  const admitted = f.gate.admit(f.envelope);
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(admitted).resolves.toMatchObject({ replay: false });
  expect(f.client.executionSigningKeys).toHaveBeenCalledTimes(3);
});

it("refuses admission once waiting for keys would outlive the permit", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  f.client.executionSigningKeys.mockRejectedValue(new RemoteInstanceError("execution_authority_unavailable", "Core execution signing trust is unavailable."));
  const admitted = f.gate.admit(f.envelope);
  const settled = expect(admitted).rejects.toMatchObject({ code: "execution_authority_unavailable" });
  // The fixture's clock is fixed, so the permit never runs out: advance it.
  for (let step = 0; step < 40; step += 1) { f.advance(1_000); await vi.advanceTimersByTimeAsync(1_000); }
  await settled;
  expect(f.client.consumeExecution).not.toHaveBeenCalled();
});

it("dispatches delivery exactly once through dedicated consumption and check routes", async () => {
  const f = await deliveryFixture(); const operation = await f.gate.admit(f.envelope);
  expect(await f.gate.begin(operation)).toBe(true);
  expect(await f.gate.begin(operation)).toBe(false);
  expect(f.client.consumeDeliveryExecution).toHaveBeenCalledOnce();
  expect(f.client.checkDeliveryExecution).toHaveBeenCalled();
  expect(f.client.consumeExecution).not.toHaveBeenCalled();
  expect(f.client.checkExecution).not.toHaveBeenCalled();
  expect(f.journal.pendingRequests.get(operation.key)?.authorization?.claims).toMatchObject({ workloadKind: "harness_delivery" });
});

it("gives a renewal near or past the verified lease its whole I/O budget", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const operation = await f.gate.admit(f.envelope);
  await f.gate.begin(operation);

  f.advance(29_999);
  await vi.advanceTimersByTimeAsync(1_000);

  // A budget clipped to the last millisecond of the lease could only fail
  // and waste the attempt; Core's fresh check decides, not the old lease.
  const renewalDeadline = f.client.executionSigningKeys.mock.calls.at(-1)?.[0] as number;
  expect(renewalDeadline).toBeGreaterThanOrEqual(Date.now() + NATIVE_EXECUTION_RENEWAL_BUDGET_MS - 1_000);
});

it("renews early enough to recover from a 19 second busy-host pause without extending the old lease", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const operation = await f.gate.admit(f.envelope);
  await f.gate.begin(operation);
  f.client.checkExecution.mockImplementationOnce(async () => {
    f.advance(19_000);
    throw new RemoteInstanceError("temporarily_unavailable", "check timed out", { retryable: true });
  });
  f.advance(5_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.client.checkExecution).toHaveBeenCalledTimes(2);
  expect(f.onAuthorityLost).not.toHaveBeenCalled();
  f.advance(1_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.client.checkExecution).toHaveBeenCalledTimes(3);
  expect(f.onAuthorityLost).not.toHaveBeenCalled();
  f.advance(3_000);
  expect(() => f.gate.assertDispatchCurrent(operation.authority)).not.toThrow();
});

it("adopts Core's fresh check that arrives after the old lease ran out, and keeps the agent running", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const operation = await f.gate.admit(f.envelope);
  await f.gate.begin(operation);
  const normalCheck = f.client.checkExecution.getMockImplementation()!;
  f.client.checkExecution.mockImplementationOnce(async () => {
    f.advance(26_000);
    return normalCheck();
  });
  f.advance(5_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.onAuthorityLost).not.toHaveBeenCalled();
  expect(() => f.gate.assertDispatchCurrent(operation.authority)).not.toThrow();
});

it("abandons a renewal that never settles and checks again, without adopting its late answer", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() };
  const gate = f.makeGate({ logger });
  const operation = await gate.admit(f.envelope);
  await gate.begin(operation);
  const answered = f.client.checkExecution.getMockImplementation()!;
  let answerLate: (value: Awaited<ReturnType<typeof answered>>) => void = () => undefined;
  f.client.checkExecution.mockImplementationOnce(() => new Promise(resolve => { answerLate = resolve; }));
  const before = f.client.checkExecution.mock.calls.length;
  const verified = () => logger.info.mock.calls.filter(([entry]) => entry.event === "execution.renewal_completed").length;
  for (let second = 0; second < 25; second += 1) { f.advance(1000); await vi.advanceTimersByTimeAsync(1000); }
  // The hung exchange did not end the turn or the renewals.
  expect(f.client.checkExecution.mock.calls.length).toBeGreaterThan(before + 1);
  expect(f.onAuthorityLost).not.toHaveBeenCalled();
  expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: "execution.renewal_failed", stage: "check", code: "execution_authority_unavailable" }), expect.any(String));
  expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: "execution.renewal_retry_scheduled", diagnostic: "renewal_unsettled" }), expect.any(String));
  const verifiedBefore = verified();
  answerLate(await answered("instance", "execution", {} as never));
  await vi.advanceTimersByTimeAsync(0);
  expect(verified()).toBe(verifiedBefore);
});

it("keeps the agent running while renewals go unanswered past the lease, backing off, and stops it only when Core answers the execution is gone", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() };
  const gate = f.makeGate({ logger });
  const operation = await gate.admit(f.envelope);
  await gate.begin(operation);
  f.client.checkExecution.mockRejectedValue(new RemoteInstanceError("temporarily_unavailable", "Core request deadline expired", { retryable: true }));
  for (let second = 0; second < 180; second += 1) { f.advance(1000); await vi.advanceTimersByTimeAsync(1000); }
  expect(f.onAuthorityLost).not.toHaveBeenCalled();
  // Backoff, not a one-second hammer: three minutes cost far fewer checks.
  expect(f.client.checkExecution.mock.calls.length).toBeLessThan(20);
  expect(f.client.checkExecution.mock.calls.length).toBeGreaterThan(4);
  // New work still waits for a fresh check; only the running prompt carries on.
  expect(() => gate.assertDispatchCurrent(operation.authority)).toThrow();
  const retries = logger.warn.mock.calls.map(call => call[0]).filter(entry => entry.event === "execution.renewal_retry_scheduled");
  expect(retries.at(-1)).toMatchObject({ retry: retries.length, code: "temporarily_unavailable", leaseExpired: true, retryInMs: expect.any(Number) });
  expect(retries.at(-1).retryInMs).toBeGreaterThan(retries[0].retryInMs);

  f.client.checkExecution.mockRejectedValue(new RemoteInstanceError("execution_fenced", "Execution is not current for this caller"));
  for (let second = 0; second < 60; second += 1) { f.advance(1000); await vi.advanceTimersByTimeAsync(1000); }
  expect(f.onAuthorityLost).toHaveBeenCalledTimes(1);
});

it("keeps a delivery turn Core renewed running past its assignment's issued hour, adopting only the later lifetime", async () => {
  vi.useFakeTimers();
  const f = await deliveryFixture();
  const persistUpdate = f.journal.assignments.update.bind(f.journal.assignments);
  let persistence: Promise<unknown> = Promise.resolve();
  vi.spyOn(f.journal.assignments, "update").mockImplementation((...args) => {
    const pending = persistUpdate(...args);
    persistence = pending;
    return pending;
  });
  const operation = await f.gate.admit(f.envelope);
  await f.gate.begin(operation);
  // The owning Harness renews the turn: Core's signed checks carry the same
  // authority with a later expiresAt (an hour ahead, sliding), never anything else.
  const { iss: _iss, aud: _aud, iat: _iat, exp: _exp, operationId: _op, permitId: _permit, kind: _kind, method: _method,
    requestId: _request, payloadDigest: _digest, sender: _sender, ...held } = f.claims;
  f.client.checkDeliveryExecution.mockImplementation(async () => {
    const renewedUntil = new Date(f.clock.coreNow() + 3_600_000).toISOString();
    return { executionId: "execution", executionRevision: 1, expiresAt: new Date(f.clock.coreNow() + 30_000).toISOString(),
      lease: signed({ ...held, expiresAt: renewedUntil, checkId: "check", iss: "konteks:control-plane", aud: "konteks:delivery-execution-lease",
        iat: f.clock.coreNow() / 1000, exp: f.clock.coreNow() / 1000 + 30 }) };
  });
  // Each step stays inside the 30-second check lease and awaits real persistence.
  for (let second = 0; second < 65 * 60; second += 25) {
    f.advance(25_000); await vi.advanceTimersByTimeAsync(25_000); await persistence;
  }
  expect(f.clock.coreNow()).toBeGreaterThan(Date.parse(f.assigned.expiresAt));
  expect(f.onAuthorityLost).not.toHaveBeenCalled();
  // The local record follows Core's verified lifetime (forward only), so a reconnect re-ready finds the turn live.
  expect(Date.parse(f.journal.assignments.get("assignment:1")!.expiresAt)).toBeGreaterThan(f.clock.coreNow() + 3_000_000);
  expect(f.gate.liveUntil()).toBeGreaterThan(f.clock.coreNow() + 3_000_000);
  // Anything but a later lifetime is still another authority: Core changing the lease set fences at once.

  f.client.checkDeliveryExecution.mockImplementation(async () => ({ executionId: "execution", executionRevision: 1,
    expiresAt: new Date(f.clock.coreNow() + 30_000).toISOString(),
    lease: signed({ ...held, leaseSetId: "other", expiresAt: new Date(f.clock.coreNow() + 3_600_000).toISOString(), checkId: "check",
      iss: "konteks:control-plane", aud: "konteks:delivery-execution-lease", iat: f.clock.coreNow() / 1000, exp: f.clock.coreNow() / 1000 + 30 }) }));
  for (let second = 0; second < 60; second += 5) { f.advance(5_000); await vi.advanceTimersByTimeAsync(5_000); await persistence; }
  // Advancing virtual time does not await the journal write in an in-flight renewal.
  await vi.waitFor(() => expect(f.onAuthorityLost).toHaveBeenCalledTimes(1));
});

it("keeps a direct turn Core renewed running past its first prompt's hour, adopting only the later lifetime (10-09)", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const direct: RemoteWorkAssignment = { ...assignment, kind: "direct", agentRoute: { agentId: "codex", requiredRole: "assistant" },
    source: { kind: "direct_session", portability: "instance_bound", ownerInstanceId: "instance", sessionId: "session", turnRef: "turn" } };
  await f.journal.assignments.put({ ...f.journal.assignments.get("assignment:1")!, kind: "direct" });
  const persistUpdate = f.journal.assignments.update.bind(f.journal.assignments);
  let persistence: Promise<unknown> = Promise.resolve();
  vi.spyOn(f.journal.assignments, "update").mockImplementation((...args) => {
    const pending = persistUpdate(...args);
    persistence = pending;
    return pending;
  });
  const gate = f.makeGate({ assignment: direct });
  const operation = await gate.admit(f.envelope);
  await gate.begin(operation);
  const { iss: _iss, aud: _aud, iat: _iat, exp: _exp, operationId: _op, permitId: _permit, kind: _kind, method: _method,
    requestId: _request, payloadDigest: _digest, sender: _sender, ...held } = f.claims;
  const check = (fields: Record<string, unknown> = {}) => async () => ({ executionId: "execution", executionRevision: 1,
    expiresAt: new Date(f.clock.coreNow() + 30_000).toISOString(),
    lease: signed({ ...held, expiresAt: new Date(f.clock.coreNow() + 3_600_000).toISOString(), ...fields, checkId: "check",
      iss: "konteks:control-plane", aud: "konteks:remote-execution-lease", iat: f.clock.coreNow() / 1000, exp: f.clock.coreNow() / 1000 + 30 }) });
  // Core renews the direct turn: its signed checks carry the same authority with a later expiresAt.
  f.client.checkExecution.mockImplementation(check());
  for (let second = 0; second < 65 * 60; second += 25) {
    f.advance(25_000); await vi.advanceTimersByTimeAsync(25_000); await persistence;
  }
  expect(f.clock.coreNow()).toBeGreaterThan(Date.parse(direct.expiresAt));
  expect(f.onAuthorityLost).not.toHaveBeenCalled();
  expect(f.client.checkExecution).toHaveBeenCalled();
  expect(Date.parse(f.journal.assignments.get("assignment:1")!.expiresAt)).toBeGreaterThan(f.clock.coreNow() + 3_000_000);
  expect(gate.liveUntil()).toBeGreaterThan(f.clock.coreNow() + 3_000_000);
  // Anything but a later lifetime is still another authority: a changed lease set fences at once.
  f.client.checkExecution.mockImplementation(check({ leaseSetId: "other" }));
  for (let second = 0; second < 60; second += 5) { f.advance(5_000); await vi.advanceTimersByTimeAsync(5_000); await persistence; }
  await vi.waitFor(() => expect(f.onAuthorityLost).toHaveBeenCalledTimes(1));
});

it("still stops a renewed delivery turn when Core answers that it is gone", async () => {
  vi.useFakeTimers();
  const f = await deliveryFixture();
  const operation = await f.gate.admit(f.envelope);
  await f.gate.begin(operation);
  f.client.checkDeliveryExecution.mockRejectedValue(new RemoteInstanceError("execution_fenced", "Execution is not current for this caller"));
  for (let second = 0; second < 60; second += 5) { f.advance(5_000); await vi.advanceTimersByTimeAsync(5_000); }
  expect(f.onAuthorityLost).toHaveBeenCalledTimes(1);
});

it("retries a genuine check lease that expired on its way from a slow Core instead of stopping the agent", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const operation = await f.gate.admit(f.envelope);
  await f.gate.begin(operation);
  const normalCheck = f.client.checkExecution.getMockImplementation()!;
  f.client.checkExecution.mockImplementationOnce(async () => {
    const result = await normalCheck();
    f.advance(31_000);
    return result;
  });
  f.advance(5_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.onAuthorityLost).not.toHaveBeenCalled();
  for (let second = 0; second < 5; second += 1) { f.advance(1000); await vi.advanceTimersByTimeAsync(1000); }
  expect(f.onAuthorityLost).not.toHaveBeenCalled();
  expect(() => f.gate.assertDispatchCurrent(operation.authority)).not.toThrow();
});

it("retries a genuine not-yet-valid direct check without accepting it or stopping the running agent", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  await f.journal.assignments.put({ ...f.journal.assignments.get("assignment:1")!, kind: "direct" });
  const gate = f.makeGate({ assignment: directTurn });
  const operation = await gate.admit(f.envelope);
  await gate.begin(operation);
  const normalCheck = f.client.checkExecution.getMockImplementation()!;
  f.client.checkExecution.mockImplementationOnce(async () => {
    const result = await normalCheck();
    const claims = JSON.parse(Buffer.from(result.lease.split(".")[1]!, "base64url").toString("utf8"));
    return { ...result, lease: signed({ ...claims, iat: Math.floor(f.clock.coreNow() / 1000) + 3 }) };
  });

  // The old lease has lapsed and Core's signed answer is ahead of the local
  // estimate. Neither answer authorizes new dispatch, but neither revokes work.
  f.advance(31_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.onAuthorityLost).not.toHaveBeenCalled();
  expect(() => gate.assertDispatchCurrent(operation.authority)).toThrow();

  f.advance(1_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.client.checkExecution).toHaveBeenCalledTimes(3);
  expect(f.onAuthorityLost).not.toHaveBeenCalled();
  expect(() => gate.assertDispatchCurrent(operation.authority)).not.toThrow();
});

it("still fences a direct check with an invalid signature even when its issuance is in the future", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  await f.journal.assignments.put({ ...f.journal.assignments.get("assignment:1")!, kind: "direct" });
  const gate = f.makeGate({ assignment: directTurn });
  const operation = await gate.admit(f.envelope);
  await gate.begin(operation);
  const normalCheck = f.client.checkExecution.getMockImplementation()!;
  const untrusted = generateKeyPairSync("rsa", { modulusLength: 2048 });
  f.client.checkExecution.mockImplementationOnce(async () => {
    const result = await normalCheck();
    const claims = JSON.parse(Buffer.from(result.lease.split(".")[1]!, "base64url").toString("utf8"));
    return { ...result, lease: signed({ ...claims, iat: Math.floor(f.clock.coreNow() / 1000) + 3 }, untrusted.privateKey) };
  });
  f.advance(5_000);
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expect(f.onAuthorityLost).toHaveBeenCalledTimes(1));
});

it("still stops at once on Core's durable revision fence while renewals are failing", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const operation = await f.gate.admit(f.envelope);
  await f.gate.begin(operation);
  f.client.checkExecution.mockRejectedValue(new RemoteInstanceError("temporarily_unavailable", "Core request deadline expired", { retryable: true }));
  for (let second = 0; second < 40; second += 1) { f.advance(1000); await vi.advanceTimersByTimeAsync(1000); }
  expect(f.onAuthorityLost).not.toHaveBeenCalled();
  const journal = f.journal.executionRevisionFences as unknown as { pending: () => unknown[] };
  vi.spyOn(journal, "pending").mockReturnValue([{ runnerIncarnation: "runner", connectionRef: "connection", connectionEpoch: 2,
    intent: { instanceId: "instance", executionId: "execution", executionRevision: 1, checkId: "check", connectionRef: "connection", connectionEpoch: 2 } }]);
  f.advance(1000); await vi.advanceTimersByTimeAsync(1000);
  expect(f.onAuthorityLost).toHaveBeenCalledTimes(1);
});

it("records renewal stage and remaining authority without logging signed material", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() };
  const gate = f.makeGate({ logger });
  const operation = await gate.admit(f.envelope);
  await gate.begin(operation);
  f.client.checkExecution.mockRejectedValueOnce(new RemoteInstanceError("temporarily_unavailable", "secret upstream message", { retryable: true }));
  f.advance(5_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: "execution.renewal_failed", stage: "check", executionId: "execution", remainingLeaseMs: 25_000 }), expect.any(String));
  expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("secret upstream message");
  expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(f.envelope.permit);
});

it("does not redispatch recovered ambiguous delivery work", async () => {
  const f = await deliveryFixture(); const operation = await f.gate.admit(f.envelope);
  await f.gate.begin(operation); f.gate.stop();
  const journal = new SupervisorJournal(root); await journal.load();
  const recovered = f.makeGate(journal); const admitted = await recovered.admit(f.envelope);
  await expect(recovered.begin(admitted)).rejects.toMatchObject({ code: "operation_interrupted" });
});

it.each(["model", "turn-generation", "session-model-binding", "assistant-audience", "check-audience"])("refuses delivery %s mismatch", async mode => {
  const f = await deliveryFixture();
  if (mode === "model") f.assigned.agentRoute.sessionConfig = { model: "other" };
  if (mode === "turn-generation" && f.assigned.source.kind === "harness_delivery") f.assigned.source.turn.dispatchGeneration = 1;
  if (mode === "session-model-binding") {
    f.claims.deliveryIdentity.modelBinding.canonicalModelId = "different";
    f.envelope.permit = signed(f.claims);
  }
  if (mode === "assistant-audience") f.envelope.permit = signed({ ...f.claims, aud: "konteks:remote-execution-operation" });
  if (mode === "check-audience") {
    f.client.checkDeliveryExecution.mockImplementationOnce(f.client.checkExecution);
    const admitted = await f.gate.admit(f.envelope);
    await expect(f.gate.begin(admitted)).rejects.toThrow();
  } else await expect(f.gate.admit(f.envelope)).rejects.toThrow();
});

it("retains delivery completion for replay without a second consumption", async () => {
  const f = await deliveryFixture(); const operation = await f.gate.admit(f.envelope);
  await f.gate.begin(operation);
  await f.gate.complete(operation.key, { kind: "acp_result", id: "request", method: "session/prompt", result: { stopReason: "end_turn" } });
  f.advance(31000);
  const replay = await f.gate.admit(f.envelope);
  expect(replay.replay).toBe(true); expect(await f.gate.begin(replay)).toBe(false);
  expect(f.client.consumeDeliveryExecution).toHaveBeenCalledOnce();
});

it.each(["valid", "core-clock-ahead", "fractional-core-clock", "lost-during-keys", "lost-during-admission", "wrong-producer", "wrong-incarnation"])("independently verifies native answer delivery: %s", async mode => {
  const f = await fixture(), control = generateEd25519();
  const verifier = new CoreSignatureVerifier([{ keyId: "release", publicKeyJwk: generateEd25519().publicJwk,
    coreControlKeys: [{ keyId: "control", publicKeyJwk: control.publicJwk }] }]);
  const answer = { kind: "acp_result", method: "session/request_permission", id: "pending", result: { outcome: { outcome: "cancelled" } } };
  const claims = { ...f.claims, kind: answer.kind, method: answer.method, requestId: answer.id,
    payloadDigest: computeRemoteExecutionOperationDigest(answer), sender: { kind: "core_permission_answer", principal: "core-answer",
      pendingRef: "pending-ref", requestDigest: "b".repeat(43), responderActorId: "user:default/responder", decisionId: "decision" } };
  const operation = { kind: "authorized_operation", operationId: claims.operationId, permit: signed(claims), message: answer };
  const body = { type: "runtime_permission_answer_delivery", method: "POST", path: { instanceId: "instance" }, nodeId: "node",
    connectionRef: "connection", connectionEpoch: 1, intent: { intentId: "intent", tenantId: "tenant", instanceId: "instance", executionId: "execution", operation },
    // 10-15: Core's clock ran about 450 ms ahead of taufan-mac's, so every answer arrived "issued in the future".
    keyId: "control", nonce: "N".repeat(22), issuedAt: mode === "core-clock-ahead" ? new Date(f.clock.coreNow() + 450).toISOString() : f.clock.nowIso(),
    expiresAt: new Date(f.clock.coreNow() + 30000).toISOString(), signature: "AA" };
  body.signature = ed25519Sign(control.privateKey, remoteControlSigningBytes(body));
  let current = true;
  const dispatched = vi.fn();
  const deliver = vi.fn(async (_operation, _claims, guard: () => void) => {
    if (mode === "lost-during-admission") current = false;
    guard(); dispatched();
  });
  if (mode === "lost-during-keys") f.client.executionSigningKeys.mockImplementationOnce(async () => { current = false; return keys; });
  const receiver = new PermissionAnswerReceiver({ verifier, core: f.client, coreProducer: mode === "wrong-producer" ? "assistant" : "core-answer",
    // 10-15: the production clock's skew estimate is fractional, so Core's time here is rarely a whole millisecond.
    now: () => mode === "fractional-core-clock" ? f.clock.coreNow() + 0.37 : f.clock.coreNow(), deliver,
    captureConnection: () => ({ instanceId: "instance", workspaceId: "tenant", runnerIncarnation: mode === "wrong-incarnation" ? "other" : "runner",
      connectionEpoch: 1, leaseExpiresAt: expiresAt, assertCurrent: () => { if (!current) throw new Error("delivery ownership lost"); } }) });
  if (mode === "valid" || mode === "core-clock-ahead" || mode === "fractional-core-clock") {
    await receiver.receive(body); expect(dispatched).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledWith(operation, expect.objectContaining({ sender: claims.sender }), expect.any(Function));
  } else { await expect(receiver.receive(body)).rejects.toThrow(); expect(dispatched).not.toHaveBeenCalled(); }
});

function permissionOperation(
  base: Record<string, unknown>,
  method: "session/request_permission" | "elicitation/create",
  kind: "result" | "error",
  selected = false,
) {
  const result =
    method === "session/request_permission"
      ? {
          outcome: selected ? { outcome: "selected", optionId: "allow" } : { outcome: "cancelled" },
        }
      : { action: "cancel" };
  const message =
    kind === "result"
      ? { kind: "acp_result" as const, method, id: "pending", result }
      : {
          kind: "acp_error" as const,
          method,
          id: "pending",
          error: { code: -32000, class: "policy_denied", message: "Declined", retryable: false },
        };
  const claims = {
    ...base,
    operationId: "answer-operation",
    permitId: "answer-permit",
    kind: message.kind,
    method,
    requestId: message.id,
    payloadDigest: computeRemoteExecutionOperationDigest(message),
    sender: {
      kind: "core_permission_answer",
      principal: "core-answer",
      pendingRef: "pending-ref",
      requestDigest: "b".repeat(43),
      responderActorId: "user:default/responder",
      decisionId: "decision",
    },
  };
  return {
    claims,
    operation: {
      kind: "authorized_operation" as const,
      operationId: claims.operationId,
      permit: signed(claims),
      message,
    },
  };
}

function signedPermissionDelivery(
  clock: FixedClock,
  operation: ReturnType<typeof permissionOperation>["operation"],
) {
  const control = generateEd25519();
  const verifier = new CoreSignatureVerifier([
    {
      keyId: "release",
      publicKeyJwk: generateEd25519().publicJwk,
      coreControlKeys: [{ keyId: "control", publicKeyJwk: control.publicJwk }],
    },
  ]);
  const body = {
    type: "runtime_permission_answer_delivery",
    method: "POST",
    path: { instanceId: "instance" },
    nodeId: "node",
    connectionRef: "connection",
    connectionEpoch: 1,
    intent: {
      intentId: "intent",
      tenantId: "tenant",
      instanceId: "instance",
      executionId: "execution",
      operation,
    },
    keyId: "control",
    nonce: "N".repeat(22),
    issuedAt: clock.nowIso(),
    expiresAt: new Date(clock.coreNow() + 30000).toISOString(),
    signature: "AA",
  };
  body.signature = ed25519Sign(control.privateKey, remoteControlSigningBytes(body));
  return { body, verifier };
}

async function deliveryAnswerFixture(role: "generator" | "qa") {
  const f = await deliveryFixture();
  f.assigned.kind = role === "qa" ? "validation" : "delivery";
  f.assigned.agentRoute.requiredRole = role;
  f.claims.deliveryIdentity.requiredRuntimeRole = role;
  f.claims.deliveryIdentity.routeId = role;
  const entry = f.journal.assignments.get("assignment:1")!;
  await f.journal.assignments.put({ ...entry, kind: f.assigned.kind });
  return f;
}

it.each([
  ["generator", "session/request_permission", "result"],
  ["qa", "session/request_permission", "result"],
  ["qa", "elicitation/create", "result"],
  ["qa", "session/request_permission", "error"],
  ["qa", "elicitation/create", "error"],
] as const)(
  "verifies and durably completes a %s Delivery %s %s answer with replay after restart",
  async (role, method, kind) => {
    const f = await deliveryAnswerFixture(role),
      answer = permissionOperation(f.claims, method, kind);
    await f.journal.pendingRequests.put({
      acpSessionRef: "acp",
      id: "pending",
      method,
      direction: "issued",
      openedAt: f.clock.nowIso(),
      closedAt: null,
      deadlineAt: new Date(f.clock.coreNow() + 30000).toISOString(),
      requestDigest: answer.claims.sender.requestDigest,
    });
    const { body, verifier } = signedPermissionDelivery(f.clock, answer.operation);
    f.client.consumeDeliveryExecution.mockResolvedValue({
      outcome: "admitted",
      admissionId: "answer-admission",
      receipt: signed({
        ...answer.claims,
        aud: "konteks:delivery-execution-admission",
        admissionId: "answer-admission",
        admittedAt: f.clock.nowIso(),
        checkExpiresAt: new Date(f.clock.coreNow() + 30000).toISOString(),
      }),
    });
    let gate = f.gate;
    const dispatch = vi.fn();
    const receiver = new PermissionAnswerReceiver({
      verifier,
      core: f.client,
      coreProducer: "core-answer",
      now: () => f.clock.coreNow(),
      captureConnection: () => ({
        instanceId: "instance",
        workspaceId: "tenant",
        runnerIncarnation: "runner",
        connectionEpoch: 1,
        leaseExpiresAt: expiresAt,
        assertCurrent: () => undefined,
      }),
      deliver: async (operation, _claims, current) => {
        current();
        const admitted = await gate.admit(operation);
        current();
        if (await gate.begin(admitted)) {
          dispatch();
          await gate.complete(admitted.key);
        }
      },
    });
    await receiver.receive(body);
    const reloaded = new SupervisorJournal(root);
    await reloaded.load();
    gate = f.makeGate(reloaded);
    await receiver.receive(body);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(f.client.consumeDeliveryExecution).toHaveBeenCalledOnce();
    expect(f.client.consumeExecution).not.toHaveBeenCalled();
    expect(await terminalOperationDispositions(reloaded, "assignment", 1, "claim")).toContainEqual(
      expect.objectContaining({
        operationId: "answer-operation",
        admissionId: "answer-admission",
        state: "completed",
      }),
    );
  },
);

it.each(["wrong-audience", "foreign-assignment", "wrong-producer", "lost-connection"] as const)(
  "refuses a Delivery answer's %s before a new consumption",
  async (mode) => {
    const f = await deliveryAnswerFixture("qa"),
      answer = permissionOperation(f.claims, "session/request_permission", "result");
    const changed = {
      ...answer.claims,
      ...(mode === "wrong-audience" ? { aud: "konteks:remote-execution-operation" } : {}),
      ...(mode === "foreign-assignment" ? { assignmentId: "other-assignment" } : {}),
    };
    const { body, verifier } = signedPermissionDelivery(f.clock, {
      ...answer.operation,
      permit: signed(changed),
    });
    const dispatch = vi.fn();
    const receiver = new PermissionAnswerReceiver({
      verifier,
      core: f.client,
      coreProducer: mode === "wrong-producer" ? "assistant" : "core-answer",
      now: () => f.clock.coreNow(),
      captureConnection: () => ({
        instanceId: "instance",
        workspaceId: "tenant",
        runnerIncarnation: "runner",
        connectionEpoch: 1,
        leaseExpiresAt: expiresAt,
        assertCurrent: () => {
          if (mode === "lost-connection") throw new Error("connection replaced");
        },
      }),
      deliver: async (operation) => {
        const admitted = await f.gate.admit(operation);
        if (await f.gate.begin(admitted)) dispatch();
      },
    });
    await expect(receiver.receive(body)).rejects.toThrow();
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.client.consumeDeliveryExecution).not.toHaveBeenCalled();
    expect(f.client.consumeExecution).not.toHaveBeenCalled();
  },
);

it("refuses a genuinely valid Assistant answer on an owned Delivery assignment without consumption", async () => {
  const assistant = await fixture(),
    f = await deliveryAnswerFixture("qa");
  const answer = permissionOperation(assistant.claims, "session/request_permission", "result");
  expect(
    verifyRemoteExecutionOperationSignature({
      operation: answer.operation,
      trustedKeys: keys,
      nowSeconds: Math.floor(f.clock.coreNow() / 1000),
    }),
  ).toMatchObject({ aud: "konteks:remote-execution-operation", sender: answer.claims.sender });
  const { body, verifier } = signedPermissionDelivery(f.clock, answer.operation);
  const receiver = new PermissionAnswerReceiver({
    verifier,
    core: f.client,
    coreProducer: "core-answer",
    now: () => f.clock.coreNow(),
    captureConnection: () => ({
      instanceId: "instance",
      workspaceId: "tenant",
      runnerIncarnation: "runner",
      connectionEpoch: 1,
      leaseExpiresAt: expiresAt,
      assertCurrent: () => undefined,
    }),
    deliver: async (operation) => {
      await f.gate.admit(operation);
    },
  });
  await expect(receiver.receive(body)).rejects.toThrow();
  expect(f.client.consumeDeliveryExecution).not.toHaveBeenCalled();
  expect(f.client.consumeExecution).not.toHaveBeenCalled();
});

async function sessionFixture(work: RemoteWorkAssignment = assignment, acceptDeliveryOutput?: (authority: { claimId: string; invocationRef: string }) => Promise<RemoteDeliveryAcceptanceReceipt>,
  logger?: { warn: (...args: unknown[]) => void; info: (...args: unknown[]) => void; error: (...args: unknown[]) => void; debug: (...args: unknown[]) => void },
  authority: Record<string, unknown> = {}, deps: Partial<RelayedSessionDeps> = {}) {
  const f = work.source.kind === "harness_delivery" ? await deliveryFixture(work.agentRoute.agentId) : await fixture(work.agentRoute.agentId);
  const entry = f.journal.assignments.get(`${work.id}:${work.attempt}`)!;
  await f.journal.assignments.put({ ...entry, kind: work.kind });
  const runner = { createSession: vi.fn(async () => ({ acpSessionRef: "acp", resumed: false, capabilities: { forkSession: false, sessionResume: false } })),
    prompt: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined), answer: vi.fn(async () => ({ delivered: true })),
    // Mirrors NativeRunner: every completed native close returns the continuation receipt.
    closeSession: vi.fn(async (_ref: string, options?: { completed: true }) => options?.completed ? { completion: "native_continuation_ready" as const } : undefined),
    stopForRecovery: vi.fn(async () => undefined) };
  const send = vi.fn();
  const beforePrompt = vi.fn(async () => undefined);
  const session = new RelayedSession(work, { clock: f.clock, journal: f.journal, runner: runner as unknown as RunnerPort,
    transport: { send, openChannel: vi.fn() } as unknown as TransportManager,
    instanceId: "instance", workspaceRoot: root,
    executionAuthority: { client: f.client, runnerIncarnation: "runner", ...authority }, assertExecutionOwned: f.assertOwned,
    // The orchestrator wires settlement recording for every native session.
    recordCompletedSettlement: async () => undefined,
    prepareInputs: async () => ({ binding: { workspaceId: "tenant", instanceId: "instance", sessionId: "session", assignmentId: "assignment", attempt: 1 }, cwd: root, skillInstructions: "trusted local skill", beforePrompt,
      ...(acceptDeliveryOutput ? { acceptDeliveryOutput } : {}) }),
    registerReady: async () => f.ready, redeemCapabilityToken: async () => { throw new Error("unexpected capability redemption"); },
    policy: new EvaluatorPolicyResponder(null, () => false), broker: new PermissionBroker({ clock: f.clock, deadlineSeconds: () => 60, onTimeout: async () => undefined }),
    onUsage: async () => undefined, onClosed: async () => undefined, ...(logger ? { logger: logger as never } : {}), ...deps });
  sessions.push(session); await session.bootstrap(); send.mockClear();
  return { ...f, session, runner, send, beforePrompt };
}

const directTurn: RemoteWorkAssignment = { ...assignment, kind: "direct", agentRoute: { agentId: "codex", requiredRole: "assistant" },
  source: { kind: "direct_session", portability: "instance_bound", ownerInstanceId: "instance", sessionId: "session", turnRef: "turn" } };
const onboardingTurn: RemoteWorkAssignment = { ...assignment, kind: "onboarding",
  agentRoute: { ...assignment.agentRoute, requiredRole: "onboard" } };
const deliveryTurn: RemoteWorkAssignment = { ...assignment, kind: "delivery", taskId: "task", correlationId: "invocation",
  agentRoute: { agentId: "codex", requiredRole: "generator", sessionConfig: { model: "model-a" } },
  source: { kind: "harness_delivery", portability: "instance_bound", ownerInstanceId: "instance", executionSessionId: "session",
    repositoryId: "https://git.example.com/acme/store", modelBinding: { canonicalProviderId: "openai", canonicalModelId: "model-a" },
    turn: { invocationId: "invocation", dispatchGeneration: 0 } } };
type SessionFixture = Awaited<ReturnType<typeof sessionFixture>>;

describe("DeepSeek coordination under native delivery authority", () => {
  const work: RemoteWorkAssignment = { ...deliveryTurn,
    agentRoute: { ...deliveryTurn.agentRoute, agentId: "dsh", mcpCapabilityTokenRef: "platform-capability" } };
  const capability = async () => ({ mcpServer: { name: "konteks-platform", url: "https://mcp.example",
    headers: [{ name: "authorization", value: "Bearer fixture-capability" }] }, expiresAt });

  async function announceAndAsk(f: SessionFixture) {
    await f.session.onRunnerEvent({ kind: "session_update", acpSessionRef: "acp",
      params: { sessionId: "acp", update: dshCoordinationCall } });
    await f.session.onRunnerEvent({ kind: "permission_request", acpSessionRef: "acp",
      requestId: "dsh-approval", params: dshCoordinationPermission as RequestPermissionRequest });
  }

  it("persists the committed DSH call before its governed fast-allow reaches the provider", async () => {
    const f = await sessionFixture(work, undefined, undefined, {}, { redeemCapabilityToken: capability });
    const atAnswer: unknown[] = [];
    vi.mocked(f.runner.answer).mockImplementation(async () => {
      atAnswer.push(f.journal.coordinationInvocations.all());
      return { delivered: true };
    });
    try {
      await f.session.onToRuntime(f.envelope);
      await announceAndAsk(f);
      expect(f.runner.answer).toHaveBeenCalledWith("acp", "dsh-approval", { outcome: { outcome: "selected", optionId: "allow-once" } });
      expect(atAnswer).toEqual([[expect.objectContaining({ version: 1, workspaceId: "tenant",
        assignmentId: "assignment", attempt: 1, acpSessionRef: "acp", operationId: "operation",
        toolCallId: "dsh-call-1", tool: "platform__coordination__send", state: "captured" })]]);
      expect(JSON.stringify(f.journal.coordinationInvocations.all())).not.toContain(dshCoordinationArguments.body);
    } finally { await f.session.close("cancelled"); }
  });

  it("does not allow a DSH coordination effect before its current signed prompt is dispatching", async () => {
    const f = await sessionFixture(work, undefined, undefined, {}, { redeemCapabilityToken: capability });
    try {
      await announceAndAsk(f);
      expect(f.runner.answer).toHaveBeenCalledWith("acp", "dsh-approval", { outcome: { outcome: "cancelled" } });
      expect(f.journal.coordinationInvocations.all()).toEqual([]);
    } finally { await f.session.close("cancelled"); }
  });

  it("cancels the DSH approval if the durable capture write fails", async () => {
    const f = await sessionFixture(work, undefined, undefined, {}, { redeemCapabilityToken: capability });
    try {
      await f.session.onToRuntime(f.envelope);
      vi.spyOn(f.journal.coordinationInvocations, "update").mockRejectedValueOnce(new Error("fixture capture persistence failed"));
      await announceAndAsk(f);
      expect(f.runner.answer).toHaveBeenCalledWith("acp", "dsh-approval", { outcome: { outcome: "cancelled" } });
      expect(f.journal.coordinationInvocations.all()).toEqual([]);
    } finally { await f.session.close("cancelled"); }
  });
});

describe("MCP capability renewal bounded by the execution's live authority", () => {
  const capabilityWork: RemoteWorkAssignment = { ...deliveryTurn,
    agentRoute: { ...deliveryTurn.agentRoute, agentId: "codex", mcpCapabilityTokenRef: "platform-capability" } };

  /**
   * Core's own rule, including the production closure's fallback when the
   * caller supplies no deadline: a request whose deadline has passed never
   * leaves the process.
   */
  const fakeCore = (now: () => number) => {
    const attempts: Array<{ deadlineAtMs?: number; reachedCore: boolean }> = [];
    const redeem = async (target: RemoteWorkAssignment, deadlineAtMs?: number): Promise<CapabilityTokenIssue> => {
      const at = now();
      const deadline = deadlineAtMs ?? at + Math.max(0, Date.parse(target.expiresAt) - at);
      if (deadline <= at) {
        attempts.push({ deadlineAtMs, reachedCore: false });
        throw new RemoteInstanceError("temporarily_unavailable", "Core request deadline expired", { retryable: true });
      }
      attempts.push({ deadlineAtMs, reachedCore: true });
      return { mcpServer: { name: "konteks-platform", url: "https://mcp.example/mcp",
        headers: [{ name: "authorization", value: `Bearer capability-${attempts.length}` }] },
        expiresAt: new Date(at + 3_600_000).toISOString() };
    };
    return { attempts, redeem };
  };

  const facadeOf = (session: RelayedSession) =>
    (session as unknown as { mcpFacade: { refresh(force: boolean, reason: string): Promise<CapabilityTokenIssue> } }).mcpFacade;

  it("converts a Core-timeline deadline to the local clock, whichever way the clocks differ", () => {
    const local = Date.now();
    const remaining = 3_600_000;
    for (const skew of [-300_000, 0, 300_000]) {
      const clock = { coreNow: () => local + skew };
      const deadline = localDeadlineFor(local + skew + remaining, clock);
      expect(deadline).toBeGreaterThanOrEqual(local + remaining);
      expect(deadline).toBeLessThan(local + remaining + 5_000);
    }
    expect(localDeadlineFor(local - 1_000, { coreNow: () => local })).toBeLessThan(local + 5_000);
  });

  it("renews after the assignment expiry while Core's verified authority is still live", async () => {
    let currentNow = () => Date.parse("2026-09-10T00:00:00Z");
    const core = fakeCore(() => currentNow());
    const f = await sessionFixture(capabilityWork, undefined, undefined, {}, { redeemCapabilityToken: core.redeem });
    try {
      currentNow = () => f.clock.coreNow();
      f.advance(2 * 3_600_000);
      expect(f.clock.coreNow()).toBeGreaterThan(Date.parse(capabilityWork.expiresAt));
      // Core's verified checks carried the local record past the issued hour.
      const liveUntil = f.clock.coreNow() + 3_600_000;
      await f.journal.assignments.put({ ...f.journal.assignments.get("assignment:1")!, expiresAt: new Date(liveUntil).toISOString() });
      const renewed = await facadeOf(f.session).refresh(true, "timer");
      // The claim redemption keeps its own expiry bound; renewal uses live authority.
      expect(core.attempts[0]).toEqual({ deadlineAtMs: undefined, reachedCore: true });
      expect(core.attempts.at(-1)).toEqual({ deadlineAtMs: liveUntil, reachedCore: true });
      expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.parse(capabilityWork.expiresAt));
    } finally { await f.session.close("cancelled"); }
  });

  it("keeps a finished turn's output going after its platform tools stop, and closes as completed once Core accepts it", async () => {
    const receipt = { version: 1 as const, acceptanceId: "acceptance", invocationRef: "invocation",
      binding: { workspaceId: "tenant", instanceId: "instance", sessionId: "session", assignmentId: "assignment", attempt: 1 },
      claimId: "claim", resultId: "result", resultDigest: `sha256:${"a".repeat(64)}`, inputSelectionDigest: `sha256:${"b".repeat(64)}`,
      baseRevision: "base", acceptedAt: new Date().toISOString() };
    let accepting = false;
    const acceptDeliveryOutput = vi.fn<(authority: { claimId: string; invocationRef: string }) => Promise<RemoteDeliveryAcceptanceReceipt>>(async () => {
      if (accepting) return receipt;
      throw new RemoteInstanceError("temporarily_unavailable", "refused", { retryable: true, diagnostic: "response_transient_503" });
    });
    const issued = { mcpServer: { name: "konteks-platform", url: "https://mcp.example/mcp", headers: [{ name: "authorization", value: "Bearer capability" }] },
      expiresAt: new Date(Date.parse("2026-09-10T00:00:00Z") + 3_600_000).toISOString() };
    const redeem = vi.fn<() => Promise<CapabilityTokenIssue>>().mockResolvedValueOnce(issued)
      .mockRejectedValue(new RemoteInstanceError("capability_unavailable", "No longer issued"));
    const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const f = await sessionFixture(capabilityWork, acceptDeliveryOutput, logger, {}, { redeemCapabilityToken: redeem });
    await f.session.onToRuntime(f.envelope);
    const handedIn = f.session.onRunnerEvent({ kind: "prompt_result", acpSessionRef: "acp", requestId: "request", result: { stopReason: "end_turn" } } as never);
    await vi.waitFor(() => expect(acceptDeliveryOutput).toHaveBeenCalled());
    await expect(facadeOf(f.session).refresh(true, "timer")).rejects.toMatchObject({ code: "capability_unavailable" });
    expect(f.session.isClosed).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: "mcp_capability.owner_stop_deferred" }), expect.any(String));
    accepting = true;
    await handedIn;
    expect(f.session.isClosed).toBe(true);
    expect(f.send.mock.calls.at(-1)?.[0].body).toMatchObject({ kind: "session_closed", reason: "completed" });
  });

  it("stops renewal and closes the session once that authority has ended", async () => {
    let currentNow = () => Date.parse("2026-09-10T00:00:00Z");
    const core = fakeCore(() => currentNow());
    const f = await sessionFixture(capabilityWork, undefined, undefined, {}, { redeemCapabilityToken: core.redeem });
    try {
      currentNow = () => f.clock.coreNow();
      f.advance(2 * 3_600_000);
      const facade = facadeOf(f.session);
      await expect(facade.refresh(true, "timer")).rejects.toMatchObject({ code: "temporarily_unavailable" });
      expect(core.attempts).toEqual([
        { deadlineAtMs: undefined, reachedCore: true },
        { deadlineAtMs: Date.parse(capabilityWork.expiresAt), reachedCore: false },
      ]);
      expect(f.session.isClosed).toBe(true);
      expect(f.send.mock.calls.at(-1)?.[0].body).toMatchObject({ kind: "session_closed", assignmentId: "assignment", reason: "agent_exited" });
      // A closed owner never asks Core again.
      await expect(facade.refresh(true, "timer")).rejects.toMatchObject({ code: "capability_unavailable" });
      expect(core.attempts).toHaveLength(2);
    } finally { await f.session.close("cancelled"); }
  });
});

async function qaAnswerFixture(
  method: "session/request_permission" | "elicitation/create",
  delivered: boolean,
  isCurrent: () => boolean,
  capture: boolean,
) {
  const broker = new PermissionBroker({
    clock: new FixedClock(Date.parse("2026-09-10T00:00:00Z")),
    deadlineSeconds: () => 60,
    onTimeout: async () => undefined,
  });
  const work: RemoteWorkAssignment = {
    ...deliveryTurn,
    kind: "validation",
    agentRoute: {
      ...deliveryTurn.agentRoute,
      requiredRole: "qa",
      ...(capture ? { mcpCapabilityTokenRef: "capability" } : {}),
    },
  };
  const f = await sessionFixture(
    work,
    undefined,
    undefined,
    {},
    {
      broker,
      ...(capture
        ? {
            redeemCapabilityToken: async () => ({
              mcpServer: {
                name: "konteks-platform",
                url: "https://mcp.example/mcp",
                headers: [{ name: "authorization", value: "Bearer fixture" }],
              },
              expiresAt,
            }),
          }
        : {}),
    },
  );
  const currentOwner = { channelOwners: new Map([["session:session", f.session]]) };
  if (!("deliveryIdentity" in f.claims) || !("consumeDeliveryExecution" in f.client))
    throw new Error("Delivery fixture is required");
  f.claims.deliveryIdentity.requiredRuntimeRole = "qa";
  f.claims.deliveryIdentity.routeId = "qa";
  f.envelope.permit = signed(f.claims);
  if (capture) await f.session.onToRuntime(f.envelope);
  const answer = permissionOperation(f.claims, method, "result", true),
    { body, verifier } = signedPermissionDelivery(f.clock, answer.operation);
  const pending = broker.defer({
    acpSessionRef: "acp",
    requestId: "pending",
    assignmentId: "assignment",
    attempt: 1,
    agentId: "codex",
    sanitized:
      method === "session/request_permission"
        ? {
            kind: "permission",
            requestDigest: "b".repeat(43),
            params: {
              title: "Review tool",
              options: [
                { optionId: "allow", name: "Allow once", kind: "allow_once" },
                { optionId: "reject", name: "Reject", kind: "reject_once" },
              ],
            },
          }
        : {
            kind: "elicitation",
            requestDigest: "b".repeat(43),
            isSignIn: false,
            params: { message: "Review input", requestedSchema: {} },
          },
  });
  await f.journal.pendingRequests.put({
    acpSessionRef: "acp",
    id: pending.requestId,
    method,
    direction: "issued",
    openedAt: pending.raisedAt,
    closedAt: null,
    deadlineAt: pending.deadlineAt,
    requestDigest: pending.sanitized.requestDigest,
  });
  f.runner.answer.mockResolvedValue({ delivered });
  f.client.consumeDeliveryExecution.mockResolvedValue({
    outcome: "admitted",
    admissionId: "answer-admission",
    receipt: signed({
      ...answer.claims,
      aud: "konteks:delivery-execution-admission",
      admissionId: "answer-admission",
      admittedAt: f.clock.nowIso(),
      checkExpiresAt: new Date(f.clock.coreNow() + 30000).toISOString(),
    }),
  });
  const receiver = new PermissionAnswerReceiver({
    verifier,
    core: f.client,
    coreProducer: "core-answer",
    now: () => f.clock.coreNow(),
    captureConnection: () => ({
      instanceId: "instance",
      workspaceId: "tenant",
      runnerIncarnation: "runner",
      connectionEpoch: 1,
      leaseExpiresAt: expiresAt,
      assertCurrent: () => {
        if (!isCurrent())
          throw new RemoteInstanceError("execution_fenced", "Captured answer owner changed.");
      },
    }),
    deliver: (operation, claims, current) =>
      WorkOrchestrator.prototype.onPermissionAnswer.call(
        currentOwner as never,
        operation,
        claims,
        current,
      ),
  });
  const authorizationState = () =>
    f.journal.pendingRequests.get("acp:issued:pending")?.authorization?.state;
  return {
    f,
    broker,
    body,
    receiver,
    authorizationState,
    consumeDeliveryExecution: f.client.consumeDeliveryExecution,
  };
}

/** Pause the real capture journal write after its actual Codex call and hash were resolved. */
async function coordinationCaptureBarrier(f: SessionFixture) {
  const tool = "platform__coordination__send";
  const args = {
    target: { kind: "ticket", id: "TKT-2" },
    kind: "question",
    body: "Which interface?",
  };
  await f.session.onRunnerEvent({
    kind: "session_update",
    acpSessionRef: "acp",
    params: {
      sessionId: "acp",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "provider-call",
        rawInput: { server: "konteks-platform", tool, arguments: args },
        _meta: { is_mcp_tool_call: true },
      },
    },
  } as never);
  // As the agent runner forwards it: the bridge's own session id removed.
  const request = {
    toolCall: { toolCallId: "provider-call", kind: "other" },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    _meta: { is_mcp_tool_approval: true },
  } as RequestPermissionRequest;
  (
    f.session as unknown as { pendingToolPermissions: Map<string, RequestPermissionRequest> }
  ).pendingToolPermissions.set("pending", request);
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = f.journal.coordinationInvocations.update.bind(f.journal.coordinationInvocations);
  const write = vi
    .spyOn(f.journal.coordinationInvocations, "update")
    .mockImplementationOnce(async (...args) => {
      enter();
      await paused;
      return original(...args);
    });
  return { entered, release, write };
}

it.each([
  ["session/request_permission", true],
  ["elicitation/create", true],
  ["session/request_permission", false],
] as const)(
  "a QA %s answer is completed only after the actual runner reports delivered=%s",
  async (method, delivered) => {
    const { f, broker, body, receiver, authorizationState, consumeDeliveryExecution } =
      await qaAnswerFixture(method, delivered, () => true, false);
    if (delivered) {
      await receiver.receive(body);
      await receiver.receive(body);
      expect(authorizationState()).toBe("completed");
    } else {
      await expect(receiver.receive(body)).rejects.toMatchObject({ code: "operation_interrupted" });
      expect(authorizationState()).toBe("dispatch_started");
    }
    const expectedAnswer =
      method === "session/request_permission"
        ? { outcome: { outcome: "selected", optionId: "allow" } }
        : { action: "cancel" };
    expect(f.runner.answer).toHaveBeenCalledExactlyOnceWith("acp", "pending", expectedAnswer);
    expect(consumeDeliveryExecution).toHaveBeenCalledOnce();
    expect(f.client.consumeExecution).not.toHaveBeenCalled();
    broker.cancelSession("acp");
  },
);

it.each(["connection", "permit_expiry"] as const)(
  "rechecks the current %s fence after genuine coordination capture and before the QA runner answer",
  async (mode) => {
    let current = true;
    const { f, broker, body, receiver, authorizationState, consumeDeliveryExecution } =
      await qaAnswerFixture("session/request_permission", true, () => current, true);
    const barrier = await coordinationCaptureBarrier(f);
    const delivery = receiver.receive(body);
    void delivery.catch(() => undefined);
    try {
      await barrier.entered;
      if (mode === "connection") current = false;
      else f.advance(31_000);
      barrier.release();
      await expect(delivery).rejects.toMatchObject({
        code: mode === "connection" ? "execution_fenced" : "permission_denied",
      });
      expect(barrier.write).toHaveBeenCalledOnce();
      expect(f.journal.coordinationInvocations.all()).toEqual([
        expect.objectContaining({
          operationId: "operation",
          toolCallId: "provider-call",
          state: "captured",
        }),
      ]);
      expect(f.runner.answer).not.toHaveBeenCalled();
      expect(authorizationState()).toBe("dispatch_started");
      expect(consumeDeliveryExecution).toHaveBeenCalledTimes(2);
      expect(f.client.consumeExecution).not.toHaveBeenCalled();
    } finally {
      barrier.release();
      barrier.write.mockRestore();
      broker.cancelSession("acp");
      await f.session.close("cancelled");
    }
  },
);

async function admittedProtocolFailure(failure: Error) {
  const onRuntimeFailure = vi.fn((_fact: unknown, _context: unknown) => undefined);
  const f = await sessionFixture(assignment, undefined, undefined, {}, { onRuntimeFailure });
  const events = new RunnerEventBus();
  const bridge: BridgeProcess = { exited: false, initializeResult: { protocolVersion: 1 }, stderrTail: () => [],
    connection: { newSession: vi.fn(async () => ({ sessionId: "private-rpc-session" })),
      prompt: vi.fn(async () => { throw failure; }), cancel: vi.fn(async () => undefined) } as never,
    stop: vi.fn(async () => undefined) };
  const manager = new SessionManager({ bridge: () => bridge, events, refStore: new InMemorySessionRefStore() });
  const created = await manager.create({ context: { instanceId: "instance", assignmentId: "assignment", attempt: 1, agentId: "codex" },
    cwd: root, mcpServers: [], acpSessionRef: "acp", freshSessionWhenRestoreLost: true });
  expect(created.acpSessionRef).toBe(f.ready.acpSessionRef);
  expect(bridge.connection.newSession).toHaveBeenCalledOnce();
  const handled: Promise<void>[] = [];
  const seen: Array<{ kind: string }> = [];
  const unsubscribe = events.subscribe(event => { seen.push(event); handled.push(f.session.onRunnerEvent(event)); });
  vi.mocked(f.runner.prompt as RunnerPort["prompt"]).mockImplementation(async (ref, id, params) => {
    manager.prompt(ref, id, params as Parameters<SessionManager["prompt"]>[2]);
  });
  await f.session.onToRuntime(f.envelope);
  expect(f.client.consumeExecution).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(seen.some(event => event.kind === "request_error")).toBe(true));
  await Promise.all(handled);
  return { ...f, onRuntimeFailure, seen,
    dispose: async () => { unsubscribe(); manager.closeAll("closed"); await f.session.close("cancelled"); } };
}

/** Core's execution check for the fixture's turn: the delivery route or the Assistant/direct one. */
function checkOf(f: SessionFixture) {
  return ("checkDeliveryExecution" in f.client ? f.client.checkDeliveryExecution : f.client.checkExecution) as ReturnType<typeof vi.fn>;
}

/** The person's Stop: Core's signed session/cancel for this turn, consumed at Core. */
function stopOperation(f: SessionFixture, delivered: boolean) {
  const message = { kind: "acp" as const, method: "session/cancel" as const, params: { sessionId: "acp" } };
  const { requestId: _requestId, ...promptClaims } = f.claims as typeof f.claims & { requestId?: string };
  const claims = { ...promptClaims, operationId: "cancel-operation", permitId: "cancel-permit", method: "session/cancel" as const,
    payloadDigest: computeRemoteExecutionOperationDigest(message) };
  const receipt = signed({ ...claims, aud: delivered ? "konteks:delivery-execution-admission" : "konteks:remote-execution-admission",
    admissionId: "cancel-admission", admittedAt: f.clock.nowIso(), checkExpiresAt: new Date(claims.exp * 1000).toISOString() });
  const consume = ("consumeDeliveryExecution" in f.client && delivered ? f.client.consumeDeliveryExecution : f.client.consumeExecution) as ReturnType<typeof vi.fn>;
  consume.mockResolvedValueOnce({ outcome: "admitted", admissionId: "cancel-admission", receipt });
  return { kind: "authorized_operation", operationId: claims.operationId, permit: signed(claims), message };
}

describe("native session dispatch uses genuine execution admission", () => {
  it("captures genuine SDK protocol evidence through the actual runner prompt boundary", async () => {
    const f = await admittedProtocolFailure(new RequestError(-32042, "private-rpc-message-canary", { detail: "private-rpc-data-canary" }));
    try {
      expect(f.seen).toContainEqual(expect.objectContaining({ kind: "request_error", requestId: "request", code: -32042 }));
      expect(f.onRuntimeFailure).toHaveBeenCalledWith(expect.objectContaining({
        evidence: { kind: "provider_protocol", rpcCode: -32042 },
      }), { assignmentId: "assignment", attempt: 1 });
      expect(JSON.stringify(f.onRuntimeFailure.mock.calls)).not.toMatch(/private-rpc|"message"|"stack"/);
    } finally { await f.dispose(); }
  });

  it.each([
    Object.assign(new Error("private-generic-rpc-canary"), { code: -32603, data: { errno: "EACCES" } }),
    new RemoteInstanceError("agent_auth_required", "private-local-auth-canary"),
  ])("does not promote a manufactured runner code to protocol provenance %#", async failure => {
    const f = await admittedProtocolFailure(failure);
    try {
      const facts = f.onRuntimeFailure.mock.calls.map(([fact]) => fact as { evidence?: { kind?: string } });
      expect(f.onRuntimeFailure).toHaveBeenCalledWith(expect.objectContaining({
        evidence: { kind: "runtime_exception" },
      }), { assignmentId: "assignment", attempt: 1 });
      expect(facts.some(fact => fact.evidence?.kind === "provider_protocol")).toBe(false);
      expect(JSON.stringify(f.onRuntimeFailure.mock.calls)).not.toMatch(/private-|EACCES/);
    } finally { await f.dispose(); }
  });

  it("durably captures a coordination call against the live signed prompt before giving the provider permission", async () => {
    const work = { ...assignment, agentRoute: { ...assignment.agentRoute, mcpCapabilityTokenRef: "capability" } };
    const f = await sessionFixture(work, undefined, undefined, {}, {
      policy: new EvaluatorPolicyResponder({ evaluateToolUse: async () => ({ allowed: true }) }, () => false),
      redeemCapabilityToken: async () => ({ mcpServer: { name: "konteks-platform", url: "https://mcp.example/mcp", headers: [{ name: "authorization", value: "Bearer fixture" }] }, expiresAt }),
    });
    await f.session.onToRuntime(f.envelope);
    const tool = "platform__coordination__send";
    const args = { body: "What is the shared interface?" };
    await f.session.onRunnerEvent({ kind: "session_update", acpSessionRef: "acp", params: { sessionId: "acp", update: { sessionUpdate: "tool_call", toolCallId: "provider-call", rawInput: { server: "konteks-platform", tool, arguments: args }, _meta: { is_mcp_tool_call: true } } } } as never);
    f.runner.answer.mockImplementationOnce(async () => {
      const recovered = new SupervisorJournal(root); await recovered.load();
      expect(recovered.coordinationInvocations.all()).toEqual([expect.objectContaining({ operationId: "operation", toolCallId: "provider-call", assignmentId: "assignment", attempt: 1, state: "captured" })]);
      return { delivered: true };
    });
    await f.session.onRunnerEvent({ kind: "permission_request", acpSessionRef: "acp", requestId: "approval", params: { toolCall: { toolCallId: "provider-call", kind: "other" }, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }, { optionId: "deny", kind: "reject_once", name: "Deny" }], _meta: { is_mcp_tool_approval: true } } } as never);
    expect(f.runner.answer).toHaveBeenCalledWith("acp", "approval", { outcome: { outcome: "selected", optionId: "allow" } });
    await f.session.close("cancelled");
  });
  it.each(["execution_fenced", "temporarily_unavailable"] as const)("stops an admitted running delivery when its next check returns %s", async code => {
    const f = await sessionFixture(deliveryTurn);
    await f.session.onToRuntime(f.envelope);
    expect(f.runner.prompt).toHaveBeenCalledOnce();
    const check = checkOf(f);
    const checks = check.mock.calls.length;
    check.mockRejectedValue(new RemoteInstanceError(code, "Memory readiness unavailable", { retryable: code === "temporarily_unavailable" }));
    await f.session.onToRuntime(stopOperation(f, true));
    expect(f.session.isClosed).toBe(true);
    expect(f.runner.cancel).toHaveBeenCalledExactlyOnceWith("acp");
    expect(check).toHaveBeenCalledTimes(checks);
    expect(f.send.mock.calls.at(-1)?.[0].body).toEqual({ kind: "session_closed", assignmentId: "assignment", reason: "cancelled" });
    expect(closedSessionResult(f.session, "cancelled")).toMatchObject({ class: "cancelled", reason: "user_cancelled" });
  });

  it("does not stop a running delivery when Core refuses cancellation admission", async () => {
    const f = await sessionFixture(deliveryTurn);
    await f.session.onToRuntime(f.envelope);
    const stop = stopOperation(f, true);
    f.client.consumeDeliveryExecution.mockReset().mockRejectedValue(new RemoteInstanceError("execution_fenced", "Wrong cancellation authority"));
    await expect(f.session.onToRuntime(stop)).rejects.toMatchObject({ code: "execution_fenced" });
    expect(f.session.isClosed).toBe(false);
    expect(f.runner.cancel).not.toHaveBeenCalled();
  });

  it("closes a prepared delivery assignment after its authorized pre-prompt cancellation", async () => {
    const work = { ...assignment, kind: "delivery" as const, taskId: "task", correlationId: "invocation",
      agentRoute: { agentId: "codex", requiredRole: "generator" as const, sessionConfig: { model: "model-a" } },
      source: { kind: "harness_delivery" as const, portability: "instance_bound" as const, ownerInstanceId: "instance", executionSessionId: "session",
        repositoryId: "https://git.example.com/acme/store", modelBinding: { canonicalProviderId: "openai", canonicalModelId: "model-a" },
        turn: { invocationId: "invocation", dispatchGeneration: 0 } } };
    const f = await sessionFixture(work);
    const message = { kind: "acp" as const, method: "session/cancel" as const, params: { sessionId: "acp" } };
    const { requestId: _requestId, ...promptClaims } = f.claims;
    const claims = { ...promptClaims, operationId: "cancel-operation", method: "session/cancel" as const,
      payloadDigest: computeRemoteExecutionOperationDigest(message) };
    f.client.consumeDeliveryExecution.mockResolvedValueOnce({ outcome: "admitted", admissionId: "cancel-admission",
      receipt: signed({ ...claims, aud: "konteks:delivery-execution-admission", admissionId: "cancel-admission",
        admittedAt: f.clock.nowIso(), checkExpiresAt: new Date(claims.exp * 1000).toISOString() }) });
    await f.session.onToRuntime({ kind: "authorized_operation", operationId: claims.operationId,
      permit: signed(claims), message });
    expect(f.runner.cancel).toHaveBeenCalledExactlyOnceWith("acp");
    expect(f.send.mock.calls.at(-1)?.[0].body).toEqual({
      kind: "session_closed", assignmentId: "assignment", reason: "cancelled",
    });
  });

  it("withholds delivery completion until the exact generated output is durably accepted", async () => {
    const accepted = Promise.withResolvers<RemoteDeliveryAcceptanceReceipt>();
    const acceptDeliveryOutput = vi.fn(() => accepted.promise);
    const work = { ...assignment, kind: "delivery" as const, taskId: "task", correlationId: "invocation",
      agentRoute: { agentId: "codex", requiredRole: "generator" as const, sessionConfig: { model: "model-a" } },
      source: { kind: "harness_delivery" as const, portability: "instance_bound" as const, ownerInstanceId: "instance", executionSessionId: "session",
        repositoryId: "https://git.example.com/acme/store", modelBinding: { canonicalProviderId: "openai", canonicalModelId: "model-a" },
        turn: { invocationId: "invocation", dispatchGeneration: 0 } } };
    const f = await sessionFixture(work, acceptDeliveryOutput);
    await f.session.onToRuntime(f.envelope);
    const completion = f.session.onRunnerEvent({ kind: "prompt_result", acpSessionRef: "acp", requestId: "request", result: { stopReason: "end_turn" } } as never);
    await vi.waitFor(() => expect(acceptDeliveryOutput).toHaveBeenCalledWith(expect.objectContaining({ claimId: "claim", invocationRef: "invocation",
      completion: expect.objectContaining({ kind: "acp_result", id: "request" }) })));
    expect(f.send).not.toHaveBeenCalled();
    expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("dispatch_started");
    const receipt = { version: 1 as const, acceptanceId: "acceptance", invocationRef: "invocation",
      binding: { workspaceId: "tenant", instanceId: "instance", sessionId: "session", assignmentId: "assignment", attempt: 1 },
      claimId: "claim", resultId: "result", resultDigest: `sha256:${"a".repeat(64)}`, inputSelectionDigest: `sha256:${"b".repeat(64)}`,
      baseRevision: "base", acceptedAt: f.clock.nowIso() };
    accepted.resolve(receipt);
    await completion;
    expect(f.send.mock.calls.map(call => call[0].body)).toContainEqual(expect.objectContaining({ kind: "acp_result", id: "request" }));
    expect(f.send.mock.calls.at(-1)?.[0].body).toMatchObject({ kind: "session_closed", reason: "completed" });
    expect(f.session.deliveryAcceptanceReceipt()).toEqual(receipt);
    expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("completed");
  });

  // The retry line carried no cause, so a Core refusal repeated 120+
  // times looked like a transport stall from the connector log.
  it("names the refusal code when a durable delivery output hand-back is retried", async () => {
    const receipt = { version: 1 as const, acceptanceId: "acceptance", invocationRef: "invocation",
      binding: { workspaceId: "tenant", instanceId: "instance", sessionId: "session", assignmentId: "assignment", attempt: 1 },
      claimId: "claim", resultId: "result", resultDigest: `sha256:${"a".repeat(64)}`, inputSelectionDigest: `sha256:${"b".repeat(64)}`,
      baseRevision: "base", acceptedAt: new Date().toISOString() };
    const acceptDeliveryOutput = vi.fn<(authority: { claimId: string; invocationRef: string }) => Promise<RemoteDeliveryAcceptanceReceipt>>()
      .mockRejectedValueOnce(new RemoteInstanceError("capability_unavailable", "refused", { diagnostic: "response_status_invalid" }))
      .mockResolvedValueOnce(receipt);
    const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const work = { ...assignment, kind: "delivery" as const, taskId: "task", correlationId: "invocation",
      agentRoute: { agentId: "codex", requiredRole: "generator" as const, sessionConfig: { model: "model-a" } },
      source: { kind: "harness_delivery" as const, portability: "instance_bound" as const, ownerInstanceId: "instance", executionSessionId: "session",
        repositoryId: "https://git.example.com/acme/store", modelBinding: { canonicalProviderId: "openai", canonicalModelId: "model-a" },
        turn: { invocationId: "invocation", dispatchGeneration: 0 } } };
    const f = await sessionFixture(work, acceptDeliveryOutput, logger);
    await f.session.onToRuntime(f.envelope);
    await f.session.onRunnerEvent({ kind: "prompt_result", acpSessionRef: "acp", requestId: "request", result: { stopReason: "end_turn" } } as never);
    expect(acceptDeliveryOutput).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ transferAttempt: 1, code: "capability_unavailable",
      diagnostic: "response_status_invalid" }), "durable delivery output retained for retry");
  });

  // 10-30: seven attempts stopped locally before Core's output client, and
  // the reason sat only in a connector log Konteks could not read.
  it("reports a retained delivery output retry as a turn runtime failure on attempts 1 and 12 only", async () => {
    const receipt = { version: 1 as const, acceptanceId: "acceptance", invocationRef: "invocation",
      binding: { workspaceId: "tenant", instanceId: "instance", sessionId: "session", assignmentId: "assignment", attempt: 1 },
      claimId: "claim", resultId: "result", resultDigest: `sha256:${"a".repeat(64)}`, inputSelectionDigest: `sha256:${"b".repeat(64)}`,
      baseRevision: "base", acceptedAt: new Date().toISOString() };
    const refusal = () => {
      const error = new OutputCaptureRefusal("git_timeout", { gitStep: "ls_files" });
      tagDeliveryOutputStage(error, "output_capture");
      return error;
    };
    const acceptDeliveryOutput = vi.fn<(authority: { claimId: string; invocationRef: string }) => Promise<RemoteDeliveryAcceptanceReceipt>>();
    for (let attempt = 0; attempt < 12; attempt += 1) acceptDeliveryOutput.mockRejectedValueOnce(refusal());
    acceptDeliveryOutput.mockResolvedValueOnce(receipt);
    const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
    // The transfer attempt each report followed: Core was asked that many times.
    const reportedAfter: number[] = [];
    const onRuntimeFailure = vi.fn((_fact: unknown, _context: unknown) => { reportedAfter.push(acceptDeliveryOutput.mock.calls.length); });
    const f = await sessionFixture(deliveryTurn, acceptDeliveryOutput, logger, {}, { onRuntimeFailure });
    await f.session.onToRuntime(f.envelope);
    vi.useFakeTimers();
    try {
      const completion = f.session.onRunnerEvent({ kind: "prompt_result", acpSessionRef: "acp", requestId: "request", result: { stopReason: "end_turn" } } as never);
      while (acceptDeliveryOutput.mock.calls.length < 13) await vi.advanceTimersByTimeAsync(1_000);
      await completion;
    } finally {
      vi.useRealTimers();
    }
    expect(reportedAfter).toEqual([1, 12]);
    const fact = { phase: "turn", stage: "delivery_output_capture_git_ls_files", code: "git_timeout",
      evidence: { kind: "runtime_condition" }, retryable: true };
    expect(onRuntimeFailure.mock.calls).toEqual([[fact, { assignmentId: "assignment", attempt: 1 }], [fact, { assignmentId: "assignment", attempt: 1 }]]);
    const retained = logger.warn.mock.calls.filter(([, message]) => message === "durable delivery output retained for retry").map(([fields]) => fields);
    expect(retained).toEqual([1, 12].map(transferAttempt => expect.objectContaining({ transferAttempt, code: "capability_unavailable",
      diagnostic: "git_timeout", stage: "delivery_output_capture_git_ls_files" })));
  });

  it("never falls back to bare ACP or borrowed Assistant permits for prepared delivery", async () => {
    const f = await sessionFixture({ ...assignment, kind: "delivery", correlationId: "invocation",
      agentRoute: { agentId: "codex", requiredRole: "generator", sessionConfig: { model: "model-a" } },
      source: { kind: "harness_delivery", portability: "instance_bound", ownerInstanceId: "instance", executionSessionId: "session",
        repositoryId: "https://git.example.com/acme/store", modelBinding: { canonicalProviderId: "openai", canonicalModelId: "model-a" },
        turn: { invocationId: "invocation", dispatchGeneration: 0 } } });
    await expect(f.session.onToRuntime(message)).rejects.toThrow();
    await expect(f.session.onToRuntime(f.envelope)).rejects.toThrow();
    expect(f.runner.prompt).not.toHaveBeenCalled();
    expect(f.client.consumeExecution).not.toHaveBeenCalled();
  });
  it("refuses executable ACP on the dedicated Core answer entry before consumption", async () => {
    const f = await sessionFixture();
    await expect(f.session.onCorePermissionAnswer(f.envelope, () => {})).rejects.toMatchObject({ code: "operation_conflict" });
    expect(f.client.consumeExecution).not.toHaveBeenCalled();
    expect(f.runner.prompt).not.toHaveBeenCalled();
  });
  it("fences an admitted native prompt waiting on local input preparation before settling recovery", async () => {
    const f = await sessionFixture();
    const preparation = Promise.withResolvers<void>();
    f.beforePrompt.mockImplementationOnce(() => preparation.promise);
    const request = f.session.onToRuntime(f.envelope);
    await vi.waitFor(() => expect(f.beforePrompt).toHaveBeenCalledTimes(1));
    let stopped = false;
    const stop = f.session.stopForRecovery().then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false);
    preparation.resolve(); await request; await stop;
    expect(f.runner.prompt).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("denied");
  });
  it.each([assignment, onboardingTurn])("$kind rejects bare ACP and dispatches a verified operation only once, preserving local skill injection", async work => {
    const f = await sessionFixture(work);
    await expect(f.session.onToRuntime(message)).rejects.toMatchObject({ code: "operation_permit_required" });
    await f.session.onToRuntime(f.envelope);
    expect(f.runner.prompt).toHaveBeenCalledWith("acp", "request", { sessionId: "acp", prompt: [{ type: "text", text: "trusted local skill" }, { type: "text", text: "hello" }] });
    await f.session.onToRuntime(f.envelope);
    expect(f.runner.prompt).toHaveBeenCalledTimes(1);
    await f.session.onRunnerEvent({ kind: "prompt_result", acpSessionRef: "acp", requestId: "request", result: { stopReason: "end_turn" } } as never);
    const completion = f.journal.pendingRequests.get("acp:received:request")?.authorization?.completion;
    expect(completion).toMatchObject({ kind: "acp_result", id: "request" });
    expect(f.send.mock.calls.map(call => call[0].body)).toContainEqual(completion);
    // end_turn now seals the native turn and closes the assignment; a late
    // duplicate must still never redispatch the verified operation.
    f.advance(31_000); await f.session.onToRuntime(f.envelope);
    expect(f.runner.prompt).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls.map(call => call[0].body)).toContainEqual({ kind: "session_closed", assignmentId: "assignment", reason: "completed" });
  });

  it.each(["workspaceId", "instanceId", "sessionId", "turnRef", "assignmentId", "claimId", "runnerIncarnation"])("onboarding conversation refuses a foreign %s before consumption", async field => {
    const f = await sessionFixture(onboardingTurn);
    await expect(f.session.onToRuntime({ ...f.envelope, permit: signed({ ...f.claims, [field]: "foreign" }) })).rejects.toThrow();
    expect(f.client.consumeExecution).not.toHaveBeenCalled();
    expect(f.runner.prompt).not.toHaveBeenCalled();
  });

  it("onboarding conversation rejects a tampered prompt and invalid signature before consumption", async () => {
    const f = await sessionFixture(onboardingTurn);
    await expect(f.session.onToRuntime({ ...f.envelope, message: { ...message, id: "tampered" } })).rejects.toThrow();
    await expect(f.session.onToRuntime({ ...f.envelope, permit: signed(f.claims, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey) })).rejects.toThrow();
    expect(f.client.consumeExecution).not.toHaveBeenCalled();
    expect(f.runner.prompt).not.toHaveBeenCalled();
  });

  it("ends an onboarding conversation on a signed Stop before any prompt, without starting one", async () => {
    const f = await sessionFixture(onboardingTurn);
    await f.session.onToRuntime(stopOperation(f, false));
    expect(f.runner.cancel).toHaveBeenCalledExactlyOnceWith("acp");
    expect(f.runner.prompt).not.toHaveBeenCalled();
    expect(f.journal.pendingRequests.all()).toContainEqual(expect.objectContaining({
      authorization: expect.objectContaining({ state: "denied", claims: expect.objectContaining({ method: "session/cancel" }) }),
    }));
    expect(f.send.mock.calls.at(-1)?.[0].body).toEqual({
      kind: "session_closed", assignmentId: "assignment", reason: "cancelled",
    });
  });

  it("ends a ready turn whose prompt never arrives as a relay replay gap", async () => {
    const f = await sessionFixture(onboardingTurn, undefined, undefined, {}, { firstPromptWaitMs: 50 });
    const closes = () => f.send.mock.calls.map(call => call[0].body).filter(body => body.kind === "session_closed");
    expect(closes()).toEqual([]);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(f.runner.prompt).not.toHaveBeenCalled();
    expect(closes()).toEqual([{ kind: "session_closed", assignmentId: "assignment", reason: "relay_replay_gap" }]);
  });

  it.each([false, true])("admits a direct prompt only with Core's permit and keeps its text first (attachments: %s)", async (attachments) => {
    const direct: RemoteWorkAssignment = { ...assignment, kind: "direct", agentRoute: { agentId: "codex", requiredRole: "assistant" },
      source: { kind: "direct_session", portability: "instance_bound", ownerInstanceId: "instance", sessionId: "session", turnRef: "turn" } };
    const inputs: Partial<RelayedSessionDeps> = attachments ? {
      prepareInputs: async () => ({
        binding: { workspaceId: "tenant", instanceId: "instance", sessionId: "session", assignmentId: "assignment", attempt: 1 },
        cwd: root, skillInstructions: "trusted local skill", hasDirectAttachments: true, beforePrompt: async () => undefined,
      }),
    } : {};
    const f = await sessionFixture(direct, undefined, undefined, {}, inputs);
    // No platform tools and no result tool: the agent is given no MCP server.
    expect(f.runner.createSession).toHaveBeenCalledWith(expect.objectContaining({ mcpServers: [] }), undefined);
    const typed = { kind: "acp" as const, method: "session/prompt" as const, id: "request", params: { sessionId: "acp", prompt: [{ type: "text" as const, text: "/review the last change" }] } };
    await expect(f.session.onToRuntime(typed)).rejects.toMatchObject({ code: "operation_permit_required" });
    const claims = { ...f.claims, payloadDigest: computeRemoteExecutionOperationDigest(typed) };
    f.client.consumeExecution.mockResolvedValueOnce({ outcome: "admitted", admissionId: "admission",
      receipt: signed({ ...claims, aud: "konteks:remote-execution-admission", admissionId: "admission", admittedAt: f.clock.nowIso(), checkExpiresAt: "2026-09-10T00:00:30Z" }) });
    await f.session.onToRuntime({ kind: "authorized_operation", operationId: "operation", permit: signed(claims), message: typed });
    // Direct prompts never receive organization skill instructions. A staged file
    // notice follows the original message, so the slash command stays first.
    const prompt = [...typed.params.prompt];
    if (attachments) prompt.push({
      type: "text", text: "The user attached files for this turn. They are under attachments/ in the working directory.",
    });
    expect(f.runner.prompt).toHaveBeenCalledExactlyOnceWith("acp", "request", { sessionId: "acp", prompt });
    await f.session.onRunnerEvent({ kind: "prompt_result", acpSessionRef: "acp", requestId: "request", result: { stopReason: "end_turn" } } as never);
    expect(f.send.mock.calls.map(call => call[0].body)).toContainEqual({ kind: "session_closed", assignmentId: "assignment", reason: "completed" });
  });

  it("keeps a turn whose prompt arrived running past the first-prompt bound", async () => {
    const f = await sessionFixture(assignment, undefined, undefined, {}, { firstPromptWaitMs: 50 });
    await f.session.onToRuntime(f.envelope);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(f.runner.prompt).toHaveBeenCalledOnce();
    expect(f.session.isClosed).toBe(false);
    expect(f.send.mock.calls.map(call => call[0].body)).not.toContainEqual(expect.objectContaining({ kind: "session_closed" }));
  });

  it("denies a second prompt on a busy session before dispatch and leaves the running turn alone", async () => {
    const f = await sessionFixture();
    const second = { kind: "acp" as const, method: "session/prompt" as const, id: "request-2", params: { sessionId: "acp", prompt: [{ type: "text" as const, text: "hello again" }] } };
    const claims = { ...f.claims, operationId: "operation-2", permitId: "permit-2", requestId: "request-2", payloadDigest: computeRemoteExecutionOperationDigest(second) };
    await f.session.onToRuntime(f.envelope);
    f.client.consumeExecution.mockResolvedValueOnce({ outcome: "admitted", admissionId: "admission-2",
      receipt: signed({ ...claims, aud: "konteks:remote-execution-admission", admissionId: "admission-2", admittedAt: f.clock.nowIso(), checkExpiresAt: "2026-09-10T00:00:30Z" }) });
    await f.session.onToRuntime({ kind: "authorized_operation", operationId: "operation-2", permit: signed(claims), message: second });
    expect(f.runner.prompt).toHaveBeenCalledOnce();
    expect(f.runner.prompt).toHaveBeenCalledWith("acp", "request", expect.anything());
    expect(f.journal.pendingRequests.get("acp:received:request-2")?.authorization).toMatchObject({ state: "denied",
      completion: { kind: "acp_error", id: "request-2", error: { class: "invalid_params", retryable: false } } });
    expect(f.session.isClosed).toBe(false);
    expect(f.runner.cancel).not.toHaveBeenCalled();
    expect(f.send.mock.calls.map(call => call[0].body)).toEqual([expect.objectContaining({ kind: "acp_error", id: "request-2" })]);
    // The first turn ends normally: the claim's report settles both operations,
    // one completed and one denied, and none interrupted.
    await f.session.onRunnerEvent({ kind: "prompt_result", acpSessionRef: "acp", requestId: "request", result: { stopReason: "end_turn" } } as never);
    expect(f.send.mock.calls.map(call => call[0].body)).toContainEqual({ kind: "session_closed", assignmentId: "assignment", reason: "completed" });
    const dispositions = await terminalOperationDispositions(f.journal, "assignment", 1, "claim");
    expect(dispositions.map(item => [item.operationId, item.state]).sort()).toEqual([["operation", "completed"], ["operation-2", "denied"]]);
  });

  it("settles a prompt the runner refused as busy as a denial without closing the session", async () => {
    const f = await sessionFixture();
    f.runner.prompt.mockRejectedValueOnce(new RemoteInstanceError("operation_conflict", "Another prompt is already running on this session."));
    await f.session.onToRuntime(f.envelope);
    expect(f.journal.pendingRequests.get("acp:received:request")?.authorization).toMatchObject({ state: "denied",
      completion: { kind: "acp_error", id: "request", error: { class: "invalid_params" } } });
    expect(f.session.isClosed).toBe(false);
    expect(f.send.mock.calls.map(call => call[0].body)).toEqual([expect.objectContaining({ kind: "acp_error", id: "request" })]);
  });

  it("persists preparation rejection before replying", async () => {
    const f = await sessionFixture(); f.beforePrompt.mockRejectedValueOnce(new Error("local input unavailable"));
    await f.session.onToRuntime(f.envelope);
    expect(f.runner.prompt).not.toHaveBeenCalled();
    expect(f.journal.pendingRequests.get("acp:received:request")?.authorization).toMatchObject({ state: "denied", completion: { kind: "acp_error" } });
    await f.session.onToRuntime(f.envelope); expect(f.beforePrompt).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an Assistant", assignment, "temporarily_unavailable", "Core request failed", true],
    ["an Assistant", assignment, "execution_authority_unavailable", "Assistant delegation authority is unavailable", false],
    ["a direct", directTurn, "temporarily_unavailable", "Core request failed", true],
  ] as const)("waits out %s turn's transient %s check before dispatch, then dispatches the prompt once (D89)", async (_turn, work, code, text, retryable) => {
    const f = await sessionFixture(work); vi.useFakeTimers();
    f.client.checkExecution.mockRejectedValueOnce(new RemoteInstanceError(code, text, { retryable }));
    // The relay frame is released while the prompt waits, so frames behind it are heard.
    await f.session.onToRuntime(f.envelope);
    await vi.advanceTimersByTimeAsync(999);
    expect(f.runner.prompt).not.toHaveBeenCalled();
    expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("admitted");
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(f.runner.prompt).toHaveBeenCalledOnce());
    expect(f.client.checkExecution).toHaveBeenCalledTimes(2);
    expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("dispatch_started");
    expect(f.send).not.toHaveBeenCalled();
    expect(f.session.isClosed).toBe(false);
  });

  it("releases the prompt's relay frame once its inputs recheck is slow, so a stuck recheck holds nothing behind it (D172)", async () => {
    const f = await sessionFixture(directTurn); vi.useFakeTimers();
    let finishRecheck!: () => void;
    f.beforePrompt.mockImplementation(() => new Promise<void>(resolve => { finishRecheck = resolve; }));
    // After 5 s the frame settles while the recheck is still pending: later frames on the conversation are heard.
    let settled = false;
    const frame = f.session.onToRuntime(f.envelope).then(() => { settled = true; });
    await vi.waitFor(() => expect(f.beforePrompt).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(4_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await frame;
    expect(f.runner.prompt).not.toHaveBeenCalled();
    // The person's Stop is heard at once: the turn ends as stopped while the recheck still hangs.
    await f.session.onToRuntime(stopOperation(f, false));
    expect(f.session.isClosed).toBe(true);
    expect(f.send.mock.calls.map(call => call[0].body)).toEqual([{ kind: "session_closed", assignmentId: "assignment", reason: "cancelled" }]);
    // When the recheck finally returns, the closed session refuses the prompt: nothing reaches the agent.
    finishRecheck();
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("denied"));
    expect(f.runner.prompt).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "drain", "lease_lost"] as const)("ends a pre-dispatch wait on close(%s) and reports that reason, never agent_exited", async reason => {
    const f = await sessionFixture(); vi.useFakeTimers();
    f.client.checkExecution.mockRejectedValue(new RemoteInstanceError("temporarily_unavailable", "Core request failed", { retryable: true }));
    await f.session.onToRuntime(f.envelope);
    await vi.advanceTimersByTimeAsync(120_000);
    const asked = f.client.checkExecution.mock.calls.length;
    expect(asked).toBeGreaterThan(5);
    await f.session.close(reason);
    await vi.waitFor(() => expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("denied"));
    expect(f.runner.prompt).not.toHaveBeenCalled();
    expect(f.send.mock.calls.map(call => call[0].body)).toEqual([{ kind: "session_closed", assignmentId: "assignment", reason }]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.client.checkExecution).toHaveBeenCalledTimes(asked);
  });

  it.each([["delivery", deliveryTurn], ["direct", directTurn], ["onboarding conversation", onboardingTurn]] as const)("ends a %s turn as stopped at once when the person stops it while its first check retries", async (_turn, work) => {
    const f = await sessionFixture(work); vi.useFakeTimers();
    const check = checkOf(f);
    check.mockRejectedValue(new RemoteInstanceError("temporarily_unavailable", "Core request failed", { retryable: true }));
    await f.session.onToRuntime(f.envelope);
    await vi.advanceTimersByTimeAsync(7_000);
    const asked = check.mock.calls.length;
    expect(asked).toBe(4);
    await f.session.onToRuntime(stopOperation(f, work === deliveryTurn));
    // No wait for Core: the turn is closed as the person's cancellation.
    expect(f.session.isClosed).toBe(true);
    await vi.waitFor(() => expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("denied"));
    expect(f.runner.prompt).not.toHaveBeenCalled();
    expect(f.send.mock.calls.map(call => call[0].body)).toEqual([{ kind: "session_closed", assignmentId: "assignment", reason: "cancelled" }]);
    // A person stopped it, so the close named no cause and the report keeps user_cancelled.
    expect(f.session.cancelledReason()).toBeNull();
    expect(closedSessionResult(f.session, "cancelled")).toMatchObject({ class: "cancelled", reason: "user_cancelled" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(check).toHaveBeenCalledTimes(asked);
  });

  it("ends a direct turn at once with the prompt's error when the runner fails it after a waited check", async () => {
    const f = await sessionFixture(directTurn); vi.useFakeTimers();
    f.client.checkExecution.mockRejectedValueOnce(new RemoteInstanceError("temporarily_unavailable", "Core request failed", { retryable: true }));
    f.runner.prompt.mockRejectedValueOnce(new Error("bridge transport failed"));
    await f.session.onToRuntime(f.envelope);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(f.session.isClosed).toBe(true));
    expect(f.runner.prompt).toHaveBeenCalledOnce();
    expect(f.send.mock.calls.map(call => call[0].body)).toEqual([
      { kind: "acp_error", id: "request", method: "session/prompt",
        error: { code: -32603, class: "internal", message: "bridge transport failed", retryable: false } },
      { kind: "session_closed", assignmentId: "assignment", reason: "agent_exited" },
    ]);
  });

  it("keeps the runner's busy refusal after a waited check a denial that leaves the session open", async () => {
    const f = await sessionFixture(directTurn); vi.useFakeTimers();
    f.client.checkExecution.mockRejectedValueOnce(new RemoteInstanceError("temporarily_unavailable", "Core request failed", { retryable: true }));
    f.runner.prompt.mockRejectedValueOnce(new RemoteInstanceError("operation_conflict", "A prompt is already running."));
    await f.session.onToRuntime(f.envelope);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(f.send).toHaveBeenCalled());
    expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("denied");
    expect(f.runner.prompt).toHaveBeenCalledOnce();
    expect(f.session.isClosed).toBe(false);
    expect(f.send.mock.calls.map(call => call[0].body)).toEqual([
      expect.objectContaining({ kind: "acp_error", id: "request", error: expect.objectContaining({ class: "invalid_params" }) }),
    ]);
  });

  it.each([["an Assistant", assignment], ["a direct", directTurn]] as const)("closes %s turn still refused for a transient reason as an interruption, not a failure (D89)", async (_turn, work) => {
    let monotonic = 0;
    // A busy-host pause lapses the verified lease between Core's check and dispatch.
    const f = await sessionFixture(work, undefined, undefined, { monotonicNow: () => monotonic,
      currentRevisionFenceConnection: () => { monotonic += 31_000; return null; } });
    await f.session.onToRuntime(f.envelope);
    expect(f.runner.prompt).not.toHaveBeenCalled();
    expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("denied");
    expect(f.session.isClosed).toBe(true);
    expect(f.send.mock.calls.map(call => call[0].body)).toEqual([
      expect.objectContaining({ kind: "acp_error", id: "request", error: expect.objectContaining({ retryable: true }) }),
      { kind: "session_closed", assignmentId: "assignment", reason: "lease_lost" },
    ]);
  });

  it("closes a native turn on a matched agent prompt error, ignoring unrelated errors", async () => {
    const f = await sessionFixture();
    await f.session.onToRuntime(f.envelope);
    const error = { kind: "request_error", acpSessionRef: "acp", requestId: "unknown", method: "session/prompt",
      code: -32603, class: "internal", message: "failed", retryable: true };
    await f.session.onRunnerEvent(error as never);
    expect(f.session.isClosed).toBe(false);
    await f.session.onRunnerEvent({ ...error, requestId: "request" } as never);
    expect(f.session.isClosed).toBe(true);
    expect(f.runner.closeSession).toHaveBeenCalledOnce();
    expect(f.send.mock.calls.map(call => call[0].body)).toContainEqual({ kind: "session_closed", assignmentId: "assignment", reason: "agent_exited" });
    // An internal error is a plain agent exit.
    expect(f.session.agentFailureReason()).toBeNull();
  });

  it.each(["provider_failure", "agent_auth_required"] as const)("keeps an agent's %s for the terminal result, while the wire still says agent_exited (10-16)", async errorClass => {
    const f = await sessionFixture();
    await f.session.onToRuntime(f.envelope);
    await f.session.onRunnerEvent({ kind: "request_error", acpSessionRef: "acp", requestId: "request", method: "session/prompt",
      code: -32603, class: errorClass, message: "The provider account OpenCode uses is out of credit.", retryable: false } as never);
    expect(f.session.isClosed).toBe(true);
    expect(f.session.agentFailureReason()).toBe(errorClass);
    expect(f.send.mock.calls.map(call => call[0].body)).toContainEqual({ kind: "session_closed", assignmentId: "assignment", reason: "agent_exited" });
  });

  it.each([
    ["provider_quota", "7.15", { routeUnavailable: "provider_quota" }],
    ["provider_quota", "7.14", {}],
    ["model_not_on_account", "7.15", { routeUnavailable: "model_not_on_account" }],
    ["provider_unavailable", "7.16", { routeUnavailable: "provider_unavailable" }],
    ["provider_unavailable", "7.15", {}],
  ] as const)("records an unavailable route and names %s in the relay frame only to a Core at %s", async (cause, version, named) => {
    const f = await sessionFixture(assignment, undefined, undefined, {}, { routeUnavailableSupported: other => routeUnavailableCauseAccepted(version, other) });
    await f.session.onToRuntime(f.envelope);
    await f.session.onRunnerEvent({ kind: "request_error", acpSessionRef: "acp", requestId: "request", method: "session/prompt",
      code: -32603, class: "provider_failure", message: "The provider cannot serve this turn.", retryable: false, routeUnavailable: cause });
    // The terminal reason carries no cause, so it is already accepted from 7.15.
    expect(f.session.agentFailureReason()).toBe("route_unavailable");
    expect(f.send.mock.calls.map(call => call[0].body)).toEqual([
      { kind: "acp_error", id: "request", method: "session/prompt",
        error: { code: -32603, class: "provider_failure", message: "The provider cannot serve this turn.", retryable: false, ...named } },
      { kind: "session_closed", assignmentId: "assignment", reason: "agent_exited" },
    ]);
  });

  it("terminalizes a delivery whose local inputs fail before agent dispatch", async () => {
    const delivery = await deliveryFixture();
    const f = await sessionFixture(delivery.assigned);
    f.beforePrompt.mockRejectedValueOnce(new Error("local input unavailable"));

    await f.session.onToRuntime(f.envelope);

    expect(f.runner.prompt).not.toHaveBeenCalled();
    expect(f.journal.pendingRequests.get("acp:received:request")?.authorization).toMatchObject({
      state: "denied",
      completion: { kind: "acp_error", error: { retryable: false } },
    });
    expect(f.send.mock.calls.map(call => call[0].body)).toEqual([
      expect.objectContaining({ kind: "acp_error", id: "request" }),
      { kind: "session_closed", assignmentId: "assignment", reason: "agent_exited" },
    ]);
    expect(f.runner.closeSession).toHaveBeenCalledOnce();
    expect(f.session.isClosed).toBe(true);

    await f.session.onToRuntime(f.envelope);
    expect(f.beforePrompt).toHaveBeenCalledOnce();
    expect(f.runner.closeSession).toHaveBeenCalledOnce();
  });

  it("leaves an uncertain bridge dispatch unresolved", async () => {
    const f = await sessionFixture(); f.runner.prompt.mockRejectedValueOnce(new Error("bridge transport failed"));
    await expect(f.session.onToRuntime(f.envelope)).rejects.toThrow("bridge transport failed");
    expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("dispatch_started");
    await f.session.onToRuntime(f.envelope); expect(f.runner.prompt).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("refuses dispatch on a failed fresh check and retains failed safety-stop evidence", async () => {
    const f = await sessionFixture(); f.client.checkExecution.mockRejectedValueOnce(new Error("revoked"));
    await f.session.onToRuntime(f.envelope);
    expect(f.runner.prompt).not.toHaveBeenCalled();
    expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("denied");
    expect(f.send.mock.calls[0]?.[0].body).toMatchObject({ kind: "acp_error", error: { class: "internal", message: "revoked", retryable: false } });
  });

  it("keeps a definitive check refusal before dispatch final", async () => {
    const f = await sessionFixture(); f.client.checkExecution.mockRejectedValueOnce(new RemoteInstanceError("execution_fenced", "moved"));
    await f.session.onToRuntime(f.envelope);
    expect(f.runner.prompt).not.toHaveBeenCalled();
    expect(f.client.checkExecution).toHaveBeenCalledOnce();
    expect(f.send.mock.calls.map(call => call[0].body)).toEqual([
      expect.objectContaining({ kind: "acp_error", error: { code: -32603, class: "internal", message: "moved", retryable: false } }),
      { kind: "session_closed", assignmentId: "assignment", reason: "agent_exited" },
    ]);
  });

  it("surfaces a failed per-session safety stop without claiming successful closure", async () => {
    const f = await sessionFixture(); vi.useFakeTimers();
    await f.session.onToRuntime(f.envelope);
    f.runner.stopForRecovery.mockRejectedValueOnce(new Error("stop unproven"));
    // The verified lease schedules renewal while 25 seconds remain; a
    // definitive refusal must stop without claiming the stop succeeded.
    f.client.checkExecution.mockRejectedValue(new RemoteInstanceError("execution_fenced", "moved"));
    f.clock.advance(25_000); await vi.advanceTimersByTimeAsync(25_000);
    await expect(f.session.waitForAuthorityStop()).rejects.toThrow("stop unproven");
    expect(f.runner.stopForRecovery).toHaveBeenCalledWith("acp");
    expect(f.runner.closeSession).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: { kind: "session_closed", assignmentId: "assignment", reason: "lease_lost" } }));
    expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("dispatch_started");
  });
});

describe("independent native live execution gate", () => {
  it("fences before dispatch when durable verified control names the fresh exact execution check", async () => {
    const f = await fixture();
    const intent = {
      schemaVersion: "remote-execution-revision-control-v1" as const,
      negotiatedCapability: "execution-revision-control-v1" as const,
      intentId: "intent",
      tenantId: "tenant",
      instanceId: "instance",
      executionId: "execution",
      executionRevision: 1,
      checkId: "check",
      policyRevision: null,
      connectionRef: "connection",
      connectionEpoch: 2,
      reason: "authority_revoked" as const,
      issuedAt: f.clock.nowIso(),
      deadlineAt: new Date(f.clock.coreNow() + 2_000).toISOString(),
    };
    await f.journal.executionRevisionFences.receiveVerified({
      intent,
      intentDigest: computeExecutionRevisionControlIntentDigest(intent),
      runnerIncarnation: "runner",
      connectionRef: "connection",
      connectionEpoch: 2,
    }, f.clock.nowIso(), () => {});
    const operation = await f.gate.admit(f.envelope);
    await expect(f.gate.begin(operation)).rejects.toMatchObject({
      code: "execution_fenced",
    });
    expect(f.client.checkExecution).toHaveBeenCalledOnce();
  });

  it("creates a nonterminal receipt only after applying the exact current native fence", async () => {
    const f = await fixture();
    const onFenceApplied = vi.fn(async () => undefined);
    const gate = f.makeGate({ onFenceApplied });
    const intent = {
      schemaVersion: "remote-execution-revision-control-v1" as const,
      negotiatedCapability: "execution-revision-control-v1" as const,
      intentId: "receipt-intent", tenantId: "tenant", instanceId: "instance", executionId: "execution", executionRevision: 1,
      checkId: "check", policyRevision: null, connectionRef: "connection", connectionEpoch: 2,
      reason: "authority_revoked" as const, issuedAt: f.clock.nowIso(), deadlineAt: new Date(f.clock.coreNow() + 2_000).toISOString(),
    };
    await f.journal.executionRevisionFences.receiveVerified({
      intent, intentDigest: computeExecutionRevisionControlIntentDigest(intent), runnerIncarnation: "runner", connectionRef: "connection", connectionEpoch: 2,
    }, f.clock.nowIso(), () => {});

    const operation = await gate.admit(f.envelope);
    await expect(gate.begin(operation)).rejects.toMatchObject({ code: "execution_fenced" });
    await vi.waitFor(() => expect(onFenceApplied).toHaveBeenCalledWith(expect.objectContaining({
      kind: "execution_revision_fenced", intent, intentDigest: computeExecutionRevisionControlIntentDigest(intent),
      runnerIncarnation: "runner", connectionRef: "connection", connectionEpoch: 2,
    })));
  });

  it("does not fence a different execution revision or connection record", async () => {
    const f = await fixture();
    const intent = {
      schemaVersion: "remote-execution-revision-control-v1" as const,
      negotiatedCapability: "execution-revision-control-v1" as const,
      intentId: "other-intent",
      tenantId: "tenant",
      instanceId: "instance",
      executionId: "execution",
      executionRevision: 2,
      checkId: "other-check",
      policyRevision: null,
      connectionRef: "other-connection",
      connectionEpoch: 3,
      reason: "authority_revoked" as const,
      issuedAt: f.clock.nowIso(),
      deadlineAt: new Date(f.clock.coreNow() + 2_000).toISOString(),
    };
    await f.journal.executionRevisionFences.receiveVerified({
      intent,
      intentDigest: computeExecutionRevisionControlIntentDigest(intent),
      runnerIncarnation: "runner",
      connectionRef: "other-connection",
      connectionEpoch: 3,
    }, f.clock.nowIso(), () => {});
    const operation = await f.gate.admit(f.envelope);
    await expect(f.gate.begin(operation)).resolves.toBe(true);
  });

  it("does not fence a control for the same revision when its verified check differs", async () => {
    const f = await fixture();
    const intent = {
      schemaVersion: "remote-execution-revision-control-v1" as const,
      negotiatedCapability: "execution-revision-control-v1" as const,
      intentId: "other-check-intent",
      tenantId: "tenant",
      instanceId: "instance",
      executionId: "execution",
      executionRevision: 1,
      checkId: "other-check",
      policyRevision: null,
      connectionRef: "connection",
      connectionEpoch: 2,
      reason: "authority_revoked" as const,
      issuedAt: f.clock.nowIso(),
      deadlineAt: new Date(f.clock.coreNow() + 2_000).toISOString(),
    };
    await f.journal.executionRevisionFences.receiveVerified({
      intent,
      intentDigest: computeExecutionRevisionControlIntentDigest(intent),
      runnerIncarnation: "runner",
      connectionRef: "connection",
      connectionEpoch: 2,
    }, f.clock.nowIso(), () => {});

    const operation = await f.gate.admit(f.envelope);
    await expect(f.gate.begin(operation)).resolves.toBe(true);
  });

  it("requires genuine signatures, exact local readiness, consumption and a check before start", async () => {
    const f = await fixture(); const operation = await f.gate.admit(f.envelope);
    expect(f.journal.pendingRequests.get(operation.key)?.authorization?.state).toBe("admitted");
    expect(f.client.checkExecution).not.toHaveBeenCalled();
    expect(await f.gate.begin(operation)).toBe(true);
    expect(await f.gate.begin(operation)).toBe(false);
    expect(f.client.consumeExecution).toHaveBeenCalledWith("instance", "execution", { permitId: "permit", operationId: "operation", payloadDigest: f.claims.payloadDigest, runnerIncarnation: "runner", executionRevision: 1 });
  });

  it("rejects bare frames, tampering and foreign local execution before consumption", async () => {
    const f = await fixture();
    await expect(f.gate.admit(message)).rejects.toMatchObject({ code: "operation_permit_required" });
    await expect(f.gate.admit({ ...f.envelope, message: { ...message, id: "other" } })).rejects.toThrow();
    await expect(f.gate.admit({ ...f.envelope, permit: signed({ ...f.claims, runnerIncarnation: "foreign" }) })).rejects.toMatchObject({ code: "execution_fenced" });
    expect(f.client.consumeExecution).not.toHaveBeenCalled();
  });

  it("rejects an invalid admission receipt without journaling authorization", async () => {
    const f = await fixture(); f.client.consumeExecution.mockResolvedValueOnce({ outcome: "admitted", admissionId: "admission", receipt: f.envelope.permit });
    await expect(f.gate.admit(f.envelope)).rejects.toThrow("Invalid execution admission receipt");
    expect(f.journal.pendingRequests.all()).toHaveLength(0);
  });

  it("never starts after revocation or an unavailable Core check", async () => {
    const f = await fixture(); const operation = await f.gate.admit(f.envelope);
    f.client.checkExecution.mockRejectedValueOnce(new Error("revoked"));
    await expect(f.gate.begin(operation)).rejects.toThrow("revoked");
    expect(f.journal.pendingRequests.get(operation.key)?.authorization?.state).toBe("denied");
  });

  it("waits out Core's 503 on the first check before dispatch and dispatches once (D89)", async () => {
    vi.useFakeTimers();
    const f = await fixture(); const operation = await f.gate.admit(f.envelope);
    f.client.checkExecution.mockRejectedValueOnce(new RemoteInstanceError("temporarily_unavailable", "Core request failed", { retryable: true }));
    const begun = f.gate.begin(operation);
    await vi.advanceTimersByTimeAsync(999);
    expect(f.client.checkExecution).toHaveBeenCalledOnce();
    expect(f.journal.pendingRequests.get(operation.key)?.authorization?.state).toBe("admitted");
    await vi.advanceTimersByTimeAsync(1);
    await expect(begun).resolves.toBe(true);
    expect(f.client.checkExecution).toHaveBeenCalledTimes(2);
    expect(await f.gate.begin(operation)).toBe(false);
    expect(f.client.consumeExecution).toHaveBeenCalledOnce();
  });

  it("keeps an admitted prompt waiting through transient check refusals with no cap, and ends the wait on stop", async () => {
    vi.useFakeTimers();
    const f = await fixture(); const operation = await f.gate.admit(f.envelope);
    f.client.checkExecution.mockRejectedValue(new RemoteInstanceError("temporarily_unavailable", "Core request failed", { retryable: true }));
    const begun = f.gate.begin(operation);
    const settled = expect(begun).rejects.toMatchObject({ code: "execution_fenced" });
    // 1 s, 2 s, 4 s, 8 s, 16 s, then every 30 s.
    await vi.advanceTimersByTimeAsync(31_000);
    expect(f.client.checkExecution).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.client.checkExecution).toHaveBeenCalledTimes(6);
    for (let step = 0; step < 20; step += 1) await vi.advanceTimersByTimeAsync(30_000);
    expect(f.client.checkExecution).toHaveBeenCalledTimes(26);
    expect(f.journal.pendingRequests.get(operation.key)?.authorization?.state).toBe("admitted");
    f.gate.stop();
    await settled;
    expect(vi.getTimerCount()).toBe(0);
    expect(f.client.checkExecution).toHaveBeenCalledTimes(26);
    expect(f.journal.pendingRequests.get(operation.key)?.authorization?.state).toBe("denied");
  });

  it("refuses at once on Core's definite answer to the first check before dispatch", async () => {
    vi.useFakeTimers();
    const f = await fixture(); const operation = await f.gate.admit(f.envelope);
    f.client.checkExecution.mockRejectedValueOnce(new RemoteInstanceError("execution_fenced", "moved"));
    await expect(f.gate.begin(operation)).rejects.toMatchObject({ code: "execution_fenced" });
    expect(f.client.checkExecution).toHaveBeenCalledOnce();
    expect(f.journal.pendingRequests.get(operation.key)?.authorization?.state).toBe("denied");
  });

  it("returns durable completion after expiry without consuming or executing again", async () => {
    const f = await fixture(); const operation = await f.gate.admit(f.envelope); await f.gate.begin(operation);
    const completion = { kind: "acp_result" as const, method: "session/prompt" as const, id: "request", result: { stopReason: "end_turn" as const } };
    await f.gate.complete(operation.key, completion); f.advance(31_000);
    const replay = await f.gate.admit(f.envelope);
    expect(replay.replayCompletion).toEqual(completion); expect(await f.gate.begin(replay)).toBe(false);
    expect(f.client.consumeExecution).toHaveBeenCalledTimes(1);
  });

  it("does not replay a started operation from another process incarnation of the gate", async () => {
    const f = await fixture(); const operation = await f.gate.admit(f.envelope); await f.gate.begin(operation); f.gate.stop();
    const successor = f.makeGate(); const recovered = await successor.admit(f.envelope);
    await expect(successor.begin(recovered)).rejects.toMatchObject({ code: "operation_interrupted" });
  });

  it("cancels once when a periodic fresh check fails", async () => {
    const f = await fixture(); vi.useFakeTimers();
    const operation = await f.gate.admit(f.envelope); await f.gate.begin(operation);
    f.client.checkExecution.mockRejectedValueOnce(new Error("policy revoked"));
    f.advance(4_000); await vi.advanceTimersByTimeAsync(4_000);
    expect(f.onAuthorityLost).not.toHaveBeenCalled();
    f.advance(1_000); await vi.advanceTimersByTimeAsync(1_000);
    expect(f.onAuthorityLost).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000); expect(f.onAuthorityLost).toHaveBeenCalledTimes(1);
  });

  it("does not extend authority when wall-clock time moves backward", async () => {
    const f = await fixture(); vi.useFakeTimers();
    const operation = await f.gate.admit(f.envelope); await f.gate.begin(operation);
    // The old lease is not trusted again: only a fresh Core check could
    // extend it, and Core refuses this one.
    f.client.checkExecution.mockRejectedValueOnce(new RemoteInstanceError("execution_fenced", "moved"));
    f.advance(31_000); f.clock.advance(-40_000); await vi.advanceTimersByTimeAsync(1000);
    // A backward wall-clock jump cannot manufacture time before the local
    // monotonic expiry; the old check is never extended. Only Core's fresh
    // answer decides, and here it says the execution is gone.
    expect(f.client.checkExecution).toHaveBeenCalledTimes(2);
    expect(() => f.gate.assertDispatchCurrent(operation.authority)).toThrow();
    expect(f.onAuthorityLost).toHaveBeenCalledTimes(1);
  });

  it("refuses new dispatch, but does not stop the running agent, at the monotonic projection of the last verified expiry", async () => {
    const f = await fixture(); vi.useFakeTimers();
    const operation = await f.gate.admit(f.envelope); await f.gate.begin(operation);
    f.client.checkExecution.mockRejectedValue(new RemoteInstanceError("temporarily_unavailable", "Core request failed", { retryable: true }));
    const step = async (seconds: number) => {
      for (let second = 0; second < seconds; second += 1) { f.advance(1000); await vi.advanceTimersByTimeAsync(1000); }
    };
    await step(29);
    expect(() => f.gate.assertDispatchCurrent(operation.authority)).not.toThrow();
    await step(1);
    expect(() => f.gate.assertDispatchCurrent(operation.authority)).toThrow();
    expect(f.onAuthorityLost).not.toHaveBeenCalled();
  });
});


it('retains a genuine admission that expires in transit as non-dispatch evidence', async () => {
  const f = await fixture();
  const consume = f.client.consumeExecution.getMockImplementation()!;
  f.client.consumeExecution.mockImplementationOnce(async (...args) => {
    const response = await consume(...args); f.clock.advance(31_000); return response;
  });
  const operation = await f.gate.admit(f.envelope);
  await expect(f.gate.begin(operation)).rejects.toMatchObject({ code: 'operation_expired' });
  expect(f.journal.pendingRequests.get(operation.key)?.authorization?.state).toBe('denied');
  expect(f.client.checkExecution).not.toHaveBeenCalled();
});

it('accepts an admission and fresh check at an HTTP Date second boundary', async () => {
  const f = await fixture();
  const freshCheck = await f.client.checkExecution();
  f.client.checkExecution.mockResolvedValue(freshCheck);
  f.clock.advance(-550);
  const op = await f.gate.admit(f.envelope);
  expect(await f.gate.begin(op)).toBe(true);
});


it('refuses a new permit for an already admitted ACP request before consuming again', async () => {
  const f = await fixture(); await f.gate.admit(f.envelope);
  const changed = { ...f.claims, operationId: 'second-operation', permitId: 'second-permit' };
  await expect(f.gate.admit({ ...f.envelope, operationId: changed.operationId, permit: signed(changed) })).rejects.toMatchObject({ code: 'operation_conflict' });
  expect(f.client.consumeExecution).toHaveBeenCalledTimes(1);
});

it("notifies the holder of authority loss before recovery suppresses session traffic", async () => {
  const f = await sessionFixture();
  await f.session.onToRuntime(f.envelope);
  const gate = (f.session as unknown as { executionGate: { fenceAuthority(): Promise<void> } }).executionGate;
  await gate.fenceAuthority();
  expect(f.send.mock.calls.map(call => call[0].body)).toContainEqual({
    kind: "session_closed", assignmentId: assignment.id, reason: "lease_lost",
  });
  expect(f.runner.stopForRecovery).toHaveBeenCalledExactlyOnceWith("acp");
  expect(f.journal.pendingRequests.get("acp:received:request")?.authorization?.state).toBe("dispatch_started");
  expect(f.session.isClosed).toBe(true);
});
