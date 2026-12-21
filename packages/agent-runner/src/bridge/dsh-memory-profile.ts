import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { RemoteAssignmentMemoryReadResult } from '@konteks/remote-common';

export const DSH_MEMORY_ADAPTER_VERSION = 'konteks-dsh-system-prompt-v1';

/** DSH's native system-prompt section API. Substituted variable values are
 * literal (not rescanned as templates); the normal base prompt stays intact.
 * The llm/stream hook checks the exact effective system role before forwarding
 * any implementation request to the registered model adapter. */
export function dshMemoryModule(): string {
  return `import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
export default function apply(ctx, config) {
  const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');
  if (digest(config.rendered) !== config.renderedDigest) throw new Error('Engineering Memory digest mismatch');
  const evidence = (event, fields = {}) => appendFileSync(config.evidencePath, JSON.stringify({ event, snapshotId: config.snapshotId, revisionDigest: config.revisionDigest, renderedDigest: config.renderedDigest, ...fields }) + '\\n', { mode: 0o600 });
  ctx.inject(['systemPrompt', 'llm'], scope => {
    scope.systemPrompt.variable('konteks_engineering_memory', () => config.rendered);
    scope.systemPrompt.section({ name: 'konteks:engineering-memory', order: 10190, text: '{{konteks_engineering_memory}}' });
    scope.on('llm/stream', (options, next) => {
      // Reviewed DSH 0.1.7 uses an absent purpose for implementation turns;
      // its only auxiliary streams are compaction and session title. Refuse a
      // new purpose until reviewed instead of silently skipping observation.
      if (options.purpose && !['compaction', 'session-title'].includes(options.purpose)) throw new Error('Unreviewed DSH stream purpose');
      if (!options.purpose) {
        const systemMessages = options.messages.filter(message => message.role === 'system');
        const latest = systemMessages[systemMessages.length - 1];
        const text = typeof latest?.content === 'string' ? latest.content : Array.isArray(latest?.content) ? latest.content.filter(block => block.type === 'text').map(block => block.text).join('') : '';
        const system = text || options.system || '';
        if (config.rendered && !system.includes(config.rendered)) throw new Error('Engineering Memory missing from native system prompt');
        const containsMemory = value => typeof value === 'string' ? value.includes(config.rendered) : Array.isArray(value) ? value.some(containsMemory) : value && typeof value === 'object' ? Object.values(value).some(containsMemory) : false;
        if (config.rendered && options.messages.some(message => message.role === 'user' && containsMemory(message.content))) throw new Error('Engineering Memory present in native user prompt');
        if (typeof options.sessionId !== 'string' || !options.sessionId) throw new Error('DSH provider session identity unavailable');
        evidence('provider_system_instruction', { provider: options.provider, model: options.model, systemDigest: digest(system), sessionId: String(options.sessionId ?? '') });
      }
      return next();
    }, { global: true });
    evidence('system_section_registered');
  });
}
`;
}

export function renderDshMemoryPatch(modulePath: string, evidencePath: string, memory: RemoteAssignmentMemoryReadResult): string {
  if (createHash('sha256').update(memory.rendered, 'utf8').digest('hex') !== memory.renderedDigest) throw new Error('Engineering Memory digest mismatch');
  return [
    '- insert:', '    - id: konteks-engineering-memory', `      name: ${JSON.stringify(pathToFileURL(modulePath).href)}`, '      config:',
    `        rendered: ${JSON.stringify(memory.rendered)}`, `        renderedDigest: ${JSON.stringify(memory.renderedDigest)}`,
    `        revisionDigest: ${JSON.stringify(memory.revisionDigest)}`, `        snapshotId: ${JSON.stringify(memory.approvalSnapshotId)}`,
    `        evidencePath: ${JSON.stringify(evidencePath)}`, '',
  ].join('\n');
}

export type DshNativeMemoryEvidence = {
  version: 1;
  snapshotId: string;
  revisionDigest: string;
  renderedDigest: string;
  providerSessionId: string;
  providerCallCount: number;
  systemDigests: string[];
};
