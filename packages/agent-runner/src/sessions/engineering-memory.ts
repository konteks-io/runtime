import { createHash } from "node:crypto";
import { RemoteAssignmentMemoryReadResultSchema, RemoteInstanceError, type EngineeringMemoryApplication, type RemoteAssignmentMemoryReadResult } from "@konteks/remote-common";
import type { HostWorkingCopyBinding } from "../host/host-agent.js";
import type { BridgeProcess } from "../bridge/process.js";

const adapterVersion = "konteks-claude-project-settings-v6";
const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
export function validateEngineeringMemory(input: RemoteAssignmentMemoryReadResult | undefined) {
  if (!input) return undefined;
  const value = RemoteAssignmentMemoryReadResultSchema.parse(input);
  if (digest(value.rendered) !== value.renderedDigest) throw new RemoteInstanceError("workspace_binding_invalid", "Engineering Memory digest mismatch.");
  return value;
}

export function memoryIdentity(memory: RemoteAssignmentMemoryReadResult | undefined): string | undefined {
  return memory ? `${memory.memoryPolicyVersion}:${memory.approvalSnapshotId}:${memory.revisionDigest}:${memory.renderedDigest}` : undefined;
}

export function assertRetainedMemory(previous: string | undefined, requested: RemoteAssignmentMemoryReadResult | undefined): void {
  if (previous !== memoryIdentity(requested)) throw new RemoteInstanceError("recovery_required", "Engineering Memory identity changed; fresh provider session required.", { diagnostic: "engineering_memory_identity_changed" });
}

function memoryBridgeCapability(bridge: BridgeProcess) {
  return bridge.initializeResult.agentCapabilities?._meta?.konteksEngineeringMemory as { version?: unknown; channel?: unknown; adapterVersion?: unknown } | undefined;
}
function reviewedSystemAppend(bridge: BridgeProcess, agentId: string): boolean {
  const capability = memoryBridgeCapability(bridge);
  return agentId === "claude-code" && bridge.initializeResult.agentInfo?.version === "0.75.1" && capability?.version === 1 && capability.channel === "system_append" && capability.adapterVersion === adapterVersion;
}
export async function requireSystemAppendCapability(bridge: BridgeProcess, agentId: string, input: RemoteAssignmentMemoryReadResult | undefined, bound?: HostWorkingCopyBinding['engineeringMemory']) {
  if (!input) return;
  if (agentId === "dsh" && bound && bound.identity === memoryIdentity(input)) {
    await bound.verifyPrepared();
    return;
  }
  if (!reviewedSystemAppend(bridge, agentId)) throw new RemoteInstanceError("agent_unavailable", "Engineering Memory system-role adapter is unavailable.", { diagnostic: "engineering_memory_provider_unsupported" });
}

export function memoryRecordFields(input: RemoteAssignmentMemoryReadResult | undefined) {
  return input ? { engineeringMemoryIdentity: memoryIdentity(input) } : {};
}

export function engineeringMemoryMeta(input: RemoteAssignmentMemoryReadResult | undefined) {
  if (!input) return {};
  return { konteksEngineeringMemory: { version: input.memoryPolicyVersion, snapshotId: input.approvalSnapshotId, revisionDigest: input.revisionDigest, renderedDigest: input.renderedDigest, rendered: input.rendered } };
}

/** Return only non-secret metadata after the compatible bridge accepted the session. */
export function engineeringMemoryApplication(input: RemoteAssignmentMemoryReadResult | undefined, bridgeSessionId: string, bound?: HostWorkingCopyBinding['engineeringMemory']): EngineeringMemoryApplication | undefined {
  if (!input) return undefined;
  const { rendered: _rendered, ...snapshot } = input;
  return { version: 1, snapshot, applicationChannel: "system_append", providerDialect: bound?.providerDialect ?? "claude-acp-0.75.1", adapterVersion: bound?.adapterVersion ?? adapterVersion, providerSessionId: `sha256:${digest(bridgeSessionId)}` };
}
