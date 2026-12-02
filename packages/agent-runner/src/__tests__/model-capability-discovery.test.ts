import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeProcess, SpawnBridgeOptions } from "../bridge/process.js";
import { RequestError } from "@agentclientprotocol/sdk";
import { RemoteInstanceError } from "@konteks/remote-common";
import { MAX_OFFERED_MODEL_VALUES, definiteModelDiscoveryFailure, discoverBridgeModelCapability, discoverySessionTimeoutMs, exactSelect } from "../bridge/model-capability.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

const spec = { family: { agentId: "codex" } } as never;
const exactModel = [{ id: "exact-model-id", name: "anything", category: "other", type: "select", currentValue: "sonnet", options: [{ value: "sonnet", name: "Sonnet" }, { value: "opus", name: "Opus" }] }];

function fixture(options: unknown) {
  let handlers: SpawnBridgeOptions["handlers"] | undefined;
  const stop = vi.fn(async () => undefined), prompt = vi.fn(), closeSession = vi.fn(async () => ({}));
  const newSession = vi.fn(async (_request: { cwd: string; mcpServers: unknown[] }) => ({ sessionId: "discovery-private", configOptions: options }));
  const spawn = vi.fn(async (input: SpawnBridgeOptions) => {
    handlers = input.handlers;
    return { connection: { newSession, prompt } as never, initializeResult: { protocolVersion: 1, agentCapabilities: {} }, exited: false, stderrTail: () => [], stop } satisfies BridgeProcess;
  });
  return { spawn, stop, prompt, newSession, closeSession, handlers: () => handlers };
}

