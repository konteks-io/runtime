import { describe, expect, it, vi } from 'vitest';
import type { RemoteAssignmentMemoryReadResult } from '@konteks/remote-common';
import type { BridgeProcess } from '../bridge/process.js';
import type { HostWorkingCopyBinding } from '../host/host-agent.js';
import { memoryIdentity, requireSystemAppendCapability } from './engineering-memory.js';

describe('native Memory adapter admission', () => {
  const memory: RemoteAssignmentMemoryReadResult = {
    memoryPolicyVersion: 1, eligibility: 'engineering_implementation', systemId: 'system-a',
    approvalSnapshotId: '21baf0c7-9b2e-48b4-912e-fdc0dac5abb2', revisionDigest: 'a'.repeat(64),
    renderedDigest: 'b'.repeat(64), renderedBytes: 12, boundTokenEstimate: 4, rendered: 'test content',
  };
  const bridge = { initializeResult: { agentInfo: { version: '0.75.1' }, agentCapabilities: { _meta: {
    konteksEngineeringMemory: { version: 1, channel: 'system_append', adapterVersion: 'konteks-claude-project-settings-v6' },
  } } } } as unknown as BridgeProcess;

  it('rejects Codex even if its bridge reports another adapter capability', async () => {
    await expect(requireSystemAppendCapability(bridge, 'codex', memory)).rejects.toMatchObject({ code: 'agent_unavailable' });
  });

  it('requires DSH to verify the exact pinned Memory identity', async () => {
    const verifyPrepared = vi.fn().mockResolvedValue(undefined);
    const binding = { identity: memoryIdentity(memory), verifyPrepared } as unknown as NonNullable<HostWorkingCopyBinding['engineeringMemory']>;
    await expect(requireSystemAppendCapability(bridge, 'dsh', memory, binding)).resolves.toBeUndefined();
    expect(verifyPrepared).toHaveBeenCalledOnce();
    await expect(requireSystemAppendCapability(bridge, 'dsh', memory, { ...binding, identity: 'different' })).rejects.toMatchObject({ code: 'agent_unavailable' });
  });
});
