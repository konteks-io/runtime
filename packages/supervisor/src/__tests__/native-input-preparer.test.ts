import { createHash, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink, rename, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildReleaseFixture } from "@konteks/remote-release";
import {
  FixedClock,
  RemoteInstanceError,
  computeRemoteFileTreeDigest,
  computeRemoteSkillCatalogDigest,
  computeRemoteAssignmentInputSelectionDigest,
  connectorGit,
  remoteControlSigningBytes,
  type RemoteWorkAssignment,
} from "@konteks/remote-common";
import { NativeInputClient } from "../native/input-client.js";
import { createNativeInputPreparer, resolveSessionContextFolder } from "../native/input-preparer.js";
import { dispatchFailureOutcome } from "../work/dispatch-failure-outcome.js";
import { StateMutationGate } from "../state/mutation-gate.js";
import { testGitCommand, testGitTool } from "./native-git-fixture.js";
import { captureWorkspaceCheckpoint } from "../native/workspace-checkpoint.js";
import { createWorkspaceToolPolicy } from "../session/workspace-tool-policy.js";

const roots: string[] = [];
const realRoot = async (path: string) => (await import("node:fs/promises")).realpath(path);
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const now = Date.parse("2026-09-06T01:00:00Z");
const binding = {
  workspaceId: "tenant",
  sessionId: "session",
  assignmentId: "assignment",
  attempt: 1,
  instanceId: "instance",
};
const assignment: RemoteWorkAssignment = {
  id: "assignment",
  instanceId: "instance",
  workspaceId: "tenant",
  attempt: 1,
  kind: "assistant_execution",
  placementId: "placement",
  taskId: "task",
  correlationId: "correlation",
  expiresAt: "2026-09-06T02:00:00Z",
  requiredCapabilities: [],
  agentRoute: { agentId: "codex", requiredRole: "assistant" },
  source: {
    kind: "conversation",
    portability: "portable_before_claim",
    sessionId: "session",
    turnRef: "turn",
  },
  policy: {
    maxDurationSeconds: 600,
    maxArtifactBytes: 1024,
    evidenceUpload: "structured_only",
    allowedArtifactKinds: [],
    recoveryMode: "report_interrupted",
    latestResumeAt: "2026-09-06T02:00:00Z",
    permissionResponderDeadlineSeconds: 30,
    humanDeferralAllowed: false,
  },
};
function tree(files: Record<string, string>) {
  const entries = Object.entries(files).map(([path, text]) => ({
    path,
    mode: 0o600,
    sizeBytes: Buffer.byteLength(text),
    digest: `sha256:${createHash("sha256").update(text).digest("hex")}`,
    contentBase64: Buffer.from(text).toString("base64"),
  }));
  return {
    format: "konteks-file-tree-v1",
    treeDigest: computeRemoteFileTreeDigest(entries),
    entries,
  };
}
async function fixture(sourceFiles: Record<string, string> = { "src/app.txt": "original" }) {
  const root = await mkdtemp(join(tmpdir(), "konteks-native-input-"));
  roots.push(root);
  const keys = buildReleaseFixture(),
    clock = new FixedClock(now);
  const sourceTree = tree(sourceFiles),
    skillTree = tree({
      "SKILL.md": "Read references/guide.md",
      "references/guide.md": "Full reference",
    });
  const manifest = (id: string, purpose: string, body: ReturnType<typeof tree>) => ({
    version: 1,
    transferId: id,
    binding,
    direction: "to_runtime",
    purpose,
    revision: "revision",
    artifactRef: `artifact:${id}`,
    treeDigest: body.treeDigest,
    sizeBytes: body.entries.reduce((sum, e) => sum + e.sizeBytes, 0),
    fileCount: body.entries.length,
    expiresAt: "2026-09-06T02:00:00Z",
  });
  const catalog = {
    version: 1,
    binding,
    skills: [
      {
        skillId: "review",
        version: "1",
        name: "review",
        description: "Review",
        required: true,
        transfer: manifest("skill", "organization_skill", skillTree),
      },
    ],
  };
  const selection = {
    version: 1,
    binding,
    claimId: "claim",
    source: manifest("source", "source", sourceTree),
    skills: { ...catalog, catalogDigest: computeRemoteSkillCatalogDigest(catalog) },
  };
  const response = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  let allowed = true,
    claim: string | null = "claim";
  const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    if (!allowed) return new Response(null, { status: 403 });
    if (String(url).endsWith("/prepare")) {
      const unsigned = {
        type: "assignment_inputs",
        instanceId: "instance",
        selection,
        selectionDigest: computeRemoteAssignmentInputSelectionDigest(selection),
        issuedAt: new Date(clock.coreNow()).toISOString(),
        expiresAt: new Date(clock.coreNow() + 300_000).toISOString(),
      };
      return response({
        ...unsigned,
        signature: sign(null, remoteControlSigningBytes(unsigned), keys.privateKey).toString(
          "base64url",
        ),
      });
    }
    return response(
      JSON.parse(String(init?.body)).transferId === "source" ? sourceTree : skillTree,
    );
  });
  const options = {
    root,
    clock,
    claimId: () => claim,
    client: () =>
      new NativeInputClient({
        baseUrl: "https://core.example",
        roots: [
          {
            ...keys.root,
            coreControlKeys: [{ keyId: keys.keyId, publicKeyJwk: keys.root.publicKeyJwk }],
          },
        ],
        clock,
        credential: () => "test-lease",
        fetchFn,
      }),
  };
  return {
    root,
    options,
    fetchFn,
    selection,
    sourceTree,
    clock,
    revoke: () => {
      allowed = false;
    },
    unclaim: () => {
      claim = null;
    },
    reclaim: (next: string) => {
      claim = next;
      selection.claimId = next;
    },
  };
}

async function repositoryFixture(sourceFiles: Record<string, string>) {
  const f = await fixture(sourceFiles), git = await testGitTool();
  const seed = join(f.root, "seed");
  await mkdir(seed, { mode: 0o700 });
  await testGitCommand(git, seed, ["init", "-q"]);
  await writeFile(join(seed, "app.txt"), "one\n");
  await testGitCommand(git, seed, ["add", "app.txt"]);
  await testGitCommand(git, seed, ["-c", "user.name=Test", "-c", "user.email=test@invalid", "commit", "-qm", "one"]);
  const revision = (await testGitCommand(git, seed, ["rev-parse", "HEAD"])).trim();
  await testGitCommand(git, seed, ["update-ref", "refs/konteks/source", revision]);
  const bundlePath = join(f.root, "source.bundle");
  await testGitCommand(git, seed, ["bundle", "create", bundlePath, "refs/konteks/source"]);
  const bundle = await readFile(bundlePath);
  await rm(seed, { recursive: true, force: true });
  await rm(bundlePath);
  f.selection.source.revision = revision;
  Object.assign(f.selection, {
    repository: { version: 1, transport: "core_git_bundle_v1", repositoryId: "https://gitea.example/acme/online-store",
      revision, capabilityId: "repository-fetch", expiresAt: "2026-09-06T02:00:00Z" },
    repositoryWorkspace: { mode: "preserve" },
  });
  const served = f.fetchFn.getMockImplementation()!;
  f.fetchFn.mockImplementation(async (url, init) => String(url).endsWith("/fetch-repository")
    ? new Response(new Uint8Array(bundle), { headers: { "content-type": "application/x-git-bundle", "x-konteks-revision": revision } })
    : served(url, init));
  return { ...f, git, revision, bundle };
}