describe("supervisor-only ACP model capability discovery", () => {
  it("advertises only Codex raw model-list offers and uses its explicit default instead of an injected current value", () => {
    const result = exactSelect(
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "gpt-6.1-sol",
        options: [
          { value: "gpt-6.1-sol", name: "Injected current" },
          { value: "actual-default", name: "Actual default" },
        ],
        _meta: {
          konteksModelOffer: {
            source: "codex-model-list.v1",
            offeredValues: ["actual-default"],
            defaultValue: "actual-default",
          },
        },
      },
      "codex",
    );
    expect(result).toEqual({
      currentValue: "actual-default",
      offeredValues: ["actual-default"],
      offeredOptions: [{ value: "actual-default", name: "Actual default" }],
    });
  });

  it.each([
    undefined,
    { source: "codex-model-list.v1", offeredValues: ["actual-default"], defaultValue: null },
    { source: "untrusted", offeredValues: ["actual-default"], defaultValue: "actual-default" },
    {
      source: "codex-model-list.v1",
      offeredValues: ["not-an-option"],
      defaultValue: "not-an-option",
    },
    {
      source: "codex-model-list.v1",
      offeredValues: ["actual-default", "actual-default"],
      defaultValue: "actual-default",
    },
    {
      source: "codex-model-list.v1",
      offeredValues: ["actual-default"],
      defaultValue: "injected",
      extra: true,
    },
  ])("refuses missing or unproven Codex model-list provenance (%j)", (marker) => {
    expect(() =>
      exactSelect(
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: "injected",
          options: [
            { value: "injected", name: "Injected current" },
            { value: "actual-default", name: "Actual default" },
          ],
          _meta: { konteksModelOffer: marker },
        },
        "codex",
      ),
    ).toThrow();
  });

  it("uses one dedicated bridge, an empty private cwd and no MCP, then removes all temporary state", async () => {
    const root = await mkdtemp(join(tmpdir(), "model-discovery-test-")); roots.push(root);
    const f = fixture(exactModel);
    const result = await discoverBridgeModelCapability({ configId: "exact-model-id", workspaceRoot: root, spec, spawn: f.spawn, initializeTimeoutMs: 1_000, clientVersion: "1.0.0" });
    expect(result).toEqual({ currentValue: "sonnet", offeredValues: ["sonnet", "opus"], offeredOptions: [{ value: "sonnet", name: "Sonnet" }, { value: "opus", name: "Opus" }] });
    expect(f.newSession).toHaveBeenCalledWith(expect.objectContaining({ cwd: expect.stringContaining(".model-discovery-"), mcpServers: [] }));
    const cwd = f.newSession.mock.calls[0]![0].cwd;
    await expect(access(cwd)).rejects.toThrow();
    expect(f.prompt).not.toHaveBeenCalled();
    expect(f.stop).toHaveBeenCalledOnce();
    await expect(f.handlers()!.onRequestPermission({} as never)).rejects.toThrow(/discovery/i);
    await expect(f.handlers()!.onCreateElicitation({} as never)).rejects.toThrow(/discovery/i);
  });

  it("runs on a lent resident bridge without spawning or stopping it and closes its discovery session", async () => {
    const root = await mkdtemp(join(tmpdir(), "model-discovery-test-")); roots.push(root);
    const f = fixture(exactModel);
    const lent = { connection: { newSession: f.newSession, prompt: f.prompt, closeSession: f.closeSession } as never,
      initializeResult: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } }, exited: false, stderrTail: () => [], stop: f.stop } satisfies BridgeProcess;
    const result = await discoverBridgeModelCapability({ configId: "exact-model-id", workspaceRoot: root, spec, spawn: f.spawn, bridge: lent, initializeTimeoutMs: 1_000, clientVersion: "1.0.0" });
    expect(result).toEqual({ currentValue: "sonnet", offeredValues: ["sonnet", "opus"], offeredOptions: [{ value: "sonnet", name: "Sonnet" }, { value: "opus", name: "Opus" }] });
    expect(f.spawn).not.toHaveBeenCalled();
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.prompt).not.toHaveBeenCalled();
    expect(f.closeSession).toHaveBeenCalledWith({ sessionId: "discovery-private" });
    await expect(access(f.newSession.mock.calls[0]![0].cwd)).rejects.toThrow();
  });

  it("stops a lent bridge that cannot close or does not confirm closing its discovery session, so it is never parked holding it", async () => {
    const root = await mkdtemp(join(tmpdir(), "model-discovery-test-")); roots.push(root);
    const f = fixture(exactModel);
    const unsupported = { connection: { newSession: f.newSession, prompt: f.prompt, closeSession: f.closeSession } as never,
      initializeResult: { protocolVersion: 1, agentCapabilities: {} }, exited: false, stderrTail: () => [], stop: f.stop } satisfies BridgeProcess;
    await expect(discoverBridgeModelCapability({ configId: "exact-model-id", workspaceRoot: root, spec, bridge: unsupported, initializeTimeoutMs: 1_000, clientVersion: "1.0.0" }))
      .resolves.toMatchObject({ currentValue: "sonnet" });
    expect(f.closeSession).not.toHaveBeenCalled();
    expect(f.stop).toHaveBeenCalledOnce();

    const refusingStop = vi.fn(async () => undefined);
    const refusing = { connection: { newSession: f.newSession, prompt: f.prompt, closeSession: vi.fn(async () => { throw new Error("close failed"); }) } as never,
      initializeResult: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } }, exited: false, stderrTail: () => [], stop: refusingStop } satisfies BridgeProcess;
    await expect(discoverBridgeModelCapability({ configId: "exact-model-id", workspaceRoot: root, spec, bridge: refusing, initializeTimeoutMs: 1_000, clientVersion: "1.0.0" }))
      .resolves.toMatchObject({ currentValue: "sonnet" });
    expect(refusingStop).toHaveBeenCalledOnce();
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it("waits longer on each attempt, within a bound, instead of a fixed session bootstrap deadline", () => {
    expect([1, 2, 3, 4].map(attempt => discoverySessionTimeoutMs(30_000, attempt))).toEqual([30_000, 60_000, 120_000, 120_000]);
    expect([1, 2, 3, 4].map(attempt => discoverySessionTimeoutMs(2, attempt))).toEqual([2, 4, 8, 16]);
    // A longer agent deadline (Antigravity) is never shortened.
    expect(discoverySessionTimeoutMs(150_000, 3)).toBe(150_000);
  });

  it("calls only a sign-in failure, a refusal or a malformed answer definite; deadlines and internal errors are transient", () => {
    expect(definiteModelDiscoveryFailure(new RemoteInstanceError("agent_auth_required", "sign in"))).toBe(true);
    expect(definiteModelDiscoveryFailure(new RemoteInstanceError("agent_unavailable", "failed", { cause: new RequestError(-32000, "Authentication required") }))).toBe(true);
    expect(definiteModelDiscoveryFailure(new RemoteInstanceError("agent_unavailable", "failed", { cause: new RequestError(-32602, "Invalid params") }))).toBe(true);
    expect(definiteModelDiscoveryFailure(new RemoteInstanceError("agent_unavailable", "x", { diagnostic: "model_discovery_refused" }))).toBe(true);
    expect(definiteModelDiscoveryFailure(new RemoteInstanceError("agent_unavailable", "ACP model discovery session deadline elapsed.", { retryable: true, diagnostic: "model_discovery_session_new_deadline" }))).toBe(false);
    expect(definiteModelDiscoveryFailure(new RemoteInstanceError("agent_unavailable", "failed", { cause: new RequestError(-32603, "Internal error") }))).toBe(false);
    expect(definiteModelDiscoveryFailure(new Error("spawn failed"))).toBe(false);
  });

  it("names a malformed answer as a definite refusal", async () => {
    const root = await mkdtemp(join(tmpdir(), "model-discovery-test-")); roots.push(root);
    const f = fixture([]);
    const error = await discoverBridgeModelCapability({ configId: "exact-model-id", workspaceRoot: root, spec, spawn: f.spawn, initializeTimeoutMs: 1_000, clientVersion: "1.0.0" }).catch(caught => caught);
    expect(definiteModelDiscoveryFailure(error)).toBe(true);
  });

  it("stops a timed-out lent bridge and retries discovery on a fresh process with exponential backoff", async () => {
    const root = await mkdtemp(join(tmpdir(), "model-discovery-test-")); roots.push(root);
    let lentExited = false;
    const lentStop = vi.fn(async () => { lentExited = true; });
    const lent = { connection: { newSession: vi.fn(() => new Promise<never>(() => undefined)) } as never,
      initializeResult: { protocolVersion: 1, agentCapabilities: {} }, get exited() { return lentExited; }, stderrTail: () => [], stop: lentStop } satisfies BridgeProcess;
    const f = fixture(exactModel);
    const delays: number[] = [];

    await expect(discoverBridgeModelCapability({ configId: "exact-model-id", workspaceRoot: root, spec,
      spawn: f.spawn, bridge: lent, initializeTimeoutMs: 1_000, sessionTimeoutMs: 2,
      retryRandom: () => 0.5, retrySleep: async delayMs => { delays.push(delayMs); }, clientVersion: "1.0.0" }))
      .resolves.toEqual({ currentValue: "sonnet", offeredValues: ["sonnet", "opus"], offeredOptions: [{ value: "sonnet", name: "Sonnet" }, { value: "opus", name: "Opus" }] });
    expect(lent.connection.newSession).toHaveBeenCalledOnce();
    expect(lentStop).toHaveBeenCalledOnce();
    expect(f.spawn).toHaveBeenCalledOnce();
    expect(f.newSession).toHaveBeenCalledOnce();
    expect(delays).toEqual([500]);
  });

  it("matches only the reviewed id and exact select shape, never labels or category", async () => {
    const root = await mkdtemp(join(tmpdir(), "model-discovery-test-")); roots.push(root);
    for (const options of [
      [{ id: "other", name: "exact-model-id", category: "model", type: "select", currentValue: "sonnet", options: [{ value: "sonnet", name: "Sonnet" }] }],
      [{ id: "exact-model-id", name: "Model", category: "model", type: "boolean", currentValue: true }],
      [{ id: "exact-model-id", name: "Model", type: "select", currentValue: "missing", options: [{ value: "sonnet", name: "Sonnet" }] }],
    ]) {
      const f = fixture(options);
      await expect(discoverBridgeModelCapability({ configId: "exact-model-id", workspaceRoot: root, spec, spawn: f.spawn, initializeTimeoutMs: 1_000, clientVersion: "1.0.0" })).rejects.toThrow();
      expect(f.stop).toHaveBeenCalledOnce();
    }
  });

  it("reports each option's name and group, skipping malformed entries and repeats", () => {
    const result = exactSelect({ id: "model", name: "Model", type: "select", currentValue: '["deepseek-official","deepseek-flash"]', options: [
      { group: "deepseek-official", name: "DeepSeek", options: [
        { value: '["deepseek-official","deepseek-flash"]', name: "DeepSeek V4.1 Flash" },
        { value: '["deepseek-official","deepseek-flash"]', name: "repeat" },
        { value: "", name: "empty" },
      ] },
      { group: "openrouter", name: "Open\u0007Router", options: [{ value: '["openrouter","x-ai/grok-4.5"]', name: "Grok 4.5" }] },
    ] } as never, "dsh");
    expect(result).toEqual({
      currentValue: '["deepseek-official","deepseek-flash"]',
      offeredValues: ['["deepseek-official","deepseek-flash"]', '["openrouter","x-ai/grok-4.5"]'],
      offeredOptions: [
        { value: '["deepseek-official","deepseek-flash"]', name: "DeepSeek V4.1 Flash", group: "deepseek-official", groupName: "DeepSeek" },
        { value: '["openrouter","x-ai/grok-4.5"]', name: "Grok 4.5", group: "openrouter", groupName: "Open Router" },
      ],
    });
  });

  it("above the wire bound keeps known models first and the current value, instead of failing", () => {
    const unknown = Array.from({ length: 200 }, (_value, index) => ({ value: JSON.stringify(["acme", `house-${index}`]), name: `House ${index}` }));
    const known = [
      { value: '["deepseek-official","deepseek-flash"]', name: "Flash" },
      { value: '["openai","gpt-5.6-sol"]', name: "Sol" },
    ];
    const current = JSON.stringify(["acme", "house-199"]);
    const result = exactSelect({ id: "model", name: "Model", type: "select", currentValue: current,
      options: [{ group: "acme", name: "Acme", options: unknown }, { group: "known", name: "Known", options: known }] } as never, "dsh");
    expect(result.offeredValues).toHaveLength(MAX_OFFERED_MODEL_VALUES);
    expect(result.offeredValues).toContain(current);
    expect(result.offeredValues).toContain('["deepseek-official","deepseek-flash"]');
    expect(result.offeredValues).toContain('["openai","gpt-5.6-sol"]');
    expect(result.offeredOptions.map(option => option.value)).toEqual(result.offeredValues);
    // The agent's own order is kept among what is reported.
    expect(result.offeredValues.indexOf(current)).toBeLessThan(result.offeredValues.indexOf('["openai","gpt-5.6-sol"]'));
  });

  it("settles a whole read within its deadline when the bridge never answers session/new", async () => {
    const root = await mkdtemp(join(tmpdir(), "model-discovery-test-")); roots.push(root);
    const f = fixture(exactModel);
    f.newSession.mockImplementation(() => new Promise(() => undefined));
    const started = Date.now();
    await expect(discoverBridgeModelCapability({ configId: "exact-model-id", workspaceRoot: root, spec, spawn: f.spawn,
      initializeTimeoutMs: 1_000, clientVersion: "1.0.0", sessionTimeoutMs: 5_000, discoveryDeadlineMs: 25,
      retrySleep: async () => undefined }))
      .rejects.toMatchObject({ code: "agent_unavailable", diagnostic: "model_discovery_deadline" });
    expect(Date.now() - started).toBeLessThan(1_000);
    // The attempt's own process was stopped, and its private workspace removed.
    expect(f.stop).toHaveBeenCalledOnce();
    await expect(access(f.newSession.mock.calls[0]![0].cwd)).rejects.toThrow();
  });

  // A capped session timer can fire a millisecond before Date.now() reaches the
  // deadline; that sliver of budget must not start another bridge, nor may the
  // backoff sleep past the deadline before giving up.
  it("ends at the deadline when the remaining budget is shorter than the next backoff", async () => {
    const root = await mkdtemp(join(tmpdir(), "model-discovery-test-")); roots.push(root);
    const f = fixture(exactModel);
    f.newSession.mockRejectedValue(new RemoteInstanceError("agent_unavailable", "busy", { retryable: true }));
    const delays: number[] = [];
    await expect(discoverBridgeModelCapability({ configId: "exact-model-id", workspaceRoot: root, spec, spawn: f.spawn,
      initializeTimeoutMs: 1_000, clientVersion: "1.0.0", sessionTimeoutMs: 5_000, discoveryDeadlineMs: 400,
      retryRandom: () => 0.5, retrySleep: async delayMs => { delays.push(delayMs); } }))
      .rejects.toMatchObject({ code: "agent_unavailable", diagnostic: "model_discovery_deadline" });
    expect(delays).toEqual([]);
    expect(f.spawn).toHaveBeenCalledOnce();
    expect(f.stop).toHaveBeenCalledOnce();
  });
});
