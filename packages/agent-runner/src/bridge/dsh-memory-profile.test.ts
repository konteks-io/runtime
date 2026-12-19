import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { dshMemoryModule } from './dsh-memory-profile.js';

describe('DSH Memory provider boundary', () => {
  it('admits an exact system instruction and rejects a missing or user-role copy', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-memory-guard-'));
    try {
      const rendered = '{"instruction":"workspace and system marker"}';
      const renderedDigest = createHash('sha256').update(rendered).digest('hex');
      const module = await import(`data:text/javascript;base64,${Buffer.from(dshMemoryModule()).toString('base64')}`);
      let hook: ((options: unknown, next: () => unknown) => unknown) | undefined;
      module.default({ inject: (_deps: unknown, init: (scope: unknown) => void) => init({
        systemPrompt: { variable: vi.fn(), section: vi.fn() },
        on: (_event: string, callback: typeof hook) => { hook = callback; },
      }) }, { rendered, renderedDigest, snapshotId: 'snapshot', revisionDigest: 'revision', evidencePath: join(root, 'evidence.jsonl') });
      expect(hook).toBeDefined();
      const next = vi.fn(() => 'forwarded');
      const system = { role: 'system', content: `base ${rendered}` };
      expect(hook!({ sessionId: 'provider-session', messages: [system, { role: 'user', content: 'implement task' }] }, next)).toBe('forwarded');
      expect(() => hook!({ messages: [system] }, next)).toThrow('provider session identity unavailable');
      expect(() => hook!({ messages: [{ role: 'system', content: 'base' }] }, next)).toThrow('missing from native system prompt');
      expect(() => hook!({ messages: [system, { role: 'user', content: [{ type: 'text', text: rendered }] }] }, next)).toThrow('present in native user prompt');
      expect(() => hook!({ purpose: 'new-implementation-mode', messages: [system] }, next)).toThrow('Unreviewed DSH stream purpose');
      expect(hook!({ purpose: 'session-title', messages: [] }, next)).toBe('forwarded');
      expect(next).toHaveBeenCalledTimes(2);
      const events = (await readFile(join(root, 'evidence.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      expect(events.filter(event => event.event === 'provider_system_instruction')).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
