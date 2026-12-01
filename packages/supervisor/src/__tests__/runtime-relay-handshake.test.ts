import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { FixedClock, RemoteInstanceError, computeExecutionRevisionControlIntentDigest, generateInstanceKey, logicalAssignmentRequestDigest, verifyInstanceProof, type RelayRuntimeHandshakeResult } from "@konteks/remote-common";
import { RelayClient, type RelayClientOptions } from "../relay/relay-client.js";
import { ChannelMux } from "../relay/channel-mux.js";
import { CORE_AUDIENCE } from "../core/client.js";

const confirmed = { connectionEpoch: 7, resume: {}, reset: [], runtimeReconciliation: {
  state: "confirmed", manifestId: "manifest", receiptDigest: "a".repeat(43), acceptedAt: "2026-09-06T00:00:00.000Z",
} } as const;
class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  send = vi.fn(); close = vi.fn(); terminate = vi.fn();
  message(value: unknown) { this.emit("message", JSON.stringify(value)); }
}
function fixture(overrides: Partial<RelayClientOptions> = {}) {
  const socket = new Socket(), key = generateInstanceKey();
  const mux = { connectionEpoch: 0, disconnected: vi.fn(), handshakeCursors: () => ({}), applyHandshake: vi.fn(async () => undefined), receive: vi.fn(async () => undefined), requestReplay: vi.fn(async () => undefined) };
  const onConnected = vi.fn();
  const client = new RelayClient({ relayUrl: "wss://relay.example/runtime", instanceId: () => "instance", runnerIncarnation: () => "process",
    lease: () => "lease", key: () => key, clock: new FixedClock(Date.parse(confirmed.runtimeReconciliation.acceptedAt)), mux: mux as never,
    createWebSocket: () => socket as never, onConnected, ...overrides });
  client.start(); socket.emit("open");
  return { client, socket, mux, key, onConnected };
}
const flush = async () => { for (let n = 0; n < 8; n++) await Promise.resolve(); };

describe("preview gap isolation on the shared relay socket", () => {
  it("keeps the connected session on a preview gap, but re-handshakes on a session gap", async () => {
    const key = generateInstanceKey(), onFrame = vi.fn(), onResync = vi.fn();
    const mux = new ChannelMux({ recoveryAuthority: () => "manifest", clock: new FixedClock(Date.parse(confirmed.runtimeReconciliation.acceptedAt)),
      key: () => key, ackIntervalSeconds: 5, ackEveryFrames: 1, replayBufferAgeMs: 60000, replayBufferBytes: 4096,
      emit: value => f.client.emit(value), onFrame, onResync, persistCursors: async () => undefined,
      onStall: channelId => f.client.rehandshake(`stall:${channelId}`), onReset: vi.fn() });
    const f = fixture({ mux });
    const session = (seq: number) => ({ channel: "session", direction: "to_runtime", channelId: "session:s", connectionEpoch: 7, seq,
      issuedAt: confirmed.runtimeReconciliation.acceptedAt, body: { kind: "acp", method: "session/prompt", id: `p${seq}`, params: { sessionId: "acp", prompt: [{ type: "text", text: "Estimate this." }] } } });
    const preview = (seq: number) => ({ channel: "preview", direction: "to_runtime", channelId: "preview:p", connectionEpoch: 7, seq,
      issuedAt: confirmed.runtimeReconciliation.acceptedAt, body: { streamId: `poll-${seq}`, kind: "request", method: "GET", path: "/", headers: {}, final: true } });
    try {
      f.socket.message(confirmed); await flush();
      f.socket.message(session(1)); await flush();
      f.socket.message(preview(1)); await flush();
      f.socket.message(preview(3)); await flush();
      expect(f.client.connected).toBe(true);
      expect(f.socket.close).not.toHaveBeenCalled();
      expect(onResync).toHaveBeenCalledWith("preview:p", { expected: 2, got: 3 });
      expect(onFrame.mock.calls.map(([frame]) => [frame.channelId, frame.seq])).toEqual([["session:s", 1], ["preview:p", 1], ["preview:p", 3]]);
      expect(mux.handshakeCursors()["session:s"]?.to_runtime).toBe(1);
      expect(mux.handshakeCursors()["preview:p"]?.to_runtime).toBe(3);

      f.socket.message(session(3)); await flush();
      expect(f.socket.close).toHaveBeenCalledWith(1012, "stall:session:s");
      expect(f.client.connected).toBe(false);
      expect(onFrame).toHaveBeenCalledTimes(3);
    } finally { f.client.stop(); }
  });
});

function delayedAdoption(overrides: Partial<RelayClientOptions> = {}) {
  const adoption = Promise.withResolvers<void>(), key = generateInstanceKey();
  let authority = "manifest";
  const onFrame = vi.fn(async (_frame: { seq: number }) => undefined);
  const persistCursors = vi.fn(async () => undefined).mockImplementationOnce(() => adoption.promise);
  const mux = new ChannelMux({ recoveryAuthority: () => authority, clock: new FixedClock(Date.parse(confirmed.runtimeReconciliation.acceptedAt)),
    key: () => key, ackIntervalSeconds: 5, ackEveryFrames: 1, replayBufferAgeMs: 60000, replayBufferBytes: 4096,
    emit: value => f.client.emit(value), onFrame, persistCursors, onStall: vi.fn(), onReset: vi.fn() });
  const f = fixture({ mux, validateHandshake: () => { if (authority !== "manifest") throw new Error("generation changed"); }, ...overrides });
  const frame = (seq: number) => ({ channel: "assignment", direction: "to_runtime", channelId: "assignment:instance", connectionEpoch: 7,
    seq, issuedAt: confirmed.runtimeReconciliation.acceptedAt, body: { assignments: [] } });
  f.socket.send.mockClear(); f.socket.message(confirmed);
  return { ...f, mux, adoption, onFrame, persistCursors, frame, replaceGeneration: () => { authority = "replacement"; } };
}

