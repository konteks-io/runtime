import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { installOfflineAgentPackage, NativeAgentPackageProfileSchema, verifyNativeRelease } from "@konteks/remote-release";
import { RunnerConfigSchema, resolveBridgeSpawnSpec, spawnBridge } from "@konteks/remote-agent-runner";
import { extendE2ERealRelease, extendE2ESmokeRelease, prepareE2ERealRelease, prepareE2ESmokeRelease, reissueE2ERelease } from "../e2e/smoke-release.js";

/**
 * The fake bridge starts with `#!/usr/bin/env node`, so it exec()s twice: once
 * into env before spawn returns, then into node. When the runner reads the
 * new process's identity during that second exec, /proc/<pid>/cmdline can be
 * empty, and the runner stops the candidate and refuses with its retryable
 * `bridge_process_identity_capture_failed` (10-14: three CI failures, one of
 * them the v0.16.0 release run). Real bridges exec once. Retry exactly that
 * refusal, as the runner's contract says, and nothing else.
 */
async function spawnSettledBridge<T>(spawn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await spawn();
    } catch (error) {
      const refusal = error as { retryable?: boolean; diagnostic?: string };
      if (attempt >= 3 || refusal.retryable !== true || refusal.diagnostic !== "bridge_process_identity_capture_failed") throw error;
    }
  }
}