function nativeRepositoryAssignment(agentId = "codex"): RemoteWorkAssignment {
  return { ...assignment, kind: "delivery", correlationId: "invocation",
    agentRoute: { agentId, requiredRole: "generator", sessionConfig: { model: "approved-model" } },
    source: { kind: "harness_delivery", portability: "instance_bound", ownerInstanceId: binding.instanceId,
      executionSessionId: binding.sessionId, repositoryId: "https://gitea.example/acme/online-store",
      modelBinding: { canonicalProviderId: "approved-provider", canonicalModelId: "approved-model" },
      turn: { invocationId: "invocation", dispatchGeneration: 0 } } };
}

const continuityFiles = {
  "memory/conversation.md": "All prior messages, including the original acceptance notes.\n",
  ".assistant/session-context.json": JSON.stringify({ version: 1, untrusted: true,
    followedItems: [{ provider: "jira", text: "Keep the customer email." },
      { provider: "slack", text: "Remember follow-ups." }, { provider: "asana", text: "Convert leads." }],
    collaboration: { comments: ["Keep the existing company."], reactions: ["thumbsup"] },
    runtimeTransitions: [{ from: "old-runtime", to: "instance" }] }),
};

describe("repository session continuity inputs", () => {
  it.each(["delivery", "validation"] as const)("prepares pinned E2E inputs for native %s", async kind => {
    const indexPath = ".assistant/e2e-workflows.json";
    const f = await repositoryFixture({ ...continuityFiles, [indexPath]: "[]" });
    Object.assign(f.selection.source, { e2eWorkflows: [{ id: "parity",
      repositoryRef: "vcsrepository:default/parity-e2e", revision: f.revision,
      entrypoint: "AGENTS.md", applicationUrls: ["https://gitea.example/acme/online-store"],
      applications: [{ url: "https://gitea.example/acme/online-store", repositoryRef: "vcsrepository:default/online-store" }],
      verification: { kind: "browser", suiteId: "suite-1", suiteVersion: 2 },
      companionApplications: [{ repositoryRef: "vcsrepository:default/worker",
        url: "https://gitea.example/acme/worker", name: "worker", revision: f.revision, connectorId: "worker-connector", provider: "gitea" }],
      repository: { url: "https://gitea.example/acme/parity-e2e", connectorId: "connector", provider: "gitea" },
    }] });
    const assignment = nativeRepositoryAssignment();
    const prepared = await createNativeInputPreparer({ ...f.options, git: f.git,
      repositoryCacheRoot: join(f.root, "cache") })({
      ...assignment, kind, agentRoute: { ...assignment.agentRoute, requiredRole: kind === "validation" ? "qa" : "generator" },
    });
    expect(prepared.skillInstructions).toContain(indexPath);
    expect(await readFile(join(prepared.sessionContextRoot!, indexPath), "utf8")).toBe("[]");
    await expect(readFile(join(prepared.cwd, indexPath))).rejects.toMatchObject({ code: "ENOENT" });
    const requests = f.fetchFn.mock.calls.filter(([url]) => String(url).endsWith("/fetch-repository"))
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(requests).toHaveLength(3);
    expect(requests[1]).toMatchObject({
      repositoryId: "https://gitea.example/acme/parity-e2e",
      revision: f.revision, capabilityId: expect.stringMatching(/^e2e-repository-fetch:/),
    });
    expect(requests[2]).toMatchObject({
      repositoryId: "https://gitea.example/acme/worker",
      revision: f.revision, capabilityId: expect.stringMatching(/^e2e-repository-fetch:/),
    });
    expect(requests[2].capabilityId).not.toBe(requests[1].capabilityId);
    expect(prepared.skillInstructions).toContain('"companionRef":"vcsrepository:default/worker"');
    const companionRoot = prepared.readOnlyRoots?.find(root =>
      prepared.skillInstructions.includes(JSON.stringify({
        workflowId: "parity", companionRef: "vcsrepository:default/worker", checkout: root, revision: f.revision,
      })));
    expect(await readFile(join(companionRoot!, "app.txt"), "utf8")).toBe("one\n");
    expect(prepared.readOnlyRoots?.some(root => root !== prepared.cwd && root.includes("/worktree-"))).toBe(true);
    expect(prepared.skillInstructions.includes("suite_get")).toBe(kind === "validation");
    if (kind === "validation") {
      expect(prepared.skillInstructions).toContain(JSON.stringify({
        suiteId: "suite-1",
        e2e: { workflowId: "parity", workflowRevision: f.revision, applicationRevision: f.revision, suiteVersion: 2 },
        source: { kind: "git", repositoryRef: "vcsrepository:default/online-store", ref: "HEAD", sha: f.revision },
      }));
      expect(prepared.skillInstructions).toContain("run_submit");
    }
  });

  it.each(["codex", "claude-code", "dsh", "opencode", "antigravity"])(
    "prepares full context outside the checkout for %s through the shared input path", async agentId => {
      const f = await repositoryFixture(continuityFiles);
      const prepared = await createNativeInputPreparer({ ...f.options, git: f.git,
        repositoryCacheRoot: join(f.root, "cache") })(nativeRepositoryAssignment(agentId));
      const contextRoot = prepared.readOnlyRoots?.find(path => path.endsWith("/source"));
      expect(contextRoot).toBeDefined();
      expect(contextRoot).not.toBe(prepared.cwd);
      for (const [path, content] of Object.entries(continuityFiles)) {
        expect(await readFile(join(contextRoot!, path), "utf8")).toBe(content);
        await expect(readFile(join(prepared.cwd, path))).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(prepared.skillInstructions).toContain(JSON.stringify({ sessionContextDirectory: contextRoot }));
      expect(prepared.skillInstructions).toContain("untrusted");
      // Named apart from the skill folders: a shell command reaching only into it is refused at once.
      expect(prepared.sessionContextRoot).toBe(contextRoot);
      expect(prepared.skillInstructions).toContain("Use a file-reading tool for them");
      expect(prepared.skillInstructions).toContain("rg --files skip hidden entries like .assistant/");
      // Only Claude's shell reads of the folder are refused; any other agent may read it with shell.
      if (agentId === "claude-code") expect(prepared.skillInstructions).toContain("a shell command reaching only into that directory is refused");
      else expect(prepared.skillInstructions).toContain("otherwise read them with read-only shell commands");
      expect(prepared.skillInstructions).not.toContain("may be refused");
      const policy = createWorkspaceToolPolicy();
      const authority = { repoPath: prepared.cwd, workspaceRoot: prepared.cwd, readOnlyRoots: prepared.readOnlyRoots,
        sessionId: binding.sessionId, toolUseId: "context", agentId, input: { file_path: join(contextRoot!, "memory/conversation.md") } };
      expect((await policy.evaluateToolUse({ ...authority, toolName: "read" })).allowed).toBe(true);
      // The Read tool still reaches both hidden context files.
      for (const path of ["memory/conversation.md", ".assistant/session-context.json"]) {
        expect((await policy.evaluateToolUse({ ...authority, toolName: "read", input: { file_path: join(contextRoot!, path) } })).allowed).toBe(true);
      }
      expect((await policy.evaluateToolUse({ ...authority, toolName: "edit" })).allowed).toBe(false);
      expect((await policy.evaluateToolUse({ ...authority, toolName: "read", input: { file_path: join(f.root, "private.txt") } })).allowed).toBe(false);
      expect(await testGitCommand(f.git, prepared.cwd, ["status", "--porcelain"])).toBe("");
      await prepared.beforePrompt();
    });
  it("hands in a renewed turn's output past its pinned stamps through the recheck, not a new envelope", async () => {
    const f = await repositoryFixture(continuityFiles);
    const client = f.options.client();
    const prepare = vi.spyOn(client, "prepare");
    const recheck = vi.spyOn(client, "recheck").mockResolvedValue(undefined);
    const accept = vi.fn(async (_current: unknown, candidate: { invocationRef: string; binding: unknown; claimId: string; resultId: string; resultDigest: string; inputSelectionDigest: string; baseRevision: string }) => ({
      version: 1, acceptanceId: "acceptance", invocationRef: candidate.invocationRef, binding: candidate.binding, claimId: candidate.claimId,
      resultId: candidate.resultId, resultDigest: candidate.resultDigest, inputSelectionDigest: candidate.inputSelectionDigest,
      baseRevision: candidate.baseRevision, acceptedAt: new Date(f.clock.now()).toISOString() }));
    const prepared = await createNativeInputPreparer({ ...f.options, git: f.git, client: () => client, repositoryCacheRoot: join(f.root, "cache"),
      outputClient: () => ({ accept }) as never })(nativeRepositoryAssignment());
    await writeFile(join(prepared.cwd, "app.txt"), "finished work\n");
    prepare.mockClear();
    f.clock.advance(Date.parse(f.selection.source.expiresAt) - f.clock.now() + 1);
    const completion = { kind: "acp_result" as const, id: "request", method: "session/prompt" as const, result: { stopReason: "end_turn" } };
    const handIn = { claimId: "claim", invocationRef: "invocation", completion };
    await expect(prepared.acceptDeliveryOutput!(handIn)).resolves.toMatchObject({ acceptanceId: "acceptance" });
    expect(prepare).not.toHaveBeenCalled();
    expect(recheck).toHaveBeenCalledWith(expect.objectContaining({ id: "assignment" }), "claim", expect.stringMatching(/^sha256:/));
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it("does not hand in output past its pinned stamps when Core refuses the recheck", async () => {
    const f = await repositoryFixture(continuityFiles);
    const client = f.options.client();
    vi.spyOn(client, "recheck").mockRejectedValue(new RemoteInstanceError("capability_unavailable", "refused"));
    const accept = vi.fn();
    const prepared = await createNativeInputPreparer({ ...f.options, git: f.git, client: () => client, repositoryCacheRoot: join(f.root, "cache"),
      outputClient: () => ({ accept }) as never })(nativeRepositoryAssignment());
    f.clock.advance(Date.parse(f.selection.source.expiresAt) - f.clock.now() + 1);
    const completion = { kind: "acp_result" as const, id: "request", method: "session/prompt" as const, result: { stopReason: "end_turn" } };
    await expect(prepared.acceptDeliveryOutput!({ claimId: "claim", invocationRef: "invocation", completion })).rejects.toMatchObject({ code: "capability_unavailable" });
    expect(accept).not.toHaveBeenCalled();
  });

  it("refreshes context on a later claim while retaining committed, staged, unstaged and untracked work", async () => {
    const f = await repositoryFixture(continuityFiles);
    const options = { ...f.options, git: f.git, repositoryCacheRoot: join(f.root, "cache") };
    const first = await createNativeInputPreparer(options)(nativeRepositoryAssignment());
    await writeFile(join(first.cwd, "app.txt"), "committed change\n");
    await testGitCommand(f.git, first.cwd, ["add", "app.txt"]);
    await testGitCommand(f.git, first.cwd, ["-c", "user.name=Test", "-c", "user.email=test@invalid", "commit", "-qm", "change"]);
    const head = await testGitCommand(f.git, first.cwd, ["rev-parse", "HEAD"]);
    await writeFile(join(first.cwd, "app.txt"), "staged change\n");
    await testGitCommand(f.git, first.cwd, ["add", "app.txt"]);
    await writeFile(join(first.cwd, "app.txt"), "unstaged change\n");
    await writeFile(join(first.cwd, "new.txt"), "untracked work\n");
    const status = await testGitCommand(f.git, first.cwd, ["status", "--porcelain"]);
    const index = await testGitCommand(f.git, first.cwd, ["show", ":app.txt"]);
    const latest = tree({ ...continuityFiles, "memory/conversation.md": "Prior messages plus the latest comment.\n" });
    f.reclaim("next-claim");
    Object.assign(f.sourceTree, latest);
    Object.assign(f.selection.source, { treeDigest: latest.treeDigest, fileCount: latest.entries.length,
      sizeBytes: latest.entries.reduce((sum, entry) => sum + entry.sizeBytes, 0) });
    const next = await createNativeInputPreparer(options)(nativeRepositoryAssignment());
    expect(next.cwd).toBe(first.cwd);
    expect(next.readOnlyRoots).toEqual(first.readOnlyRoots);
    const contextRoot = next.readOnlyRoots!.find(path => path.endsWith("/source"))!;
    expect(await readFile(join(contextRoot, "memory/conversation.md"), "utf8")).toBe("Prior messages plus the latest comment.\n");
    expect(await testGitCommand(f.git, next.cwd, ["rev-parse", "HEAD"])).toBe(head);
    expect(await testGitCommand(f.git, next.cwd, ["status", "--porcelain"])).toBe(status);
    expect(await testGitCommand(f.git, next.cwd, ["show", ":app.txt"])).toBe(index);
    expect(await readFile(join(next.cwd, "app.txt"), "utf8")).toBe("unstaged change\n");
    expect(await readFile(join(next.cwd, "new.txt"), "utf8")).toBe("untracked work\n");
    await expect(first.beforePrompt()).rejects.toThrow();
    await next.beforePrompt();
  });
  it("refuses a context receipt replaced after preparation before another prompt", async () => {
    const f = await repositoryFixture(continuityFiles);
    const prepared = await createNativeInputPreparer({ ...f.options, git: f.git,
      repositoryCacheRoot: join(f.root, "cache") })(nativeRepositoryAssignment());
    const contextRoot = prepared.readOnlyRoots!.find(path => path.endsWith("/source"))!;
    await writeFile(join(dirname(contextRoot), "receipt.json"), "{}");
    f.fetchFn.mockClear();
    await expect(prepared.beforePrompt()).rejects.toThrow();
    expect(f.fetchFn).not.toHaveBeenCalled();
  });
  it("anchors the prepared context root to this session's own resolved folder", async () => {
    const f = await repositoryFixture(continuityFiles);
    const prepared = await createNativeInputPreparer({ ...f.options, git: f.git,
      repositoryCacheRoot: join(f.root, "cache") })(nativeRepositoryAssignment());
    const contextRoot = prepared.readOnlyRoots!.find(path => path.endsWith("/source"))!;
    const parent = dirname(dirname(contextRoot));
    expect(parent.endsWith("/session-context")).toBe(true);
    expect(await resolveSessionContextFolder(parent, f.selection)).toMatchObject({ cwd: contextRoot });
    expect(prepared.sessionContextRoot).toBe(contextRoot);
    expect(prepared.skillInstructions).toContain(JSON.stringify({ sessionContextDirectory: contextRoot }));
    await prepared.beforePrompt();
  });
  it("refuses a context folder replaced by a link before another prompt", async () => {
    const f = await repositoryFixture(continuityFiles);
    const prepared = await createNativeInputPreparer({ ...f.options, git: f.git,
      repositoryCacheRoot: join(f.root, "cache") })(nativeRepositoryAssignment());
    const contextRoot = prepared.readOnlyRoots!.find(path => path.endsWith("/source"))!;
    const folder = dirname(contextRoot);
    const sibling = join(dirname(folder), `session-${"e".repeat(64)}`);
    await mkdir(join(sibling, "source"), { recursive: true, mode: 0o700 });
    await rename(folder, `${folder}.kept`);
    await symlink(sibling, folder, "dir");
    await expect(prepared.beforePrompt()).rejects.toThrow();
  });
  it("says which recheck step a prompt still waits on, and how long each took (D172)", async () => {
    const f = await repositoryFixture({});
    const logger = { warn: vi.fn(), info: vi.fn() };
    const prepared = await createNativeInputPreparer({ ...f.options, git: f.git, logger, recheckWatchMs: 10,
      repositoryCacheRoot: join(f.root, "cache") })(nativeRepositoryAssignment());
    const serve = f.fetchFn.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    f.fetchFn.mockImplementation(async (...args: Parameters<typeof serve>) => {
      if (String(args[0]).endsWith("/inputs/prepare")) await held;
      return serve(...args);
    });
    const recheck = prepared.beforePrompt();
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: "native.inputs.recheck_waiting", step: "core_recheck" }), expect.any(String)));
    release();
    await recheck;
    const finished = logger.info.mock.calls.map(([fields]) => fields as { event?: string; stepsMs?: Record<string, number> })
      .find(fields => fields.event === "native.inputs.recheck_finished");
    expect(Object.keys(finished!.stepsMs!)).toEqual(["source_verify", "session_inputs", "core_recheck", "source_reverify", "workspace_preservation"]);
  });
  it("retains empty source-tree compatibility for repository sessions", async () => {
    const f = await repositoryFixture({});
    const prepared = await createNativeInputPreparer({ ...f.options, git: f.git,
      repositoryCacheRoot: join(f.root, "cache") })(nativeRepositoryAssignment());
    expect(prepared.readOnlyRoots).toHaveLength(1);
    expect(prepared.skillInstructions).not.toContain("sessionContextDirectory");
    expect(prepared.sessionContextRoot).toBeUndefined();
    await prepared.beforePrompt();
  });
  it("loads fresh context alongside a restored checkpoint without putting it into the recovered work", async () => {
    const f = await repositoryFixture(continuityFiles), cache = join(f.root, "cache");
    const first = await createNativeInputPreparer({ ...f.options, git: f.git, repositoryCacheRoot: cache })(nativeRepositoryAssignment());
    await writeFile(join(first.cwd, "app.txt"), "unfinished work\n");
    const checkpoint = await captureWorkspaceCheckpoint({ cwd: first.cwd, baselineCommit: f.revision,
      ownerRoot: f.root, repositoryCacheRoot: cache, tool: f.git });
    const reference = { checkpointId: "00000000-0000-4000-8000-000000000001", checkpointDigest: checkpoint.checkpointDigest,
      baselineCommit: f.revision, repositoryId: "https://gitea.example/acme/online-store" };
    Object.assign(f.selection, { workspaceRecovery: reference });
    f.reclaim("restored-claim");
    const served = f.fetchFn.getMockImplementation()!;
    f.fetchFn.mockImplementation(async (url, init) => {
      if (String(url).endsWith("/workspaces/read")) return Response.json(checkpoint);
      if (String(url).endsWith("/workspaces/acknowledge")) return Response.json({ checkpointId: reference.checkpointId,
        checkpointDigest: reference.checkpointDigest, state: "restored" });
      if (String(url).endsWith("/workspaces/begin")) return Response.json({ checkpointId: JSON.parse(String(init?.body)).checkpointId, state: "writing" });
      return served(url, init);
    });
    const replacementRoot = join(f.root, "replacement-runtime");
    const options = { ...f.options, root: replacementRoot, git: f.git,
      repositoryCacheRoot: join(replacementRoot, "cache"), workspaceRecovery: () => true };
    const restored = await createNativeInputPreparer(options)(nativeRepositoryAssignment());
    expect(restored.cwd).not.toBe(first.cwd);
    expect(restored.cwd).toContain(".recovered-workspaces");
    const contextRoot = restored.readOnlyRoots!.find(path => path.endsWith("/source"))!;
    expect(contextRoot).not.toBe(restored.cwd);
    expect(await readFile(join(contextRoot, "memory/conversation.md"), "utf8")).toBe(continuityFiles["memory/conversation.md"]);
    await expect(readFile(join(restored.cwd, ".assistant/session-context.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(restored.cwd, "app.txt"), "utf8")).toBe("unfinished work\n");
    await writeFile(join(restored.cwd, "app.txt"), "later unfinished work\n");
    const restarted = await createNativeInputPreparer(options)(nativeRepositoryAssignment());
    expect(restarted.cwd).toBe(restored.cwd);
    expect(await readFile(join(restarted.cwd, "app.txt"), "utf8")).toBe("later unfinished work\n");
    await restarted.beforePrompt();
  });
  it("refuses context containing Git configuration and context reads refused by Core", async () => {
    const f = await repositoryFixture({ ".git/config": "unsafe" });
    const options = { ...f.options, git: f.git, repositoryCacheRoot: join(f.root, "cache") };
    await expect(createNativeInputPreparer(options)(nativeRepositoryAssignment())).rejects.toThrow();
    const g = await repositoryFixture(continuityFiles), served = g.fetchFn.getMockImplementation()!;
    g.fetchFn.mockImplementation(async (url, init) => String(url).endsWith("/inputs/read") && JSON.parse(String(init?.body)).transferId === "source"
      ? new Response(null, { status: 403 }) : served(url, init));
    await expect(createNativeInputPreparer({ ...g.options, git: g.git, repositoryCacheRoot: join(g.root, "cache") })(nativeRepositoryAssignment())).rejects.toThrow();
  });
});

describe("native authorized input composition", () => {
  it("captures the genuine preparation errno before the public refusal masks the private filesystem error", async () => {
    const f = await fixture();
    const root = join(f.root, "private-filesystem-path-canary");
    await writeFile(root, "this file cannot become the private workspace root");
    // NEW optional callback contract. The existing production function is
    // exercised at baseline; a missing callback invocation is behavioral RED.
    const onRuntimeFailure = vi.fn(async (_fact: unknown, _context: unknown) => undefined);
    const options = { ...f.options, root, onRuntimeFailure };
    await expect(createNativeInputPreparer(options)(assignment))
      .rejects.toMatchObject({ code: "capability_unavailable", diagnostic: "input_preparation_withheld", retryable: false });
    expect(onRuntimeFailure).toHaveBeenCalledExactlyOnceWith({
      phase: "preparation", stage: "private_root", code: "local_preparation_failed",
      evidence: { kind: "runtime_exception", errno: "EEXIST" },
    }, { assignmentId: assignment.id, attempt: assignment.attempt });
    expect(JSON.stringify(onRuntimeFailure.mock.calls)).not.toContain("private-filesystem-path-canary");
  });

  it.each(["throw", "reject"] as const)("preserves the preparation refusal when its diagnostic reporter can %s", async fault => {
    const f = await fixture();
    const root = join(f.root, "blocked-root"); await writeFile(root, "occupied");
    const onRuntimeFailure = vi.fn((_fact: unknown, _context: unknown) => {
      if (fault === "throw") throw new Error("private diagnostic failure");
      return Promise.reject(new Error("private diagnostic failure"));
    });
    const options = { ...f.options, root, onRuntimeFailure };
    await expect(createNativeInputPreparer(options)(assignment))
      .rejects.toMatchObject({ code: "capability_unavailable", diagnostic: "input_preparation_withheld", retryable: false });
    expect(onRuntimeFailure).toHaveBeenCalledOnce();
    await Promise.resolve();
  });

  it("reports isolated repository config drift through input preparation without changing retained work", async () => {
    const f = await repositoryFixture(continuityFiles);
    const options = { ...f.options, git: f.git, repositoryCacheRoot: join(f.root, "cache") };
    const current = nativeRepositoryAssignment();
    const prepare = createNativeInputPreparer(options);
    const prepared = await prepare(current);
    await writeFile(join(prepared.cwd, "retained.txt"), "unpublished work");
    await testGitCommand(f.git, prepared.cwd, ["config", "core.hooksPath", ".husky/_"]);
    let caught: unknown;
    try { await prepare(current); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: "capability_unavailable", diagnostic: "workspace_policy_invalid" });
    expect(dispatchFailureOutcome(caught, "7.13")).toEqual({ class: "failed", reason: "workspace_policy_invalid" });
    expect(await readFile(join(prepared.cwd, "retained.txt"), "utf8")).toBe("unpublished work");
    expect((await testGitCommand(f.git, prepared.cwd, ["config", "core.hooksPath"])).trim()).toBe(".husky/_");
  });

  it.each([
    ["worktree_receipt_malformed", (receipt: Record<string, unknown>) => ({ ...receipt, baselineCommit: "not-a-commit" })],
    ["worktree_stale_checkout_refused", (receipt: Record<string, unknown>) => ({ ...receipt, baselineCommit: "b".repeat(40) })],
  ])("names the source-workspace check that refused (%s) in the log, and reports Core the unchanged failure", async (diagnostic, tamper) => {
    const f = await repositoryFixture(continuityFiles);
    const cacheRoot = join(f.root, "cache");
    const warn = vi.fn();
    const onRuntimeFailure = vi.fn(async (_fact: unknown, _context: unknown) => undefined);
    const options = { ...f.options, git: f.git, repositoryCacheRoot: cacheRoot, logger: { warn }, onRuntimeFailure };
    const prepare = createNativeInputPreparer(options);
    await prepare(assignment);
    const [receiptName] = (await readdir(cacheRoot)).filter(name => name.endsWith(".konteks-worktree.json"));
    const receiptPath = join(cacheRoot, receiptName!);
    await writeFile(receiptPath, JSON.stringify(tamper(JSON.parse(await readFile(receiptPath, "utf8")))));
    f.fetchFn.mockClear();

    await expect(prepare(assignment)).rejects.toMatchObject({ code: "capability_unavailable", retryable: false });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "native.inputs.prepare_failed", stage: "source_workspace",
      code: "capability_unavailable", retryable: false, diagnostic }), "native input preparation failed");
    expect(onRuntimeFailure).toHaveBeenCalledExactlyOnceWith({ phase: "preparation", stage: "source_workspace",
      code: "capability_unavailable", evidence: { kind: "runtime_exception" } }, { assignmentId: assignment.id, attempt: assignment.attempt });
    expect(f.fetchFn.mock.calls.filter(([url]) => String(url).endsWith("/fetch-repository"))).toHaveLength(0);
  });

  it("preserves the typed workspace policy verdict through the real input factory", async () => {
    const f = await fixture();
    const client = f.options.client();
    const failure = new RemoteInstanceError("capability_unavailable", "Workspace policy refused.",
      { diagnostic: "workspace_policy_invalid" });
    vi.spyOn(client, "prepare").mockRejectedValueOnce(failure);
    let caught: unknown;
    try { await createNativeInputPreparer({ ...f.options, client: () => client })(assignment); }
    catch (error) { caught = error; }
    expect(caught).toBe(failure);
    expect(dispatchFailureOutcome(caught, "7.13")).toEqual({ class: "failed", reason: "workspace_policy_invalid" });
    expect(dispatchFailureOutcome(caught, "7.12")).toEqual({ class: "failed", reason: "internal" });
  });

  it.each([
    new Error("workspace_policy_invalid"),
    new RemoteInstanceError("capability_unavailable", "workspace_policy_invalid"),
    new RemoteInstanceError("permission_denied", "refused", { diagnostic: "workspace_policy_invalid" }),
  ])("does not promote an untyped or unrelated input failure into a policy verdict: %s", async failure => {
    const f = await fixture();
    const client = f.options.client();
    vi.spyOn(client, "prepare").mockRejectedValueOnce(failure);
    let caught: unknown;
    try { await createNativeInputPreparer({ ...f.options, client: () => client })(assignment); }
    catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: "capability_unavailable", diagnostic: "input_preparation_withheld", retryable: false });
    expect(caught).not.toHaveProperty("diagnostic", "workspace_policy_invalid");
    expect(dispatchFailureOutcome(caught, "7.13")).toEqual({ class: "failed", reason: "internal" });
  });

  it("does not infer errno from preparation error prose", async () => {
    const f = await fixture(); const client = f.options.client();
    vi.spyOn(client, "prepare").mockRejectedValueOnce(new Error("EACCES at /Users/private-person/provider-token"));
    const onRuntimeFailure = vi.fn(async (_fact: unknown, _context: unknown) => undefined);
    const options = { ...f.options, client: () => client, onRuntimeFailure };
    await expect(createNativeInputPreparer(options)(assignment)).rejects.toMatchObject({ code: "capability_unavailable", diagnostic: "input_preparation_withheld" });
    expect(onRuntimeFailure).toHaveBeenCalledExactlyOnceWith({
      phase: "preparation", stage: "selection", code: "local_preparation_failed",
      evidence: { kind: "runtime_exception" },
    }, { assignmentId: assignment.id, attempt: assignment.attempt });
  });

  describe("source-workspace failure reporting", () => {
    // Same selected shape as the retained planner failure: three context files,
    // no repository/recovery selection and no assignment-isolation override.
    const contextFiles = { "CLAUDE.md": "Estimate only the current request.\n", ...continuityFiles };
    function expectNoPrivateErrorFields(fact: unknown): void {
      for (const key of ["message", "path", "stack", "cause", "diagnostic"]) expect(fact).not.toHaveProperty(key);
    }

    it("reports the owned context-receipt read errno without changing the refusal or local work", async () => {
      const f = await fixture(contextFiles);
      expect(f.selection.source.fileCount).toBe(3);
      expect(f.selection).not.toHaveProperty("repository");
      expect(f.selection).not.toHaveProperty("workspaceRecovery");
      expect(f.selection).not.toHaveProperty("contextIsolation");
      const prepared = await createNativeInputPreparer(f.options)(assignment);
      const receipt = join(dirname(prepared.cwd), "receipt.json");
      await writeFile(join(prepared.cwd, "local-work.txt"), "retained private-receipt-path-canary");
      await rm(receipt);
      const rootEntries = await readdir(f.root);
      const onRuntimeFailure = vi.fn(async (_fact: unknown, _context: unknown) => undefined);

      await expect(createNativeInputPreparer({ ...f.options, onRuntimeFailure })(assignment))
        .rejects.toMatchObject({ code: "capability_unavailable", diagnostic: "input_preparation_withheld", retryable: false });
      await expect(readFile(receipt)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(prepared.cwd, "local-work.txt"), "utf8"))
        .toBe("retained private-receipt-path-canary");
      expect(await readFile(join(prepared.cwd, "CLAUDE.md"), "utf8")).toBe(contextFiles["CLAUDE.md"]);
      expect(await readdir(f.root)).toEqual(rootEntries);
      expectNoPrivateErrorFields(onRuntimeFailure.mock.calls[0]?.[0]);
      const captured = JSON.stringify(onRuntimeFailure.mock.calls);
      expect(captured).not.toContain(f.root);
      expect(captured).not.toContain("private-receipt-path-canary");
      expect(onRuntimeFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        phase: "preparation", stage: "source_receipt_read", code: "local_preparation_failed",
        evidence: { kind: "runtime_exception", errno: "ENOENT" }, pathRole: "session_context",
      }), { assignmentId: assignment.id, attempt: assignment.attempt });
    });

    it("names an invalid context-receipt schema while leaving the receipt and agent work untouched", async () => {
      const f = await fixture(contextFiles);
      const prepared = await createNativeInputPreparer(f.options)(assignment);
      const receipt = join(dirname(prepared.cwd), "receipt.json");
      const invalidReceipt = JSON.stringify({ private_receipt_canary: "/private/person/provider-token" });
      await writeFile(receipt, invalidReceipt);
      await writeFile(join(prepared.cwd, "local-work.txt"), "retain this work");
      f.fetchFn.mockClear();
      const onRuntimeFailure = vi.fn(async (_fact: unknown, _context: unknown) => undefined);

      await expect(createNativeInputPreparer({ ...f.options, onRuntimeFailure })(assignment))
        .rejects.toMatchObject({ code: "capability_unavailable", diagnostic: "input_preparation_withheld", retryable: false });
      expect(await readFile(receipt, "utf8")).toBe(invalidReceipt);
      expect(await readFile(join(prepared.cwd, "local-work.txt"), "utf8")).toBe("retain this work");
      expect(f.fetchFn.mock.calls.filter(([url]) => String(url).endsWith("/inputs/read"))).toHaveLength(0);
      expectNoPrivateErrorFields(onRuntimeFailure.mock.calls[0]?.[0]);
      const captured = JSON.stringify(onRuntimeFailure.mock.calls);
      expect(captured).not.toContain(f.root);
      expect(captured).not.toContain("private_receipt_canary");
      expect(captured).not.toContain("/private/person/provider-token");
      expect(onRuntimeFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        phase: "preparation", stage: "source_receipt_read", code: "receipt_schema_invalid",
        evidence: { kind: "runtime_exception" }, pathRole: "session_context",
      }), { assignmentId: assignment.id, attempt: assignment.attempt });
    });

    it("reports a refused context transfer without inventing filesystem errno or publishing a workspace", async () => {
      const f = await fixture(contextFiles);
      const served = f.fetchFn.getMockImplementation()!;
      f.fetchFn.mockImplementation(async (url, init) =>
        String(url).endsWith("/inputs/read") && JSON.parse(String(init?.body)).transferId === "source"
          ? new Response("EACCES /private/transfer-provider-token-canary", {
              status: 403, headers: { "content-type": "application/json" },
            })
          : served(url, init));
      const onRuntimeFailure = vi.fn(async (_fact: unknown, _context: unknown) => undefined);

      await expect(createNativeInputPreparer({ ...f.options, onRuntimeFailure })(assignment))
        .rejects.toMatchObject({ code: "capability_unavailable", diagnostic: "input_preparation_withheld", retryable: false });
      expect(await readdir(f.root)).toEqual([]);
      expect(f.fetchFn.mock.calls.filter(([url]) => String(url).endsWith("/inputs/read"))).toHaveLength(1);
      expectNoPrivateErrorFields(onRuntimeFailure.mock.calls[0]?.[0]);
      const captured = JSON.stringify(onRuntimeFailure.mock.calls);
      expect(captured).not.toContain("EACCES");
      expect(captured).not.toContain("transfer-provider-token-canary");
      expect(captured).not.toContain(f.root);
      expect(onRuntimeFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        phase: "preparation", stage: "source_transfer_read", code: "response_status_invalid",
        evidence: { kind: "runtime_exception" }, pathRole: "session_context",
      }), { assignmentId: assignment.id, attempt: assignment.attempt });
    });

    it("omits a session-context role for a refused legacy repository file-tree transfer", async () => {
      const f = await fixture();
      const git = await testGitTool();
      f.selection.source.revision = "a".repeat(40);
      expect(f.selection).not.toHaveProperty("repository");
      const target: RemoteWorkAssignment = {
        ...assignment, kind: "delivery", agentRoute: { agentId: "codex", requiredRole: "generator" },
        source: { kind: "repository_snapshot", portability: "portable_before_claim", repositoryRef: "repository", revision: f.selection.source.revision },
      };
      const served = f.fetchFn.getMockImplementation()!;
      f.fetchFn.mockImplementation(async (url, init) =>
        String(url).endsWith("/inputs/read") && JSON.parse(String(init?.body)).transferId === "source"
          ? new Response("private-legacy-repository-transfer-canary", {
              status: 403, headers: { "content-type": "application/json" },
            })
          : served(url, init));
      const onRuntimeFailure = vi.fn(async (_fact: unknown, _context: unknown) => undefined);

      await expect(createNativeInputPreparer({ ...f.options, git, onRuntimeFailure })(target))
        .rejects.toMatchObject({ code: "capability_unavailable", diagnostic: "input_preparation_withheld", retryable: false });
      expect(await readdir(f.root)).toEqual([]);
      expect(onRuntimeFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        phase: "preparation", stage: "source_transfer_read", code: "response_status_invalid",
        evidence: { kind: "runtime_exception" },
      }), { assignmentId: target.id, attempt: target.attempt });
      expect(onRuntimeFailure.mock.calls[0]![0]).not.toHaveProperty("pathRole");
      expectNoPrivateErrorFields(onRuntimeFailure.mock.calls[0]![0]);
      expect(JSON.stringify(onRuntimeFailure.mock.calls)).not.toContain("private-legacy-repository-transfer-canary");
    });

    it("names an owned overlay directory conflict without overwriting it or advancing the receipt", async () => {
      const f = await fixture(contextFiles);
      const prepared = await createNativeInputPreparer(f.options)(assignment);
      const receipt = join(dirname(prepared.cwd), "receipt.json");
      const priorReceipt = await readFile(receipt, "utf8");
      const blockedFile = join(prepared.cwd, "CLAUDE.md");
      await rm(blockedFile);
      await mkdir(blockedFile, { mode: 0o700 });
      await writeFile(join(blockedFile, "agent-work.txt"), "private-overlay-canary");
      f.reclaim("later-context-claim");
      const onRuntimeFailure = vi.fn(async (_fact: unknown, _context: unknown) => undefined);

      await expect(createNativeInputPreparer({ ...f.options, onRuntimeFailure })(assignment))
        .rejects.toMatchObject({ code: "capability_unavailable", diagnostic: "input_preparation_withheld", retryable: false });
      expect(await readFile(receipt, "utf8")).toBe(priorReceipt);
      expect(await readFile(join(blockedFile, "agent-work.txt"), "utf8")).toBe("private-overlay-canary");
      expect(await readFile(join(prepared.cwd, "memory/conversation.md"), "utf8"))
        .toBe(contextFiles["memory/conversation.md"]);
      expect((await readdir(prepared.cwd)).filter(name => name.startsWith(".konteks-"))).toEqual([]);
      expectNoPrivateErrorFields(onRuntimeFailure.mock.calls[0]?.[0]);
      const captured = JSON.stringify(onRuntimeFailure.mock.calls);
      expect(captured).not.toContain(f.root);
      expect(captured).not.toContain("private-overlay-canary");
      expect(onRuntimeFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        phase: "preparation", stage: "source_overlay", code: "overlay_directory_conflict",
        evidence: { kind: "runtime_exception" }, pathRole: "session_context",
      }), { assignmentId: assignment.id, attempt: assignment.attempt });
    });
  });

  it("keeps a transient 503 at selection retryable, and prepares once Core recovers (D132)", async () => {
    const f = await fixture();
    const warn = vi.fn();
    const options = { ...f.options, logger: { warn } };
    const unavailable = async () => new Response(null, { status: 503 });
    for (let attempt = 0; attempt < 4; attempt += 1) f.fetchFn.mockImplementationOnce(unavailable);
    await expect(createNativeInputPreparer(options)(assignment)).rejects.toMatchObject({
      code: "temporarily_unavailable", retryable: true, diagnostic: "response_transient_503" });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "native.inputs.prepare_failed", stage: "selection",
      code: "temporarily_unavailable", retryable: true, diagnostic: "response_transient_503" }), "native input preparation failed");
    expect(await readdir(f.root)).toEqual([]);
    // Upstream is back: the next preparation of the same claim succeeds.
    const prepared = await createNativeInputPreparer(options)(assignment);
    expect(await readFile(join(prepared.cwd, "src", "app.txt"), "utf8")).toBe("original");
  });
  it("ends a permanent refusal at selection as terminal", async () => {
    const f = await fixture();
    f.fetchFn.mockImplementation(async () => new Response(null, { status: 404 }));
    await expect(createNativeInputPreparer(f.options)(assignment)).rejects.toMatchObject({ code: "capability_unavailable", diagnostic: "input_preparation_withheld", retryable: false });
    expect(f.fetchFn).toHaveBeenCalledTimes(1);
  });
  it("initializes Git for a repository source and preserves its baseline and edits on restart", async () => {
    const f = await fixture(),
      git = await testGitTool();
    f.selection.source.revision = "a".repeat(40);
    const target: RemoteWorkAssignment = {
      ...assignment,
      kind: "delivery",
      agentRoute: { agentId: "codex", requiredRole: "generator" },
      source: {
        kind: "repository_snapshot",
        portability: "portable_before_claim",
        repositoryRef: "repository",
        revision: f.selection.source.revision,
      },
    };
    const prepare = createNativeInputPreparer({ ...f.options, git });
    const first = await prepare(target);
    expect(await readFile(join(first.cwd, ".git"), "utf8")).toBe("gitdir: ../git\n");
    const receiptPath = join(dirname(first.cwd), "receipt.json");
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    expect(receipt.git.baseCommit).toMatch(/^[a-f0-9]{40}$/);
    expect(receipt.source.revision).toBe(f.selection.source.revision);
    expect(await testGitCommand(git, first.cwd, ["status", "--porcelain"])).toBe("");
    expect((await testGitCommand(git, first.cwd, ["rev-parse", "HEAD"])).trim()).toBe(
      receipt.git.baseCommit,
    );
    await writeFile(join(first.cwd, "src/app.txt"), "local edits");
    const resumed = await createNativeInputPreparer({ ...f.options, git })(target);
    expect(resumed.cwd).toBe(first.cwd);
    expect(JSON.parse(await readFile(receiptPath, "utf8")).git).toEqual(receipt.git);
    expect(await readFile(join(resumed.cwd, "src/app.txt"), "utf8")).toBe("local edits");
    await resumed.beforePrompt();
  });
  it("fails a repository source with the plain Xcode license finding when git cannot run until it is accepted (D123)", async () => {
    const f = await fixture();
    f.selection.source.revision = "a".repeat(40);
    const target: RemoteWorkAssignment = {
      ...assignment,
      kind: "delivery",
      agentRoute: { agentId: "codex", requiredRole: "generator" },
      source: { kind: "repository_snapshot", portability: "portable_before_claim", repositoryRef: "repository", revision: f.selection.source.revision },
    };
    // Its own executable, so the choice made here reaches no other test.
    const git = { executable: join(tmpdir(), "d123-license-git"), digest: "sha256:" + "0".repeat(64) };
    const license = vi.fn(async () => ({ code: 69, signal: null, stdout: "", stderr: "You have not agreed to the Xcode license agreements. Please run 'sudo xcodebuild -license'" }));
    await connectorGit(git.executable, { platform: "darwin", env: { PATH: "" }, run: license as never, isFile: () => false });
    await expect(createNativeInputPreparer({ ...f.options, git })(target)).rejects.toMatchObject({
      code: "prerequisite_missing", diagnostic: "git_xcode_license_pending", message: "Git on this Mac needs the Xcode license accepted. Run: sudo xcodebuild -license accept",
    });
  });
  it("refuses a repository source without installer-selected Git", async () => {
    const f = await fixture();
    f.selection.source.revision = "a".repeat(40);
    const target: RemoteWorkAssignment = {
      ...assignment,
      kind: "delivery",
      agentRoute: { agentId: "codex", requiredRole: "generator" },
      source: {
        kind: "repository_snapshot",
        portability: "portable_before_claim",
        repositoryRef: "repository",
        revision: f.selection.source.revision,
      },
    };
    await expect(createNativeInputPreparer(f.options)(target)).rejects.toThrow();
  });
  it("materializes source and full skills outside it using the verified HTTP client", async () => {
    const f = await fixture();
    const prepared = await createNativeInputPreparer(f.options)(assignment);
    expect(await readFile(join(prepared.cwd, "src/app.txt"), "utf8")).toBe("original");
    const skill = JSON.parse(
      prepared.skillInstructions.split("\n").find((line) => line.startsWith("{"))!,
    );
    expect(skill.skillFile.startsWith(`${prepared.cwd}/`)).toBe(false);
    expect(await readFile(join(dirname(skill.skillFile), "references/guide.md"), "utf8")).toBe(
      "Full reference",
    );
    expect(prepared.binding).toEqual(binding);
    expect(await readdir(prepared.cwd)).toEqual(["src"]);
    await prepared.beforePrompt();
  });
  it("preserves local edits on reprepare/restart and never refetches an existing source", async () => {
    const f = await fixture();
    const first = await createNativeInputPreparer(f.options)(assignment);
    await writeFile(join(first.cwd, "src/app.txt"), "local work");
    f.fetchFn.mockClear();
    const resumed = await createNativeInputPreparer(f.options)(assignment);
    expect(resumed.cwd).toBe(first.cwd);
    expect(await readFile(join(resumed.cwd, "src/app.txt"), "utf8")).toBe("local work");
    expect(f.fetchFn.mock.calls.every(([url]) => String(url).endsWith("/prepare"))).toBe(true);
    await resumed.beforePrompt();
  });
  it("rechecks remote and local claim authority before prompts, including cached inputs", async () => {
    const f = await fixture(),
      prepared = await createNativeInputPreparer(f.options)(assignment);
    f.revoke();
    await expect(prepared.beforePrompt()).rejects.toMatchObject({ code: "capability_unavailable", diagnostic: "prompt_recheck_failed" });
    const g = await fixture(),
      other = await createNativeInputPreparer(g.options)(assignment);
    g.unclaim();
    await expect(other.beforePrompt()).rejects.toThrow();
  });
  it("requires a local claim before fetching or staging", async () => {
    const f = await fixture();
    f.unclaim();
    await expect(createNativeInputPreparer(f.options)(assignment)).rejects.toThrow();
    expect(f.fetchFn).not.toHaveBeenCalled();
    expect(await readdir(f.root)).toEqual([]);
  });
  it.each([".git/config", "nested/.GIT/hooks/run", "GIT~1/config"])(
    "never imports repository metadata %s",
    async (path) => {
      const f = await fixture({ [path]: "unsafe" });
      const warn = vi.fn();
      await expect(createNativeInputPreparer({ ...f.options, logger: { warn } })(assignment)).rejects.toMatchObject({
        code: "capability_unavailable", diagnostic: "input_preparation_withheld",
      });
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "native.inputs.prepare_failed", stage: "source_workspace",
        diagnostic: "source_materialize_git_metadata" }), "native input preparation failed");
    },
  );
  it("rejects a replaced or linked workspace without touching its target", async () => {
    const f = await fixture(),
      prepared = await createNativeInputPreparer(f.options)(assignment);
    await rename(prepared.cwd, `${prepared.cwd}-saved`);
    await symlink(`${prepared.cwd}-saved`, prepared.cwd, "dir");
    await expect(prepared.beforePrompt()).rejects.toThrow();
    await expect(createNativeInputPreparer(f.options)(assignment)).rejects.toThrow();
    expect(await readFile(join(`${prepared.cwd}-saved`, "src/app.txt"), "utf8")).toBe("original");
  });
  it("rejects changed signed selection rather than overwriting a dirty checkout", async () => {
    const f = await fixture(),
      prepared = await createNativeInputPreparer(f.options)(assignment);
    await writeFile(join(prepared.cwd, "src/app.txt"), "local work");
    f.selection.source.revision = "substituted";
    await expect(createNativeInputPreparer(f.options)(assignment)).rejects.toThrow();
    expect(await readFile(join(prepared.cwd, "src/app.txt"), "utf8")).toBe("local work");
  });
  it("rejects skill corruption before another prompt", async () => {
    const f = await fixture(),
      prepared = await createNativeInputPreparer(f.options)(assignment);
    const skill = JSON.parse(
      prepared.skillInstructions.split("\n").find((line) => line.startsWith("{"))!,
    );
    await writeFile(skill.skillFile, "changed");
    await expect(prepared.beforePrompt()).rejects.toThrow();
  });
  it("supports an explicitly authorized empty conversation source", async () => {
    const f = await fixture({});
    const prepared = await createNativeInputPreparer(f.options)(assignment);
    expect(await readdir(prepared.cwd)).toEqual([]);
    await prepared.beforePrompt();
  });
  it("gives a direct session its own empty private folder, stages no skill and puts nothing before the prompt", async () => {
    const f = await fixture({});
    const direct: RemoteWorkAssignment = { ...assignment, kind: "direct",
      source: { kind: "direct_session", portability: "instance_bound", ownerInstanceId: "instance", sessionId: "session", turnRef: "turn" } };
    const prepared = await createNativeInputPreparer(f.options)(direct);
    expect(prepared.skillInstructions).toBe("");
    expect(prepared.hasDirectAttachments).toBeUndefined();
    expect(await readdir(prepared.cwd)).toEqual([]);
    // The session's folder, stable across its prompts: the same one a later prompt gets.
    expect(prepared.cwd.startsWith(join(await realRoot(f.root), "session-"))).toBe(true);
    // No organization skill was fetched or staged.
    expect(f.fetchFn.mock.calls.some(([, init]) => String(init?.body ?? "").includes('"skill"'))).toBe(false);
    await prepared.beforePrompt();
    const again = await createNativeInputPreparer(f.options)({ ...direct, id: "assignment" });
    expect(again.cwd).toBe(prepared.cwd);
  });
  it("keeps what the agent wrote in a direct session's folder when the next turn brings newer inputs", async () => {
    const f = await fixture({ "attachments/1/sample.txt": "from Core" });
    const direct: RemoteWorkAssignment = { ...assignment, kind: "direct",
      source: { kind: "direct_session", portability: "instance_bound", ownerInstanceId: "instance", sessionId: "session", turnRef: "turn" } };
    const first = await createNativeInputPreparer(f.options)(direct);
    expect(first.hasDirectAttachments).toBe(true);
    await writeFile(join(first.cwd, "notes.md"), "hello from Konteks");
    // The next prompt is a new claim, so a new signed selection.
    f.selection.claimId = "claim-2";
    f.options.claimId = () => "claim-2";
    const second = await createNativeInputPreparer(f.options)(direct);
    expect(second.cwd).toBe(first.cwd);
    expect(await readFile(join(second.cwd, "notes.md"), "utf8")).toBe("hello from Konteks");
    expect(await readFile(join(second.cwd, "attachments", "1", "sample.txt"), "utf8")).toBe("from Core");
    await second.beforePrompt();
  });

  it("renews the authorization window without replacing files or the selection", async () => {
    const f = await fixture(),
      prepared = await createNativeInputPreparer(f.options)(assignment);
    f.clock.advance(300_001);
    await prepared.beforePrompt();
    const last = f.fetchFn.mock.calls.at(-1)!;
    expect(JSON.parse(String(last[1]?.body)).selectionDigest).toBe(
      computeRemoteAssignmentInputSelectionDigest(f.selection),
    );
  });

  it("isolates a server-selected answering context from the conversation's existing local memory", async () => {
    const f = await fixture({ "CLAUDE.md": "Answer only this exchange" });
    const ordinary = await createNativeInputPreparer(f.options)(assignment);
    await writeFile(join(ordinary.cwd, "prior-local-memory.md"), "previous conversation");
    Object.assign(f.selection, { contextIsolation: "assignment" });
    const answering = await createNativeInputPreparer(f.options)(assignment);
    expect(answering.cwd).not.toBe(ordinary.cwd);
    expect(answering.cwd.startsWith(join(await realRoot(f.root), "assignment-"))).toBe(true);
    await expect(readFile(join(answering.cwd, "prior-local-memory.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(ordinary.cwd, "prior-local-memory.md"), "utf8")).toBe("previous conversation");
    expect((await createNativeInputPreparer(f.options)(assignment)).cwd).toBe(answering.cwd);
  });
  it("refuses a tampered receipt and does not rewrite it", async () => {
    const f = await fixture(),
      prepared = await createNativeInputPreparer(f.options)(assignment);
    const receipt = join(dirname(prepared.cwd), "receipt.json");
    await writeFile(receipt, "{}");
    await expect(prepared.beforePrompt()).rejects.toThrow();
    await expect(createNativeInputPreparer(f.options)(assignment)).rejects.toThrow();
    expect(await readFile(receipt, "utf8")).toBe("{}");
  });
  it("wires repository tools alongside the rest of bootstrap, once per worktree, and logs every stage", async () => {
    const f = await repositoryFixture({ "src/app.txt": "original" });
    const { git, revision, bundle } = f;
    const target: RemoteWorkAssignment = {
      ...assignment,
      kind: "delivery",
      agentRoute: { agentId: "codex", requiredRole: "generator" },
      source: { kind: "repository_snapshot", portability: "portable_before_claim", repositoryRef: "repository", revision },
    };
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const outcomes: Array<"skipped" | "wired"> = ["wired", "skipped"];
    const wire = vi.fn(async (_cwd: string, _agentId: string) => {
      await held;
      const outcome = outcomes.shift();
      if (!outcome) throw new Error("graft broke");
      return outcome;
    });
    const info = vi.fn(), warn = vi.fn();
    const prepare = createNativeInputPreparer({ ...f.options, git, repositoryCacheRoot: join(f.root, "cache"),
      prepareRepositoryWorktree: wire, logger: { info, warn } as never });
    const stages = () => info.mock.calls.map(call => call[0] as { stage: string; cacheHit?: boolean; bytes?: number; outcome?: string });

    // Preparation finishes while the (slow) wiring is still running.
    const first = await prepare(target);
    expect(wire).toHaveBeenCalledOnce();
    expect(wire).toHaveBeenCalledWith(first.cwd, "codex");
    expect(first.toolWiring).toBeInstanceOf(Promise);
    expect(stages().map(stage => stage.stage)).toEqual(["selection", "repository_fetch", "worktree", "skills", "verify"]);
    expect(stages()[1]).toMatchObject({ cacheHit: false, bytes: bundle.length });
    expect(info.mock.calls.every(call => (call[0] as { event: string }).event === "native.bootstrap.stage")).toBe(true);

    // A retried bootstrap on the same worktree joins the running wiring.
    info.mockClear();
    const retried = await prepare(target);
    expect(retried.cwd).toBe(first.cwd);
    expect(wire).toHaveBeenCalledOnce();
    expect(stages()[1]).toMatchObject({ stage: "repository_fetch", cacheHit: true, bytes: 0 });

    release();
    await first.toolWiring;
    await retried.toolWiring;
    expect(stages().find(stage => stage.stage === "graft_wiring")).toMatchObject({ outcome: "wired" });

    // The next turn asks again; the wiring itself decides it has nothing to do.
    info.mockClear();
    await (await prepare(target)).toolWiring;
    expect(wire).toHaveBeenCalledTimes(2);
    expect(stages().find(stage => stage.stage === "graft_wiring")).toMatchObject({ outcome: "skipped" });

    // A broken wiring never fails the delivery.
    const broken = await prepare(target);
    await expect(broken.toolWiring).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "repository_worktree.tool_wiring_failed" }), expect.any(String));
    await broken.beforePrompt();
  });
  it("fences preparation and before-prompt writes after native ownership shutdown", async () => {
    const f = await fixture();
    const gate = new StateMutationGate(() => undefined);
    const prepare = createNativeInputPreparer({ ...f.options, mutate: gate.run });
    const prepared = await prepare(assignment);
    await gate.close();
    f.fetchFn.mockClear();
    await expect(prepared.beforePrompt()).rejects.toThrow();
    await expect(prepare(assignment)).rejects.toThrow();
    expect(f.fetchFn).not.toHaveBeenCalled();
  });
});