/** A lease-shaped token whose payload names only its expiry (the relay client reads nothing else). */
function leaseToken(expiresAtMs: number): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "EdDSA" })}.${part({ exp: Math.floor(expiresAtMs / 1000) })}.signature`;
}

describe("relay socket lease rotation (2026-10-03)", () => {
  // Production: Core ties a runtime's relay connection to the lease it
  // handshook with (15 min). Heartbeats renewed the lease, the socket kept the
  // old one, and the relay closed it with 4409 relay_epoch_stale every ~15 min.
  it("re-handshakes with the current lease shortly before the connected lease expires", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-10-03T07:00:00.000Z") });
    let lease = leaseToken(Date.parse("2026-10-03T07:15:00.000Z"));
    const f = fixture({ lease: () => lease });
    try {
      f.socket.message(confirmed); await flush();
      expect(f.client.connected).toBe(true);
      lease = leaseToken(Date.parse("2026-10-03T07:30:00.000Z"));
      await vi.advanceTimersByTimeAsync(13 * 60_000);
      expect(f.socket.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(f.socket.close).toHaveBeenCalledTimes(1);
      expect(f.socket.close).toHaveBeenCalledWith(1012, "lease_rotation");
    } finally { f.client.stop(); vi.useRealTimers(); }
  });

  it("arms nothing for a lease without a readable expiry, and nothing survives stop", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-10-03T07:00:00.000Z") });
    const opaque = fixture();
    try {
      opaque.socket.message(confirmed); await flush();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(opaque.socket.close).not.toHaveBeenCalled();
    } finally { opaque.client.stop(); }
    const stopped = fixture({ lease: () => leaseToken(Date.parse("2026-10-03T08:15:00.000Z")) });
    try {
      stopped.socket.message(confirmed); await flush();
      stopped.client.stop();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(stopped.socket.close).not.toHaveBeenCalledWith(1012, "lease_rotation");
    } finally { vi.useRealTimers(); }
  });
});

describe("relay connect with a lapsed lease (3dd8587c, 2026-11-29)", () => {
  // Production: a Mac waking from sleep presented the lease it held when it
  // slept; Core refused the handshake permission_denied (202 refusals) until
  // the watchdog restarted the connector with a fresh one.
  it("opens no socket for a lease already expired by Core's clock, and connects once it is current", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-11-29T21:11:00.000Z") });
    const now = Date.parse("2026-11-29T21:11:00.000Z");
    let lease = leaseToken(now - 60_000);
    const socket = new Socket(), createWebSocket = vi.fn(() => socket as never);
    const mux = { connectionEpoch: 0, disconnected: vi.fn(), handshakeCursors: () => ({}), applyHandshake: vi.fn(async () => undefined), receive: vi.fn(async () => undefined), requestReplay: vi.fn(async () => undefined) };
    const client = new RelayClient({ relayUrl: "wss://relay.example/runtime", instanceId: () => "instance", runnerIncarnation: () => "process",
      lease: () => lease, key: () => generateInstanceKey(), clock: new FixedClock(now), mux: mux as never, createWebSocket });
    try {
      client.start();
      expect(createWebSocket).not.toHaveBeenCalled();
      lease = leaseToken(now + 15 * 60_000);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(createWebSocket).toHaveBeenCalledTimes(1);
    } finally { client.stop(); vi.useRealTimers(); }
  });
});

describe("native runtime relay handshake validation boundary", () => {
  const runtimeUpdate = () => ({ type: "runtime_update_delivery", method: "POST", path: { instanceId: "instance" },
    nodeId: "node", connectionRef: "connection", connectionEpoch: 7,
    intent: { updateId: "update", tenantId: "tenant", instanceId: "instance", leaseId: "lease", runnerIncarnation: "process",
      targetBundle: "1.1.0", manifestDigest: "a".repeat(43), deadlineAt: "2026-09-06T00:10:00.000Z" },
    keyId: "control", nonce: "N".repeat(22), issuedAt: confirmed.runtimeReconciliation.acceptedAt,
    expiresAt: "2026-09-06T00:00:30.000Z", signature: "A".repeat(86) });

  it.each(["current", "epoch", "refused"] as const)("routes a fixed runtime update outside mux/ACKs and keeps work transport available: %s", async mode => {
    const onRuntimeUpdate = vi.fn<NonNullable<RelayClientOptions["onRuntimeUpdate"]>>(async (_request, connection) => {
      connection.assertCurrent();
      if (mode === "refused") throw new Error("update unavailable");
    });
    const f = fixture({ onRuntimeUpdate });
    try {
      f.socket.message(confirmed); await flush(); f.socket.send.mockClear();
      f.socket.message({ ...runtimeUpdate(), connectionEpoch: mode === "epoch" ? 8 : 7 }); await flush();
      expect(f.mux.receive).not.toHaveBeenCalled();
      expect(f.socket.send).not.toHaveBeenCalled();
      expect(f.socket.close).not.toHaveBeenCalled();
      if (mode === "epoch") expect(onRuntimeUpdate).not.toHaveBeenCalled();
      else {
        expect(onRuntimeUpdate).toHaveBeenCalledOnce();
        const guard = onRuntimeUpdate.mock.calls[0]![1].assertCurrent;
        f.client.rehandshake("replacement");
        expect(guard).toThrow("Runtime update socket ownership");
      }
    } finally { f.client.stop(); }
  });

  it("buffers a fixed runtime update until durable handshake adoption completes", async () => {
    const onRuntimeUpdate = vi.fn<NonNullable<RelayClientOptions["onRuntimeUpdate"]>>(async (_request, connection) => connection.assertCurrent());
    const f = delayedAdoption({ onRuntimeUpdate });
    try {
      await flush(); f.socket.message(runtimeUpdate()); await flush();
      expect(onRuntimeUpdate).not.toHaveBeenCalled();
      f.adoption.resolve(); await flush();
      expect(onRuntimeUpdate).toHaveBeenCalledOnce();
      expect(f.onFrame).not.toHaveBeenCalled();
      expect(f.socket.send).not.toHaveBeenCalled();
    } finally { f.client.stop(); }
  });

  it("routes a current relay replay request to the mux without treating it as an ack or data frame", async () => {
    const f = fixture();
    try {
      f.socket.message(confirmed); await flush(); f.socket.send.mockClear();
      const request = { kind: "replay_request", channelId: "session:s", dataDirection: "to_core", connectionEpoch: 7 };
      f.socket.message(request); await flush();
      expect(f.mux.requestReplay).toHaveBeenCalledWith(request);
      expect(f.mux.receive).not.toHaveBeenCalled();
      expect(f.socket.send).not.toHaveBeenCalled();
    } finally { f.client.stop(); }
  });

  it("bounds socket backpressure and drains queued frames in order once writable", async () => {
    const f = fixture({ outboundHighWaterBytes: 256, outboundLowWaterBytes: 64, outboundMaxFrames: 2, outboundMaxBytes: 1_024 });
    try {
      f.socket.message(confirmed); await flush(); f.socket.send.mockClear();
      f.socket.bufferedAmount = 300;
      const frame = (seq: number) => ({ channel: "heartbeat", direction: "to_core", channelId: "heartbeat:instance", connectionEpoch: 7,
        seq, issuedAt: confirmed.runtimeReconciliation.acceptedAt, body: { sequence: seq } }) as never;
      expect(f.client.emit(frame(1))).toBe(true);
      expect(f.client.emit(frame(2))).toBe(true);
      expect(f.socket.send).not.toHaveBeenCalled();
      expect(f.client.emit(frame(3))).toBe(false);

      f.socket.bufferedAmount = 0;
      f.client.drain();
      expect(f.socket.send.mock.calls.map(call => JSON.parse(call[0]).seq)).toEqual([1, 2]);
    } finally { f.client.stop(); }
  });

  const answer = () => ({ type: "runtime_permission_answer_delivery", method: "POST", path: { instanceId: "instance" },
    nodeId: "node", connectionRef: "connection", connectionEpoch: 7,
    intent: { intentId: "intent", tenantId: "tenant", instanceId: "instance", executionId: "execution",
      operation: { kind: "authorized_operation", operationId: "operation", permit: "a.b.c", message: { kind: "acp_result", method: "session/request_permission", id: "pending", result: { outcome: { outcome: "cancelled" } } } } },
    keyId: "control", nonce: "N".repeat(22), issuedAt: confirmed.runtimeReconciliation.acceptedAt,
    expiresAt: "2026-09-06T00:00:30.000Z", signature: "A".repeat(86) });

  it("refuses an answer it has no authority for without closing the socket (10-15)", async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const receive = vi.fn<NonNullable<RelayClientOptions["onPermissionAnswer"]>>(async () => {
      throw new RemoteInstanceError("permission_denied", "Current Core permission answer authority is required (connection_window)");
    });
    const f = fixture({ logger: log as never, onPermissionAnswer: receive });
    try {
      f.socket.message(confirmed); await flush(); f.socket.send.mockClear();
      f.socket.message(answer()); await flush();
      expect(receive).toHaveBeenCalledOnce();
      expect(f.socket.close).not.toHaveBeenCalled();
      expect(f.client.connected).toBe(true);
      expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ event: "control_delivery.received", kind: "runtime_permission_answer_delivery",
        outcome: "refused", code: "permission_denied", reason: expect.stringContaining("connection_window") }), "control delivery received");
    } finally { f.client.stop(); }
  });

  it.each(["direct", "buffered", "unavailable", "epoch"])("routes answer-only control with captured socket ownership: %s", async mode => {
    const receive = vi.fn<NonNullable<RelayClientOptions["onPermissionAnswer"]>>(async (_request, connection) => connection.assertCurrent());
    const options = mode === "unavailable" ? {} : { onPermissionAnswer: receive };
    if (mode === "buffered") {
      const f = delayedAdoption(options);
      try {
        await flush(); f.socket.message(answer()); await flush(); expect(receive).not.toHaveBeenCalled();
        f.adoption.resolve(); await flush(); expect(receive).toHaveBeenCalledOnce();
        expect(f.onFrame).not.toHaveBeenCalled(); expect(f.socket.send).not.toHaveBeenCalled();
      } finally { f.client.stop(); }
      return;
    }
    const f = fixture(options);
    try {
      f.socket.message(confirmed); await flush(); f.socket.send.mockClear();
      f.socket.message({ ...answer(), ...(mode === "epoch" ? { connectionEpoch: 8 } : {}) }); await flush();
      expect(f.mux.receive).not.toHaveBeenCalled(); expect(f.socket.send).not.toHaveBeenCalled();
      if (mode === "direct") {
        expect(receive).toHaveBeenCalledOnce(); const guard = receive.mock.calls[0]![1].assertCurrent;
        f.client.rehandshake("replacement"); expect(guard).toThrow("Answer socket ownership");
      } else { expect(receive).not.toHaveBeenCalled(); expect(f.socket.close).toHaveBeenCalledWith(1011, "durable_receive_failed"); }
    } finally { f.client.stop(); }
  });

  const cancellation = () => ({ type: "runtime_cancellation_delivery", method: "POST", path: { instanceId: "instance" },
    nodeId: "node", connectionRef: "connection", connectionEpoch: 7,
    intent: { intentId: "intent", tenantId: "tenant", instanceId: "instance", sessionId: "session", claimId: "claim", delegationRef: "delegation",
      directive: { assignmentId: "assignment", attempt: 1, reason: "policy_denied", issuedAt: confirmed.runtimeReconciliation.acceptedAt, signature: "A".repeat(86) } },
    keyId: "control", nonce: "N".repeat(22), issuedAt: confirmed.runtimeReconciliation.acceptedAt,
    expiresAt: "2026-09-06T00:00:30.000Z", signature: "A".repeat(86) });

  it("routes cancellation to its own captured socket receiver without mux or ACK", async () => {
    const onCancellation = vi.fn<NonNullable<RelayClientOptions["onCancellation"]>>(async (_request, connection) => connection.assertCurrent());
    const f = fixture({ onCancellation });
    try {
      f.socket.message(confirmed); await flush(); f.socket.send.mockClear();
      f.socket.message(cancellation()); await flush();
      expect(onCancellation).toHaveBeenCalledOnce();
      expect(onCancellation.mock.calls[0]?.[1].connectionEpoch).toBe(7);
      expect(f.mux.receive).not.toHaveBeenCalled(); expect(f.socket.send).not.toHaveBeenCalled();
      expect(f.socket.close).not.toHaveBeenCalled();
    } finally { f.client.stop(); }
  });

  it("routes execution revision control only to its current dedicated receiver", async () => {
    const onExecutionRevisionControl = vi.fn(async (_request, connection) => connection.assertCurrent());
    const f = fixture({ onExecutionRevisionControl } as never);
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
      connectionEpoch: 7,
      reason: "authority_revoked" as const,
      issuedAt: confirmed.runtimeReconciliation.acceptedAt,
      deadlineAt: "2026-09-06T00:00:02.000Z",
    };
    const request = {
      type: "runtime_execution_revision_control_delivery",
      method: "POST",
      path: { instanceId: "instance" },
      nodeId: "node",
      connectionRef: "connection",
      connectionEpoch: 7,
      intent,
      intentDigest: computeExecutionRevisionControlIntentDigest(intent),
      keyId: "control",
      nonce: "N".repeat(22),
      issuedAt: intent.issuedAt,
      expiresAt: intent.deadlineAt,
      signature: "A".repeat(86),
    };
    try {
      f.socket.message(confirmed); await flush(); f.socket.send.mockClear();
      f.socket.message(request); await flush();
      expect(onExecutionRevisionControl).toHaveBeenCalledOnce();
      expect(f.mux.receive).not.toHaveBeenCalled();
      expect(f.socket.send).not.toHaveBeenCalled();
      const guard = onExecutionRevisionControl.mock.calls[0]![1].assertCurrent;
      f.client.rehandshake("replacement");
      expect(guard).toThrow("Revision-control socket ownership is not current");
    } finally { f.client.stop(); }
  });

  const diagnosticCompanion = () => ({
    schemaVersion: "diagnostic-carrier-companion-delivery-v1",
    type: "runtime_diagnostic_carrier_companion_delivery",
    method: "POST",
    path: { instanceId: "instance" },
    nodeId: "node",
    connectionRef: "connection",
    connectionEpoch: 7,
    companion: {
      schemaVersion: "diagnostic-carrier-companion-v1",
      deliveryId: "diagnostic-delivery",
      match: { assignmentId: "assignment", attempt: 1, executionSessionId: "session", invocationId: "invocation", dispatchGeneration: 2 },
      capabilityOffer: { schemaVersion: "diagnostic-carrier-capability-offer-v1", capabilities: ["diagnostic-carrier-v1"] },
      carrier: {
        schemaVersion: "diagnostic-carrier-v1",
        context: {
          schemaVersion: "observability-context-v1",
          traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
          tenantId: "tenant",
          assignmentId: "assignment",
          attempt: 1,
          invocationId: "invocation",
        },
        build: { service: "core", component: "admission", sourceRevision: "a".repeat(40) },
        protocol: { remoteInstanceProtocolVersion: "2.0" },
      },
    },
    keyId: "control",
    nonce: "N".repeat(22),
    issuedAt: confirmed.runtimeReconciliation.acceptedAt,
    expiresAt: "2026-09-06T00:00:30.000Z",
    signature: "A".repeat(86),
  });

  it("isolates a diagnostic companion failure from mux and work transport", async () => {
    const onDiagnosticCompanion = vi.fn(async () => { throw new Error("diagnostic journal unavailable"); });
    const f = fixture({ onDiagnosticCompanion } as never);
    try {
      f.socket.message(confirmed); await flush(); f.socket.send.mockClear();
      f.socket.message(diagnosticCompanion()); await flush();
      expect(onDiagnosticCompanion).toHaveBeenCalledOnce();
      expect(f.mux.receive).not.toHaveBeenCalled();
      expect(f.socket.send).not.toHaveBeenCalled();
      expect(f.socket.close).not.toHaveBeenCalled();
    } finally { f.client.stop(); }
  });

  it("records an explicit diagnostic coverage gap when a legacy runtime lacks the diagnostic receiver", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const f = fixture({ logger: logger as never });
    try {
      f.socket.message(confirmed); await flush();
      f.socket.message(diagnosticCompanion()); await flush();
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
        event: "runtime.diagnostic_companion.coverage_incomplete",
        outcome: "unknown",
        reason: "receiver_unavailable",
        deliveryId: "diagnostic-delivery",
      }), "diagnostic companion coverage is incomplete");
      expect(f.mux.receive).not.toHaveBeenCalled();
      expect(f.socket.close).not.toHaveBeenCalled();
    } finally { f.client.stop(); }
  });

  it("buffers cancellation through cursor fsync and captures authority only after adoption", async () => {
    const onCancellation = vi.fn<NonNullable<RelayClientOptions["onCancellation"]>>(async (_request, connection) => connection.assertCurrent());
    const f = delayedAdoption({ onCancellation });
    try {
      await flush(); f.socket.message(cancellation()); await flush();
      expect(onCancellation).not.toHaveBeenCalled(); expect(f.socket.close).not.toHaveBeenCalled();
      f.adoption.resolve(); await flush();
      expect(onCancellation).toHaveBeenCalledOnce(); expect(f.onFrame).not.toHaveBeenCalled();
      expect(f.socket.send).not.toHaveBeenCalled(); expect(f.client.connected).toBe(true);
    } finally { f.client.stop(); }
  });

  it.each(["epoch", "unavailable", "write_failure"])("refuses cancellation on %s without ACK", async fault => {
    const onCancellation = vi.fn(async () => { if (fault === "write_failure") throw new Error("fsync failed"); });
    const f = fixture(fault === "unavailable" ? {} : { onCancellation });
    try {
      f.socket.message(confirmed); await flush(); f.socket.send.mockClear();
      f.socket.message({ ...cancellation(), ...(fault === "epoch" ? { connectionEpoch: 8 } : {}) }); await flush();
      expect(f.socket.close).toHaveBeenCalledWith(1011, "durable_receive_failed");
      expect(f.socket.send).not.toHaveBeenCalled(); expect(f.mux.receive).not.toHaveBeenCalled();
      if (fault !== "write_failure") expect(onCancellation).not.toHaveBeenCalled();
    } finally { f.client.stop(); }
  });

  it("discards buffered cancellation if reconciliation changes during cursor persistence", async () => {
    const onCancellation = vi.fn(async () => {});
    const f = delayedAdoption({ onCancellation });
    try {
      await flush(); f.socket.message(cancellation()); f.replaceGeneration(); f.adoption.resolve(); await flush();
      expect(onCancellation).not.toHaveBeenCalled(); expect(f.socket.send).not.toHaveBeenCalled();
      expect(f.client.connected).toBe(false);
    } finally { f.client.stop(); }
  });

  it("rejects wrong-epoch cancellation during cursor persistence before admission", async () => {
    const onCancellation = vi.fn(async () => {});
    const f = delayedAdoption({ onCancellation });
    try {
      await flush(); f.socket.message({ ...cancellation(), connectionEpoch: 8 });
      expect(f.socket.close).toHaveBeenCalledWith(1002, "protocol");
      f.adoption.resolve(); await flush();
      expect(onCancellation).not.toHaveBeenCalled(); expect(f.socket.send).not.toHaveBeenCalled();
    } finally { f.client.stop(); }
  });

  it("invalidates the captured socket while durable admission is awaiting fsync", async () => {
    const write = Promise.withResolvers<void>();
    let guard: (() => void) | undefined;
    const f = fixture({ onCancellation: async (_request, connection) => {
      guard = connection.assertCurrent; guard(); await write.promise; guard();
    } });
    try {
      f.socket.message(confirmed); await flush(); f.socket.send.mockClear();
      f.socket.message(cancellation()); await flush(); expect(guard).toBeDefined();
      f.client.rehandshake("replacement");
      expect(() => guard?.()).toThrow("Cancellation socket ownership is not current");
      write.resolve(); await flush(); expect(f.socket.send).not.toHaveBeenCalled();
    } finally { write.resolve(); f.client.stop(); }
  });

  it("admits the canonical full assignment reply to the mux after handshake validation", async () => {
    const f = fixture();
    const request = { channel: "assignment", direction: "to_core", channelId: "assignment:instance", seq: 1,
      issuedAt: confirmed.runtimeReconciliation.acceptedAt, origin: { runnerIncarnation: "process", manifestId: "manifest" },
      body: { instanceId: "instance", maxItems: 1, acceptedKinds: ["delivery"] } } as const;
    const reply = { channel: "assignment", direction: "to_runtime", channelId: request.channelId, connectionEpoch: 7, seq: 1,
      issuedAt: confirmed.runtimeReconciliation.acceptedAt,
      body: { requestSequence: 1, requestDigest: logicalAssignmentRequestDigest(request), requestKind: "pull", body: { assignments: [] } } } as const;
    try {
      f.socket.message(confirmed); await flush();
      f.socket.message(reply); await flush();
      expect(f.socket.close).not.toHaveBeenCalled();
      expect(f.mux.receive).toHaveBeenCalledWith(reply);
    } finally { f.client.stop(); }
  });

  it("retains valid post-result frames through cursor fsync, then delivers and acknowledges in order", async () => {
    const f = delayedAdoption();
    try {
      await flush(); f.socket.message(f.frame(1)); f.socket.message(f.frame(2));
      expect(f.socket.close).not.toHaveBeenCalled(); expect(f.onFrame).not.toHaveBeenCalled(); expect(f.socket.send).not.toHaveBeenCalled();
      f.adoption.resolve();
      await vi.waitFor(() => expect(f.mux.handshakeCursors()["assignment:instance"]?.to_runtime).toBe(2));
      expect(f.onFrame.mock.calls.map(call => (call[0] as { seq: number }).seq)).toEqual([1, 2]);
      expect(f.socket.send.mock.calls.map(call => JSON.parse(call[0])).filter(value => value.kind === "ack").at(-1)).toMatchObject({ cumulativeSeq: 2 });
      expect(f.client.connected).toBe(true);
    } finally { f.client.stop(); }
  });

  it.each(["write_failure", "stop", "rehandshake", "generation"])("discards retained post-result frames without handler/ACK after %s", async fault => {
    const f = delayedAdoption();
    try {
      await flush(); f.socket.message(f.frame(1));
      expect(f.socket.close).not.toHaveBeenCalled();
      if (fault === "stop") f.client.stop();
      if (fault === "rehandshake") f.client.rehandshake("replacement");
      if (fault === "generation") f.replaceGeneration();
      if (fault === "write_failure") f.adoption.reject(new Error("fsync failed")); else f.adoption.resolve();
      await flush();
      expect(f.onFrame).not.toHaveBeenCalled(); expect(f.socket.send).not.toHaveBeenCalled(); expect(f.client.connected).toBe(false);
    } finally { f.client.stop(); }
  });

  it("retains per-channel generation fencing when buffered delivery is admitted before the generation changes", async () => {
    const f = delayedAdoption();
    const receive = f.mux.receive.bind(f.mux);
    vi.spyOn(f.mux, "receive").mockImplementation(value => { const pending = receive(value); f.replaceGeneration(); return pending; });
    try {
      await flush(); f.socket.message(f.frame(1)); f.socket.message({ ...f.frame(1), channelId: "assignment:other" }); expect(f.socket.close).not.toHaveBeenCalled();
      f.adoption.resolve(); await flush();
      expect(f.onFrame).not.toHaveBeenCalled(); expect(f.socket.send).not.toHaveBeenCalled();
      expect(f.mux.handshakeCursors()["assignment:instance"]?.to_runtime).toBe(0);
    } finally { f.client.stop(); }
  });

  it("rejects duplicate handshake replies during cursor fsync", async () => {
    const f = delayedAdoption();
    try {
      await flush(); f.socket.message(confirmed); f.adoption.resolve(); await flush();
      expect(f.socket.close).toHaveBeenCalled(); expect(f.onFrame).not.toHaveBeenCalled(); expect(f.client.connected).toBe(false);
    } finally { f.client.stop(); }
  });

  it("bounds retained post-result frame count and rejects overflow without acknowledgement", async () => {
    const f = delayedAdoption();
    try {
      await flush(); for (let seq = 1; seq <= 256; seq++) f.socket.message(f.frame(seq));
      expect(f.socket.close).not.toHaveBeenCalled(); f.socket.message(f.frame(257));
      f.adoption.resolve(); await flush();
      expect(f.socket.close).toHaveBeenCalled(); expect(f.onFrame).not.toHaveBeenCalled(); expect(f.socket.send).not.toHaveBeenCalled();
    } finally { f.client.stop(); }
  });

  it("bounds retained serialized bytes, including whitespace discarded by JSON parsing", async () => {
    const f = delayedAdoption();
    const padded = (seq: number) => { const json = JSON.stringify(f.frame(seq)); return json + " ".repeat(1024 * 1024 - Buffer.byteLength(json)); };
    try {
      await flush(); for (let seq = 1; seq <= 8; seq++) f.socket.emit("message", padded(seq));
      expect(f.socket.close).not.toHaveBeenCalled(); f.socket.emit("message", padded(9));
      f.adoption.resolve(); await flush();
      expect(f.socket.close).toHaveBeenCalled(); expect(f.onFrame).not.toHaveBeenCalled(); expect(f.socket.send).not.toHaveBeenCalled();
    } finally { f.client.stop(); }
  });
  it("rejects the generic holder-shaped result without runtime confirmation", async () => {
    const f = fixture();
    try {
      f.socket.message({ connectionEpoch: 7, resume: {}, reset: [] }); await flush();
      expect(f.socket.close).toHaveBeenCalledWith(1002, "handshake");
      expect(f.mux.applyHandshake).not.toHaveBeenCalled(); expect(f.client.connected).toBe(false);
    } finally { f.client.stop(); }
  });

  it.each(["pending", "wrong_manifest", "wrong_digest", "wrong_acceptance"])("does not adopt %s rejected by the durable owner", async fault => {
    const validateHandshake = vi.fn((result: RelayRuntimeHandshakeResult) => {
      if (JSON.stringify(result.runtimeReconciliation) !== JSON.stringify(confirmed.runtimeReconciliation)) throw new Error("recovery authority mismatch");
    });
    const f = fixture({ validateHandshake });
    const runtimeReconciliation = fault === "pending" ? { state: "pending" } : { ...confirmed.runtimeReconciliation,
      ...(fault === "wrong_manifest" ? { manifestId: "other" } : {}), ...(fault === "wrong_digest" ? { receiptDigest: "b".repeat(43) } : {}),
      ...(fault === "wrong_acceptance" ? { acceptedAt: "2026-09-06T00:00:01.000Z" } : {}) };
    try {
      f.socket.message({ ...confirmed, runtimeReconciliation }); await flush();
      expect(validateHandshake).toHaveBeenCalledTimes(1); expect(f.mux.applyHandshake).not.toHaveBeenCalled();
      expect(f.onConnected).not.toHaveBeenCalled(); expect(f.client.connected).toBe(false); expect(f.socket.close).toHaveBeenCalled();
    } finally { f.client.stop(); }
  });

  it("leaves holder replay to the relay only when its upgrade response names holder-replay-request-v1 (D64)", async () => {
    for (const [header, expected] of [["other-v1, holder-replay-request-v1", true], ["holder-replay-request-v2", false], [undefined, false]] as const) {
      const socket = new Socket(), key = generateInstanceKey();
      const mux = { connectionEpoch: 0, disconnected: vi.fn(), handshakeCursors: () => ({}), applyHandshake: vi.fn(async () => undefined), receive: vi.fn(async () => undefined), requestReplay: vi.fn(async () => undefined) };
      const client = new RelayClient({ relayUrl: "wss://relay.example/runtime", instanceId: () => "instance", runnerIncarnation: () => "process",
        lease: () => "lease", key: () => key, clock: new FixedClock(Date.parse(confirmed.runtimeReconciliation.acceptedAt)), mux: mux as never,
        createWebSocket: () => socket as never });
      try {
        client.start();
        socket.emit("upgrade", { headers: header === undefined ? {} : { "konteks-relay-features": header } });
        socket.emit("open");
        socket.message(confirmed); await flush();
        expect(mux.applyHandshake).toHaveBeenCalledWith(confirmed, { holderReplayOnRequest: expected });
      } finally { client.stop(); }
    }
  });

  it("waits for async validation before epoch adoption, outbound replay and connected notification", async () => {
    const gate = Promise.withResolvers<void>();
    const f = fixture({ validateHandshake: () => gate.promise });
    try {
      f.socket.message(confirmed); await flush();
      expect(f.mux.applyHandshake).not.toHaveBeenCalled(); expect(f.client.connected).toBe(false);
      expect(f.client.emit({} as never)).toBe(false);
      gate.resolve(); await flush();
      expect(f.mux.applyHandshake).toHaveBeenCalledWith(confirmed, { holderReplayOnRequest: false }); expect(f.onConnected).toHaveBeenCalledWith(confirmed);
      expect(f.client.connected).toBe(true);
    } finally { f.client.stop(); }
  });

  it.each(["stop", "close", "closing", "rehandshake", "timeout", "inbound"])("does not promote after %s interrupts pending validation", async interruption => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    const f = fixture({ validateHandshake: () => gate.promise });
    try {
      f.socket.message(confirmed); await flush();
      if (interruption === "stop") f.client.stop();
      if (interruption === "close") f.socket.emit("close", 1006, Buffer.from(""));
      if (interruption === "closing") f.socket.readyState = 2;
      if (interruption === "rehandshake") f.client.rehandshake("new lease");
      if (interruption === "timeout") await vi.advanceTimersByTimeAsync(15_001);
      if (interruption === "inbound") f.socket.message({ channel: "assignment", direction: "to_runtime" });
      gate.resolve(); await flush();
      expect(f.mux.applyHandshake).not.toHaveBeenCalled(); expect(f.mux.receive).not.toHaveBeenCalled();
      expect(f.onConnected).not.toHaveBeenCalled(); expect(f.client.connected).toBe(false);
      if (interruption === "inbound") expect(f.socket.close).toHaveBeenCalled();
    } finally { f.client.stop(); vi.useRealTimers(); }
  });

  it("logs who closed the relay socket and why", async () => {
    const warn = vi.fn();
    const logger = { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn(), trace: vi.fn(), child: vi.fn() } as never;
    const closed = () => warn.mock.calls.filter(call => (call[0] as { event?: string }).event === "relay.socket.closed").map(call => call[0]);
    const peer = fixture({ logger });
    try {
      peer.socket.message(confirmed); await flush();
      peer.socket.emit("close", 1006, Buffer.from(""));
      expect(closed()).toEqual([expect.objectContaining({ code: 1006, closedBy: "peer_or_network", localReason: null, handshook: true })]);
    } finally { peer.client.stop(); }
    warn.mockClear();
    const local = fixture({ logger });
    try {
      local.socket.message(confirmed); await flush();
      local.client.rehandshake("stall:session:s");
      local.socket.emit("close", 1012, Buffer.from("stall:session:s"));
      expect(closed()).toEqual([expect.objectContaining({ code: 1012, reason: "stall:session:s", closedBy: "runtime",
        localReason: "rehandshake:stall:session:s" })]);
    } finally { local.client.stop(); }
  });

  it("rejects malformed inbound frames while mux cursor adoption is awaiting durability", async () => {
    const gate = Promise.withResolvers<void>();
    const f = fixture(); f.mux.applyHandshake.mockImplementation(() => gate.promise);
    try {
      f.socket.message(confirmed); await flush();
      f.socket.message({ channel: "assignment", direction: "to_runtime" });
      gate.resolve(); await flush();
      expect(f.mux.receive).not.toHaveBeenCalled(); expect(f.onConnected).not.toHaveBeenCalled();
      expect(f.client.connected).toBe(false); expect(f.socket.close).toHaveBeenCalled();
    } finally { f.client.stop(); }
  });

  it("retains actual mux replay until validation succeeds, then sends through the socket", async () => {
    const gate = Promise.withResolvers<void>(), key = generateInstanceKey();
    const mux = new ChannelMux({ recoveryAuthority: () => "manifest", clock: new FixedClock(Date.parse(confirmed.runtimeReconciliation.acceptedAt)),
      key: () => key, ackIntervalSeconds: 5, ackEveryFrames: 1, replayBufferAgeMs: 60000, replayBufferBytes: 4096,
      emit: value => f.client.emit(value), onFrame: vi.fn(), persistCursors: async () => undefined, onStall: vi.fn(), onReset: vi.fn() });
    mux.send("assignment:instance", "assignment", { instanceId: "instance", maxItems: 1, acceptedKinds: ["assistant_turn"] } as never);
    const f = fixture({ mux, validateHandshake: () => gate.promise });
    try {
      f.socket.send.mockClear();
      f.socket.message({ ...confirmed, resume: { "assignment:instance": { to_core: 0, to_runtime: 0 } } }); await flush();
      expect(f.socket.send).not.toHaveBeenCalled(); expect(mux.connectionEpoch).toBe(0);
      gate.resolve(); await flush();
      expect(f.socket.send).toHaveBeenCalledTimes(1);
      expect(JSON.parse(f.socket.send.mock.calls[0]![0])).toMatchObject({ channelId: "assignment:instance", connectionEpoch: 7, seq: 1 });
      expect(f.client.connected).toBe(true);
    } finally { f.client.stop(); }
  });

  it("fences a rejected async validator without adopting or delivering frames", async () => {
    const gate = Promise.withResolvers<void>();
    const f = fixture({ validateHandshake: () => gate.promise });
    try {
      f.socket.message(confirmed); gate.reject(new Error("durable receipt changed")); await flush();
      f.socket.message(confirmed); await flush();
      expect(f.mux.applyHandshake).not.toHaveBeenCalled(); expect(f.onConnected).not.toHaveBeenCalled();
      expect(f.client.connected).toBe(false); expect(f.socket.close).toHaveBeenCalledTimes(1);
    } finally { f.client.stop(); }
  });

  it.each(["manifest", null])("signs the exact optional accepted candidate %s", candidate => {
    const f = fixture({ appliedManifestId: () => candidate });
    try {
      const request = JSON.parse(f.socket.send.mock.calls[0]![0]); const { proof, ...body } = request;
      expect(request.appliedManifestId).toBe(candidate ?? undefined);
      expect(verifyInstanceProof(f.key.publicKey, { method: "relay_handshake", audience: CORE_AUDIENCE, subject: "instance", body }, proof)).toBe(true);
      if (candidate) expect(verifyInstanceProof(f.key.publicKey, { method: "relay_handshake", audience: CORE_AUDIENCE, subject: "instance", body: { ...body, appliedManifestId: "other" } }, proof)).toBe(false);
    } finally { f.client.stop(); }
  });

  describe("control delivery observability (D134)", () => {
    const login = () => ({ type: "runtime_agent_login_delivery", method: "POST", path: { instanceId: "instance" },
      nodeId: "node", connectionRef: "connection", connectionEpoch: 7,
      intent: { loginId: "login", tenantId: "tenant", instanceId: "instance", agentId: "codex", action: "start" },
      keyId: "control", nonce: "N".repeat(22), issuedAt: confirmed.runtimeReconciliation.acceptedAt,
      expiresAt: "2026-09-06T00:00:30.000Z", signature: "A".repeat(86) });
    const revisionControl = () => {
      const intent = { schemaVersion: "remote-execution-revision-control-v1" as const, negotiatedCapability: "execution-revision-control-v1" as const,
        intentId: "revision-intent", tenantId: "tenant", instanceId: "instance", executionId: "execution", executionRevision: 1, checkId: "check",
        policyRevision: null, connectionRef: "connection", connectionEpoch: 7, reason: "authority_revoked" as const,
        issuedAt: confirmed.runtimeReconciliation.acceptedAt, deadlineAt: "2026-09-06T00:00:02.000Z" };
      return { type: "runtime_execution_revision_control_delivery", method: "POST", path: { instanceId: "instance" }, nodeId: "node",
        connectionRef: "connection", connectionEpoch: 7, intent, intentDigest: computeExecutionRevisionControlIntentDigest(intent),
        keyId: "control", nonce: "N".repeat(22), issuedAt: intent.issuedAt, expiresAt: intent.deadlineAt, signature: "A".repeat(86) };
    };
    const sessionFrame = { channel: "session", direction: "to_runtime", channelId: "session:s", connectionEpoch: 7, seq: 3,
      issuedAt: confirmed.runtimeReconciliation.acceptedAt, body: { kind: "acp", message: { jsonrpc: "2.0", method: "session/prompt", params: { prompt: "secret prompt" } } } };
    const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn(), trace: vi.fn(), child: vi.fn() });
    const events = (mock: ReturnType<typeof vi.fn>, event: string) =>
      mock.mock.calls.map(call => call[0] as Record<string, unknown>).filter(fields => fields.event === event);
    const handled = async () => undefined;
    const kinds = [
      ["runtime_agent_login_delivery", "login", login, { onAgentLogin: handled }],
      ["runtime_update_delivery", "update", runtimeUpdate, { onRuntimeUpdate: handled }],
      ["runtime_permission_answer_delivery", "intent", answer, { onPermissionAnswer: handled }],
      ["runtime_cancellation_delivery", "intent", cancellation, { onCancellation: handled }],
      ["runtime_execution_revision_control_delivery", "revision-intent", revisionControl, { onExecutionRevisionControl: handled }],
      ["runtime_diagnostic_carrier_companion_delivery", "diagnostic-delivery", diagnosticCompanion, { onDiagnosticCompanion: handled }],
    ] as const;

    it.each(kinds)("logs %s on arrival with its id, epoch and outcome", async (kind, id, delivery, receivers) => {
      const log = logger();
      const f = fixture({ logger: log as never, ...receivers } as never);
      try {
        f.socket.message(confirmed); await flush();
        f.socket.message(delivery()); await flush();
        expect(events(log.info, "control_delivery.received")).toEqual([{ event: "control_delivery.received", kind, id, connectionEpoch: 7, outcome: "handled" }]);
        expect(JSON.stringify(log.info.mock.calls)).not.toContain("A".repeat(86));
      } finally { f.client.stop(); }
    });

    it("logs a repeat as a duplicate and a refusal with its code", async () => {
      const log = logger();
      const f = fixture({ logger: log as never, onAgentLogin: async () => "duplicate",
        onRuntimeUpdate: async () => { throw new RemoteInstanceError("temporarily_unavailable", "Runtime update admission is busy."); } });
      try {
        f.socket.message(confirmed); await flush();
        f.socket.message(login()); await flush();
        f.socket.message(runtimeUpdate()); await flush();
        // A copy signed for another socket is refused before its receiver; cancellation still closes the socket.
        f.socket.message({ ...cancellation(), connectionEpoch: 8 }); await flush();
        expect(events(log.info, "control_delivery.received")).toEqual([
          { event: "control_delivery.received", kind: "runtime_agent_login_delivery", id: "login", connectionEpoch: 7, outcome: "duplicate" },
          { event: "control_delivery.received", kind: "runtime_update_delivery", id: "update", connectionEpoch: 7, outcome: "refused", code: "temporarily_unavailable" },
          { event: "control_delivery.received", kind: "runtime_cancellation_delivery", id: "intent", connectionEpoch: 8, outcome: "refused", code: "recovery_required" },
        ]);
        expect(f.socket.close).toHaveBeenCalledWith(1011, "durable_receive_failed");
      } finally { f.client.stop(); }
    });

    it("logs one drop per frame that reaches the socket a re-handshake is leaving, never its payload", async () => {
      const log = logger();
      const onAgentLogin = vi.fn(handled);
      const f = fixture({ logger: log as never, onAgentLogin });
      try {
        f.socket.message(confirmed); await flush();
        f.client.rehandshake("lease_rotation");
        f.socket.message(login()); f.socket.message(sessionFrame); await flush();
        expect(onAgentLogin).not.toHaveBeenCalled();
        expect(f.mux.receive).not.toHaveBeenCalled();
        expect(events(log.warn, "relay.frame.dropped")).toEqual([
          { event: "relay.frame.dropped", kind: "runtime_agent_login_delivery", id: "login", reason: "superseded_socket", connectionEpoch: 7 },
          { event: "relay.frame.dropped", kind: "session", id: "session:s", seq: 3, reason: "superseded_socket", connectionEpoch: 7 },
        ]);
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain("secret prompt");
      } finally { f.client.stop(); }
    });

    it("logs one drop per frame buffered during handshake adoption that a close discards", async () => {
      const log = logger();
      const onAgentLogin = vi.fn(handled);
      const f = delayedAdoption({ logger: log as never, onAgentLogin });
      try {
        await flush(); f.socket.message(login()); await flush();
        f.socket.emit("close", 1006, Buffer.from(""));
        f.adoption.resolve(); await flush();
        expect(onAgentLogin).not.toHaveBeenCalled();
        expect(events(log.warn, "relay.frame.dropped")).toEqual([
          { event: "relay.frame.dropped", kind: "runtime_agent_login_delivery", id: "login", reason: "socket_closed:1006", connectionEpoch: 7 },
        ]);
      } finally { f.client.stop(); }
    });

    it("buffers a diagnostic companion that arrives during handshake adoption instead of closing with 1002", async () => {
      const onDiagnosticCompanion = vi.fn(handled);
      const f = delayedAdoption({ onDiagnosticCompanion });
      try {
        await flush(); f.socket.message(diagnosticCompanion()); await flush();
        expect(f.socket.close).not.toHaveBeenCalled();
        expect(onDiagnosticCompanion).not.toHaveBeenCalled();
        f.adoption.resolve(); await flush();
        expect(onDiagnosticCompanion).toHaveBeenCalledOnce();
        expect(f.socket.close).not.toHaveBeenCalled();
        expect(f.client.connected).toBe(true);
      } finally { f.client.stop(); }
    });
  });
});