describe("signed E2E ACP releases", () => {
  it("adds a second machine platform without losing the original signed artifacts", async () => {
    const root = await mkdtemp(join(tmpdir(), "konteks-e2e-two-platforms-"));
    try {
      const directory = join(root, ".runtime", "native-cloud");
      const mac = await prepareE2ESmokeRelease({
        gate: "1", directory, origin: "https://127.0.0.1:7443",
        platform: { os: "macos", architecture: "arm64" },
      });
      const linux = await extendE2ESmokeRelease({
        gate: "1", directory, origin: "https://127.0.0.1:7443",
        platform: { os: "debian", architecture: "arm64" },
        bundleVersion: "0.1.1-e2e",
      });
      const release = verifyNativeRelease(linux.manifest, [mac.root]);
      expect(release.manifest.nativeArtifacts).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "connector", os: "macos", architecture: "arm64" }),
        expect.objectContaining({ kind: "agent_bridge", agentId: "codex", os: "macos", architecture: "arm64" }),
        expect.objectContaining({ kind: "connector", os: "debian", architecture: "arm64" }),
        expect.objectContaining({ kind: "agent_bridge", agentId: "codex", os: "debian", architecture: "arm64" }),
      ]));
      expect(linux.manifest.modelCapabilityMappings).toEqual(expect.arrayContaining([
        expect.objectContaining({ bridgeProfileRef: "e2e-fake-codex-acp-debian-arm64" }),
      ]));
      const linuxArtifact = release.manifest.nativeArtifacts?.find(item => item.agentId === "codex" && item.os === "debian");
      const profile = await installOfflineAgentPackage(join(directory, "codex-debian-arm64.tgz"), join(root, "linux-agent"), linuxArtifact!);
      expect(profile.os).toBe("debian");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("adds a real Windows connector and Codex package to the signed local release", async () => {
    const root = await mkdtemp(join(tmpdir(), "konteks-e2e-windows-release-"));
    try {
      const directory = join(root, ".runtime", "native-cloud");
      const mac = await prepareE2ESmokeRelease({ gate: "1", directory, origin: "https://127.0.0.1:7443", platform: { os: "macos", architecture: "arm64" } });
      const windows = { os: "windows" as const, architecture: "amd64" as const };
      const external = await writeExternalCodexPackage(root, windows);
      const connectorPath = join(root, "external-connector.exe");
      await writeFile(connectorPath, Buffer.from("MZ-local-test-connector"));
      const prepared = await extendE2ERealRelease({
        gate: "1", realAgentGate: "1", directory, origin: "https://127.0.0.1:7443",
        bundleVersion: "0.1.1-e2e", platform: windows, connectorPath,
        packagePath: external.archive, profilePath: external.profile,
      });
      const release = verifyNativeRelease(prepared.manifest, [mac.root]).manifest;
      expect(release.nativeArtifacts).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "connector", os: "macos" }),
        expect.objectContaining({ kind: "connector", os: "windows", architecture: "amd64", url: "https://127.0.0.1:7443/__e2e/native/connector-windows-amd64.exe", digest: hash(await readFile(connectorPath)) }),
        expect.objectContaining({ kind: "agent_bridge", agentId: "codex", os: "windows", architecture: "amd64", url: "https://127.0.0.1:7443/__e2e/native/codex-windows-amd64.tgz" }),
      ]));
      expect(release.modelCapabilityMappings).toEqual(expect.arrayContaining([
        expect.objectContaining({ bridgeProfileRef: "e2e-real-codex-acp-windows-amd64", modelIdentities: [{ value: "gpt-5.6-sol", canonicalProviderId: "openai", canonicalModelId: "gpt-5.6-sol" }] }),
      ]));
      const agent = release.nativeArtifacts?.find(item => item.agentId === "codex" && item.os === "windows");
      expect((await installOfflineAgentPackage(join(directory, "codex-windows-amd64.tgz"), join(root, "windows-agent"), agent!)).os).toBe("windows");
      await expect(extendE2ERealRelease({ gate: "1", realAgentGate: "0", directory, origin: "https://127.0.0.1:7443", bundleVersion: "0.1.2-e2e", platform: windows, connectorPath, packagePath: external.archive, profilePath: external.profile })).rejects.toThrow(/E2E smoke release/i);
      const replacement = join(root, "replacement.exe");
      await writeFile(replacement, Buffer.from("MZ-updated-test-connector"));
      const reissued = await reissueE2ERelease({ directory, bundleVersion: "0.1.2-e2e", connectorPath: replacement, platform: windows });
      const checked = verifyNativeRelease(reissued, [mac.root]).manifest.nativeArtifacts!;
      expect(checked.find(item => item.kind === "connector" && item.os === "macos")?.digest).toBe(mac.manifest.nativeArtifacts?.find(item => item.kind === "connector")?.digest);
      expect(checked.find(item => item.kind === "connector" && item.os === "windows")?.digest).toBe(hash(await readFile(replacement)));
      expect(await readFile(join(directory, "connector-windows-amd64.exe"))).toEqual(await readFile(replacement));
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("keeps the private E2E Core control authority in a freshly prepared release root", async () => {
    const root = await mkdtemp(join(tmpdir(), "konteks-e2e-control-root-"));
    try {
      const directory = join(root, ".runtime", "native-cloud");
      const privateDir = join(root, ".runtime", "private");
      await mkdir(privateDir, { recursive: true, mode: 0o700 });
      const control = {
        keyId: "e2e-local-native-control-1",
        publicKeyJwk: generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }),
      };
      await writeFile(join(privateDir, "native-control-public.json"), JSON.stringify(control), {
        mode: 0o600,
      });
      const prepared = await prepareE2ESmokeRelease({
        gate: "1",
        directory,
        origin: "https://127.0.0.1:7443",
        platform: { os: "macos", architecture: "arm64" },
      });
      expect(prepared.root.coreControlKeys).toEqual([control]);
      const saved = JSON.parse(await readFile(join(directory, "release-roots.json"), "utf8"));
      expect(saved.roots[0].coreControlKeys).toEqual([control]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("answers the Codex account probe with a deterministic E2E identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "konteks-e2e-codex-account-"));
    try {
      const prepared = await prepareE2ESmokeRelease({
        gate: "1",
        directory: join(root, ".runtime", "native-cloud"),
        origin: "https://127.0.0.1:7443",
        platform: { os: "macos", architecture: "arm64" },
      });
      const artifact = prepared.manifest.nativeArtifacts?.find((item) => item.agentId === "codex");
      const prefix = join(root, "installed-agent");
      await installOfflineAgentPackage(prepared.artifactFiles.agent, prefix, artifact!);
      const replies = execFileSync(join(prefix, "bin", "codex"), ["app-server"], {
        encoding: "utf8",
        input: [
          JSON.stringify({
            method: "initialize",
            id: 1,
            params: { clientInfo: { name: "konteks_identity_probe", version: "0.1.0" } },
          }),
          JSON.stringify({ method: "initialized", params: {} }),
          JSON.stringify({ method: "account/read", id: 2, params: { refreshToken: false } }),
          "",
        ].join("\n"),
      })
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(replies).toEqual([
        { id: 1, result: expect.any(Object) },
        { id: 2, result: { account: { type: "chatgpt", email: "codex@e2e.konteks.test" } } },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("installs and executes one Codex-shaped ACP bridge through the normal verified package boundary", async () => {
    const root = await mkdtemp(join(tmpdir(), "konteks-e2e-smoke-release-"));
    try {
      const prepared = await prepareE2ESmokeRelease({ gate: "1", directory: join(root, ".runtime", "native-cloud"), origin: "https://127.0.0.1:7443", platform: { os: "macos", architecture: "arm64" } });
      const release = verifyNativeRelease(prepared.manifest, [prepared.root]);
      expect(Date.parse(release.manifest.expiresAt) - Date.now()).toBeGreaterThan(365 * 24 * 60 * 60 * 1_000);
      const artifact = release.manifest.nativeArtifacts?.find(item => item.agentId === "codex");
      expect(artifact?.format).toBe("offline_agent_tgz");
      expect(release.manifest.modelCapabilityMappings).toEqual([
        expect.objectContaining({
          bridgeProfileRef: artifact?.id,
          bridgeArtifactDigest: artifact?.digest,
          configId: "model",
          optionType: "select",
          modelIdentities: [{ value: "gpt-5.6-sol", canonicalProviderId: "openai", canonicalModelId: "gpt-5.6-sol" }],
        }),
        // The person's own DeepSeek Harness: no artifact, bound by agent and supported versions.
        expect.objectContaining({
          hostAgent: { agentId: "dsh", versions: { min: "0.1.5-rc.3", belowCore: "0.1.8" } },
          configId: "model",
          modelIdentities: [
            { value: '["deepseek-official","deepseek-flash"]', canonicalProviderId: "deepseek", canonicalModelId: "deepseek-flash" },
            { value: '["deepseek-official","deepseek-v4-pro"]', canonicalProviderId: "deepseek", canonicalModelId: "deepseek-v4-pro" },
          ],
        }),
      ]);
      const prefix = join(root, "installed-agent");
      const profile = await installOfflineAgentPackage(prepared.artifactFiles.agent, prefix, artifact!);
      const credentials = join(root, "credentials"), workspace = join(root, "workspace");
      await mkdir(credentials, { mode: 0o700 }); await mkdir(workspace, { mode: 0o700 });
      const config = RunnerConfigSchema.parse({ RUNNER_AGENT_ID: "codex", RUNNER_AUTH_MODE: "agent_local_subscription", RUNNER_CREDENTIAL_DIR: credentials, RUNNER_WORKSPACE_DIR: workspace, RUNNER_BRIDGE_PREFIX: prefix, RUNNER_BRIDGE_VERSION: profile.bridge.version, RUNNER_NATIVE_PACKAGE_PROFILE: profile, RUNNER_NATIVE_PACKAGE_ARTIFACT: artifact });
      const updates: unknown[] = [];
      const bridge = await spawnSettledBridge(() => spawnBridge({ spec: resolveBridgeSpawnSpec(config), initializeTimeoutMs: 2_000, clientVersion: "e2e", handlers: { onSessionUpdate: update => updates.push(update), onRequestPermission: async () => ({ outcome: { outcome: "cancelled" } }), onCreateElicitation: async () => ({ action: "cancel" }), onExit: () => undefined } }));
      try {
        const session = await bridge.connection.newSession({ cwd: workspace, mcpServers: [] });
        expect(session.sessionId).toMatch(/^e2e-session-/);
        const secondProcess = execFileSync(process.execPath, [join(prefix, profile.bridge.entrypoint)], {
          input: [
            { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
            { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: workspace, mcpServers: [] } },
          ].map(request => JSON.stringify(request)).join("\n") + "\n",
          encoding: "utf8",
        });
        const secondSession = secondProcess.trim().split("\n").map(line => JSON.parse(line)).find(reply => reply.id === 2);
        expect(secondSession.result.sessionId).not.toBe(session.sessionId);
        expect(session.configOptions).toEqual(expect.arrayContaining([
          expect.objectContaining({
            id: "model",
            type: "select",
            currentValue: "gpt-5.6-sol",
            _meta: { konteksModelOffer: { source: "codex-model-list.v1", offeredValues: ["gpt-5.6-sol"], defaultValue: "gpt-5.6-sol" } },
            options: [{ value: "gpt-5.6-sol", name: "E2E fixture: GPT-5.6 Sol" }],
          }),
        ]));
        const governed = await bridge.connection.setSessionConfigOption({ sessionId: session.sessionId, configId: "mode", value: "read-only" });
        expect(governed.configOptions).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: "mode", type: "select", currentValue: "read-only" }),
          expect.objectContaining({ id: "model", currentValue: "gpt-5.6-sol" }),
        ]));
        await expect(bridge.connection.setSessionConfigOption({
          sessionId: session.sessionId,
          configId: "model",
          value: "gpt-5.6-sol",
        })).resolves.toEqual({ configOptions: session.configOptions });
        const repositoryUrl = "https://git.example/konteks/native-smoke.git";
        const planningInput = { goal: "Prove native planning", repositories: [{ url: repositoryUrl }] };
        const prompt = `Planning input:\n${JSON.stringify(planningInput)}\n\nFrozen assignment inputs:\n{}`;
        await expect(bridge.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: prompt }] })).resolves.toMatchObject({ stopReason: "end_turn" });
        expect(updates).toHaveLength(1);
        const update = updates[0] as { sessionId: string; update: { sessionUpdate: string; content: { type: string; text: string } } };
        expect(update).toMatchObject({
          sessionId: session.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text" } },
        });
        expect(JSON.parse(update.update.content.text)).toEqual({
          tasks: [{
            name: "native-smoke",
            repositoryUrl,
            goal: "test: prove native ACP planning transport",
            validation: "The native planning smoke reaches terminal settlement.",
            dependsOn: [],
            acceptanceCriteria: [{
              id: "AC-1",
              description: "The native planning assignment settles successfully.",
              evidenceExpectation: "The terminal settlement records an accepted candidate.",
            }],
          }],
        });
      } finally { await bridge.stop(); }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("uses a staged organization SKILL.md in the deterministic planning probe", async () => {
    const root = await mkdtemp(join(tmpdir(), "konteks-e2e-skill-probe-"));
    try {
      const prepared = await prepareE2ESmokeRelease({ gate: "1", directory: join(root, ".runtime", "native-cloud"), origin: "https://127.0.0.1:7443", platform: { os: "macos", architecture: "arm64" } });
      const artifact = prepared.manifest.nativeArtifacts?.find(item => item.agentId === "codex");
      const prefix = join(root, "installed-agent");
      await installOfflineAgentPackage(prepared.artifactFiles.agent, prefix, artifact!);
      const skillFile = join(root, "workspaces", "codex", "skills", `skills-${"a".repeat(64)}`, "org-55a94c78-20be-4869-958e-34ecdc8f2674", "SKILL.md");
      await mkdir(join(skillFile, ".."), { recursive: true });
      await writeFile(skillFile, "---\nname: native-runtime-skill-probe-20260928\n---\nNATIVE_SKILL_RUNTIME_20260928_OK\n");
      const input = [
        JSON.stringify({ method: "initialize", id: 1, params: {} }),
        JSON.stringify({ method: "session/new", id: 2, params: { cwd: root, mcpServers: [] } }),
        JSON.stringify({ method: "session/prompt", id: 3, params: { sessionId: "e2e-session-1", prompt: [
          { type: "text", text: `Required organization skills\n${JSON.stringify({ name: "org-55a94c78-20be-4869-958e-34ecdc8f2674", skillFile })}` },
          { type: "text", text: "Planning input:\n{}\n\nFrozen assignment inputs:\n{}" },
        ] } }),
        "",
      ].join("\n");
      const replies = execFileSync(join(prefix, "bridge", "fake-codex-acp"), [], { encoding: "utf8", input }).trim().split("\n").map(line => JSON.parse(line));
      const chunk = replies.find(reply => reply.method === "session/update" && reply.params.update.sessionUpdate === "agent_message_chunk");
      expect(replies).toEqual(expect.arrayContaining([expect.objectContaining({ method: "session/update", params: {
        sessionId: "e2e-session-1", update: expect.objectContaining({ sessionUpdate: "tool_call", kind: "read", status: "completed", rawInput: { file_path: skillFile } }),
      } })]));
      expect(JSON.parse(chunk.params.update.content.text).tasks[0].validation).toContain("NATIVE_SKILL_RUNTIME_20260928_OK");
      await writeFile(skillFile, "---\nname: native-runtime-skill-probe-20260928\n---\nmarker removed\n");
      const withoutMarker = execFileSync(join(prefix, "bridge", "fake-codex-acp"), [], { encoding: "utf8", input }).trim().split("\n").map(line => JSON.parse(line));
      const secondChunk = withoutMarker.find(reply => reply.method === "session/update" && reply.params.update.sessionUpdate === "agent_message_chunk");
      expect(JSON.parse(secondChunk.params.update.content.text).tasks[0].validation).not.toContain("NATIVE_SKILL_RUNTIME_20260928_OK");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("cannot prepare a fixture without the explicit gate or on a production origin", async () => {
    const directory = join(tmpdir(), "konteks-e2e-smoke-forbidden", ".runtime", "native-cloud");
    await expect(prepareE2ESmokeRelease({ gate: "0", directory, origin: "https://127.0.0.1:7443", platform: { os: "macos", architecture: "arm64" } })).rejects.toThrow(/E2E smoke release/i);
    await expect(prepareE2ESmokeRelease({ gate: "1", directory, origin: "https://releases.konteks.example", platform: { os: "macos", architecture: "arm64" } })).rejects.toThrow(/E2E smoke release/i);
  });

  it("signs an externally built complete real-Codex package without substituting the fake bridge", async () => {
    const root = await mkdtemp(join(tmpdir(), "konteks-e2e-real-release-"));
    try {
      const platform = { os: "macos" as const, architecture: "arm64" as const };
      const external = await writeExternalCodexPackage(root, platform);
      const directory = join(root, ".runtime", "native-cloud");
      const prepared = await prepareE2ERealRelease({ realAgentGate: "1", directory, origin: "https://localhost:7443", platform, packagePath: external.archive, profilePath: external.profile });
      const release = verifyNativeRelease(prepared.manifest, [prepared.root]);
      expect(Date.parse(release.manifest.expiresAt) - Date.now()).toBeGreaterThan(365 * 24 * 60 * 60 * 1_000);
      const artifact = release.manifest.nativeArtifacts?.find(item => item.agentId === "codex");
      expect(artifact).toMatchObject({ id: "e2e-real-codex-acp", url: "https://localhost:7443/__e2e/native/codex.tgz", profileDigest: hash(await readFile(external.profile)) });
      const mapping = release.manifest.modelCapabilityMappings?.find(item => item.bridgeProfileRef === artifact?.id);
      expect(mapping?.modelIdentities).toEqual(expect.arrayContaining([
        { value: "gpt-6.2-sol", canonicalProviderId: "openai", canonicalModelId: "gpt-6.2-sol" },
        { value: "gpt-6.2-astra", canonicalProviderId: "openai", canonicalModelId: "gpt-6.2-astra" },
      ]));
      expect(await readFile(prepared.artifactFiles.agent)).toEqual(await readFile(external.archive));
      const installed = await installOfflineAgentPackage(prepared.artifactFiles.agent, join(root, "installed-real-agent"), artifact!);
      expect(installed.bridge.entrypoint).toBe("bridge/codex-acp");
      await expect(prepareE2ERealRelease({ realAgentGate: "0", directory, origin: "https://localhost:7443", platform, packagePath: external.archive, profilePath: external.profile })).rejects.toThrow(/E2E smoke release/i);
      await expect(prepareE2ERealRelease({ realAgentGate: "1", directory, origin: "https://localhost:7443", platform, packagePath: "codex.tgz", profilePath: external.profile })).rejects.toThrow(/E2E smoke release/i);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("signs Claude selector aliases with reviewed canonical model identities", async () => {
    const root = await mkdtemp(join(tmpdir(), "konteks-e2e-claude-release-"));
    try {
      const platform = { os: "macos" as const, architecture: "arm64" as const };
      const external = await writeExternalAgentPackage(root, platform, "claude-code");
      const prepared = await prepareE2ERealRelease({ realAgentGate: "1", directory: join(root, ".runtime", "native-cloud"), origin: "https://localhost:7443", platform, packagePath: external.archive, profilePath: external.profile });
      const identities = verifyNativeRelease(prepared.manifest, [prepared.root]).manifest.modelCapabilityMappings?.[0]?.modelIdentities;
      expect(identities).toEqual(expect.arrayContaining([
        { value: "opus[1m]", canonicalProviderId: "anthropic", canonicalModelId: "claude-opus-5[1m]" },
        { value: "sonnet", canonicalProviderId: "anthropic", canonicalModelId: "claude-sonnet-5" },
      ]));
      expect(new Set(identities?.map(identity => identity.value)).size).toBe(identities?.length);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("signs one immutable release containing distinct Claude and Codex packages and model mappings", async () => {
    const root = await mkdtemp(join(tmpdir(), "konteks-e2e-multi-agent-release-"));
    try {
      const platform = { os: "macos" as const, architecture: "arm64" as const };
      const claude = await writeExternalAgentPackage(root, platform, "claude-code");
      const codex = await writeExternalAgentPackage(root, platform, "codex");
      const directory = join(root, ".runtime", "native-cloud");
      const old = await prepareE2ERealRelease({ realAgentGate: "1", directory, origin: "https://localhost:7443", bundleVersion: "0.1.0-e2e", platform, packagePath: claude.archive, profilePath: claude.profile });
      const prepared = await prepareE2ERealRelease({
        realAgentGate: "1",
        directory,
        origin: "https://localhost:7443",
        bundleVersion: "0.2.0-e2e",
        platform,
        packagePath: [claude.archive, codex.archive],
        profilePath: [claude.profile, codex.profile],
      });
      const release = verifyNativeRelease(prepared.manifest, [prepared.root]).manifest;
      expect(old.root.publicKeyJwk.x).toBe(prepared.root.publicKeyJwk.x);
      expect(verifyNativeRelease(old.manifest, [prepared.root]).manifest.nativeArtifacts?.filter(artifact => artifact.kind === "agent_bridge").map(artifact => artifact.agentId)).toEqual(["claude-code"]);
      expect(release.bundleVersion).toBe("0.2.0-e2e");
      expect(release.nativeArtifacts?.filter(artifact => artifact.kind === "agent_bridge").map(artifact => artifact.agentId)).toEqual(["claude-code", "codex"]);
      expect(release.modelCapabilityMappings?.map(mapping => mapping.bridgeProfileRef ?? mapping.hostAgent?.agentId)).toEqual([
        "e2e-real-claude-code-acp",
        "e2e-real-codex-acp",
        "dsh",
      ]);
      expect(release.modelCapabilityMappings?.[1]?.modelIdentities).toContainEqual({
        value: "gpt-5.6-sol",
        canonicalProviderId: "openai",
        canonicalModelId: "gpt-5.6-sol",
      });
      await expect(readFile(prepared.artifactFiles.agents["claude-code"]!)).resolves.toEqual(await readFile(claude.archive));
      await expect(readFile(prepared.artifactFiles.agents.codex!)).resolves.toEqual(await readFile(codex.archive));
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

async function writeExternalCodexPackage(root: string, platform: { os: "macos" | "windows"; architecture: "arm64" | "amd64" }) {
  return writeExternalAgentPackage(root, platform, "codex");
}

async function writeExternalAgentPackage(root: string, platform: { os: "macos" | "windows"; architecture: "arm64" | "amd64" }, agentId: "codex" | "claude-code") {
  const family = agentId === "claude-code" ? {
    bridgePackage: "@agentclientprotocol/claude-agent-acp", bridgeVersion: "0.75.1",
    bridgeEntrypoint: "bridge/claude-agent-acp", toolingPackage: "@anthropic-ai/claude-code", toolingEntrypoint: "bin/claude",
  } : {
    bridgePackage: "@agentclientprotocol/codex-acp", bridgeVersion: "1.10.0",
    bridgeEntrypoint: platform.os === "windows" ? "bridge/codex-acp.exe" : "bridge/codex-acp", toolingPackage: "@openai/codex", toolingEntrypoint: platform.os === "windows" ? "bin/codex.exe" : "bin/codex",
  };
  const files = [
    { path: family.toolingEntrypoint, bytes: Buffer.from("#!/bin/sh\nexit 0\n"), executable: true },
    { path: family.bridgeEntrypoint, bytes: Buffer.from("#!/bin/sh\nexit 0\n"), executable: true },
  ];
  const profile = NativeAgentPackageProfileSchema.parse({
    schemaVersion: 1, agentId, ...platform,
    bridge: { package: family.bridgePackage, version: family.bridgeVersion, entrypoint: family.bridgeEntrypoint, runtime: "native" },
    tooling: { package: family.toolingPackage, version: "0.153.3", entrypoint: family.toolingEntrypoint, runtime: "native" },
    files: files.map(file => ({ path: file.path, digest: hash(file.bytes), sizeBytes: file.bytes.length, executable: file.executable })),
  });
  const profileBytes = Buffer.from(JSON.stringify(profile));
  const profilePath = join(root, `external-${agentId}-konteks-agent.json`), archivePath = join(root, `external-${agentId}.tgz`);
  await writeFile(profilePath, profileBytes);
  await writeFile(archivePath, gzipSync(testTar([{ path: "konteks-agent.json", bytes: profileBytes }, ...files])));
  return { profile: profilePath, archive: archivePath };
}

function hash(bytes: Buffer): `sha256:${string}` { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }

function testTar(entries: { path: string; bytes: Buffer }[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512); header.write(entry.path, 0, 100); header.write("0000600\0", 100); header.write("0000000\0", 108); header.write("0000000\0", 116); header.write(`${entry.bytes.length.toString(8).padStart(11, "0")}\0`, 124); header.write("00000000000\0", 136); header.fill(32, 148, 156); header.write("0", 156); header.write("ustar\0", 257); header.write("00", 263); header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
    chunks.push(header, entry.bytes, Buffer.alloc((512 - entry.bytes.length % 512) % 512));
  }
  return Buffer.concat([...chunks, Buffer.alloc(1024)]);
}
