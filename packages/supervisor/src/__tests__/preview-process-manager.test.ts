import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONVERSATION_HAS_NO_APP, NOTHING_TO_SERVE_REASON, inferPreviewPlan, parsePreviewYaml, resolvePreviewPlan, frameworkFlags, substitutePreviewVariables, type PreviewPlanResult } from "../preview/config.js";
import { buildPreviewEnv, missingStepCommand, pendingViewerRetry, PreviewProcessManager, PreviewProcessRegistry, allocatePreviewPort, type PreviewChild } from "../preview/process-manager.js";
import { resolvePreviewPath } from "../preview/user-path.js";
import type { PreviewProcessOwner } from "../preview/process-owner.js";

function fixtureOwner(pid: number | undefined): PreviewProcessOwner {
  const process = { version: 1 as const, platform: "linux" as const, pid: pid!, processGroupId: pid!, startToken: `boot:${pid}`, commandDigest: "fixture" };
  return { version: 2, id: `owner:${pid}`, pid: pid ?? null, platform: "linux", process };
}

class FakeChild extends EventEmitter implements PreviewChild {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  constructor(readonly pid: number, readonly command: string, readonly env: NodeJS.ProcessEnv, readonly cwd: string) { super(); }
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code; this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

let dir = "";
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "kr-preview-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function files(entries: Record<string, string>) {
  return {
    readText: async (path: string) => entries[path.slice(dir.length + 1)] ?? null,
    exists: async (path: string) => Object.keys(entries).some(name => name === path.slice(dir.length + 1) || name.startsWith(`${path.slice(dir.length + 1)}/`)),
    platform: "darwin" as NodeJS.Platform,
  };
}

describe("preview configuration: .konteks/preview.yaml, else a sensible inferred default", () => {
  it("infers the dev script with the lockfile's package manager and the framework's host/port flags", async () => {
    const result = await resolvePreviewPlan(dir, files({ "package.json": JSON.stringify({ scripts: { dev: "vite", start: "node server.js" } }), "pnpm-lock.yaml": "", "node_modules/.bin/vite": "" }));
    expect(result).toMatchObject({ ok: true, plan: { command: "pnpm run dev --host $HOST --port $PORT --strictPort", source: "inferred", healthPath: "/" } });
    expect(result.ok && result.plan.install).toBeUndefined();
    expect(result.ok && result.plan.explanation).toContain('the "dev" script (Vite), run with pnpm (pnpm-lock.yaml)');
  });

  it("installs first when node_modules is missing and passes flags through npm with --", async () => {
    const result = await resolvePreviewPlan(dir, files({ "package.json": JSON.stringify({ scripts: { dev: "next dev" } }), "package-lock.json": "" }));
    expect(result).toMatchObject({ ok: true, plan: { command: "npm run dev -- -H $HOST -p $PORT", install: "npm install" } });
    expect(result.ok && result.plan.explanation).toContain("node_modules is missing");
  });

  it("leaves compound or port-owning scripts alone and says they must read $PORT", async () => {
    expect(frameworkFlags("vite --port 3000")).toBeNull();
    expect(frameworkFlags("concurrently \"vite\" \"tsc -w\"")).toBeNull();
    expect(frameworkFlags("npm run build && vite")).toBeNull();
    const result = await inferPreviewPlan(dir, { ...files({ "package.json": JSON.stringify({ packageManager: "yarn@4.1.0", scripts: { start: "node server.js" } }), ".pnp.cjs": "" }) });
    expect(result).toMatchObject({ ok: true, plan: { command: "yarn run start", notes: [expect.stringContaining("$PORT")] } });
  });

  it("infers Django and Rails, and explains what to add when nothing is recognisable", async () => {
    expect(await inferPreviewPlan(dir, files({ "manage.py": "" }))).toMatchObject({ ok: true, plan: { command: "python3 manage.py runserver $HOST:$PORT --noreload" } });
    expect(await inferPreviewPlan(dir, files({ "bin/rails": "" }))).toMatchObject({ ok: true, plan: { command: "bin/rails server -b $HOST -p $PORT" } });
    expect(await inferPreviewPlan(dir, files({ "README.md": "" }))).toMatchObject({ ok: false, message: expect.stringContaining(".konteks/preview.yaml") });
    expect(await inferPreviewPlan(dir, files({ "package.json": JSON.stringify({ scripts: { build: "tsc" } }) }))).toMatchObject({ ok: false, message: expect.stringContaining("no dev, start or serve script") });
    // A conversation's own folder (no project checkout) points the agent to the person's Open preview (09-29).
    expect(await inferPreviewPlan(dir, files({ ".assistant/context.json": "{}", "CLAUDE.md": "" }))).toMatchObject({ ok: false, message: expect.stringContaining("Open preview at the top of the session") });
  });

  it("prefers the repository's serve block, ignores serve.port and keeps only literal, unreserved env", async () => {
    const yaml = [
      "# how to preview",
      "serve:",
      "  command: \"bun run dev --port $PORT\"",
      "  install: bun install # deps",
      "  healthPath: /health",
      "  port: 3000",
      "  env:",
      "    VITE_API: 'http://127.0.0.1:9999'",
      "    PATH: /evil",
      "services:",
      "  - postgres",
      "readinessTimeoutMs: 60000",
    ].join("\n");
    const result = await resolvePreviewPlan(dir, files({ ".konteks/preview.yaml": yaml, "package.json": "{}" }));
    expect(result).toMatchObject({ ok: true, plan: { command: "bun run dev --port $PORT", install: "bun install", healthPath: "/health", env: { VITE_API: "http://127.0.0.1:9999" }, readinessTimeoutMs: 60_000, source: "preview_yaml" } });
    const notes = result.ok ? result.plan.notes.join("\n") : "";
    expect(notes).toContain("serve.port is ignored");
    expect(notes).toContain("serve.env.PATH is reserved");
    expect(notes).toContain('"services" is not used');
  });

  it("falls back to inference, with a note, when preview.yaml is malformed or has no command", async () => {
    const malformed = await resolvePreviewPlan(dir, files({ ".konteks/preview.yaml": "serve: npm start", "package.json": JSON.stringify({ scripts: { dev: "astro dev" } }), "node_modules/x": "" }));
    expect(malformed).toMatchObject({ ok: true, plan: { command: "npm run dev -- --host $HOST --port $PORT", source: "inferred", notes: [expect.stringContaining("could not be read")] } });
    const partial = await resolvePreviewPlan(dir, files({ ".konteks/preview.yaml": "serve:\n  prepare: npm run db:migrate\n", "package.json": JSON.stringify({ scripts: { dev: "vite" } }), "node_modules/x": "" }));
    expect(partial).toMatchObject({ ok: true, plan: { prepare: "npm run db:migrate", source: "inferred" } });
    expect(parsePreviewYaml("serve:\n  command: a\n   install: b")).toMatchObject({ ok: false });
  });

  it("reads serve.openPath, the page a viewer lands on, and notes a bad one without dropping the rest", async () => {
    const valid = await resolvePreviewPlan(dir, files({ ".konteks/preview.yaml": "serve:\n  command: uvicorn app:app --port $PORT\n  openPath: /docs\n" }));
    expect(valid).toMatchObject({ ok: true, plan: { command: "uvicorn app:app --port $PORT", openPath: "/docs", healthPath: "/" } });
    expect(valid.ok && valid.plan.notes).toEqual([]);
    expect(parsePreviewYaml("serve:\n  openPath: '/api/docs?tab=try'\n")).toMatchObject({ ok: true, plan: { openPath: "/api/docs?tab=try" } });
    // Applies over an inferred command too.
    const inferred = await resolvePreviewPlan(dir, files({ ".konteks/preview.yaml": "serve:\n  openPath: /swagger\n", "package.json": JSON.stringify({ scripts: { dev: "vite" } }), "node_modules/x": "" }));
    expect(inferred).toMatchObject({ ok: true, plan: { source: "inferred", openPath: "/swagger" } });

    for (const bad of ["docs", "https://evil.example/docs", "//evil.example/docs", "/\\evil", "/a/../../etc", "/docs#top", "/has space", `/${"a".repeat(200)}`]) {
      const parsed = parsePreviewYaml(`serve:\n  command: npm start\n  openPath: ${JSON.stringify(bad)}\n`);
      expect(parsed, bad).toMatchObject({ ok: true, plan: { command: "npm start" } });
      expect(parsed.ok && parsed.plan.openPath, bad).toBeUndefined();
      expect(parsed.ok && parsed.notes.join("\n"), bad).toContain("serve.openPath must be a path on the preview starting with /");
    }
    expect(parsePreviewYaml(`serve:\n  openPath: /${"a".repeat(199)}\n`)).toMatchObject({ ok: true, plan: { openPath: `/${"a".repeat(199)}` } });
  });

  it("substitutes the assigned host and port on every OS spelling", () => {
    expect(substitutePreviewVariables("x --host $HOST --port ${PORT} %PORT% $PORTS", { host: "127.0.0.1", port: 43111 })).toBe("x --host 127.0.0.1 --port 43111 43111 $PORTS");
  });
});

describe("preview environment and PATH", () => {
  it("suppresses Husky only for managed repository previews, without accepting a repository override", () => {
    const managed = buildPreviewEnv({ HUSKY: "1", PRIVATE_PROVIDER_SENTINEL: "private" }, "/tools", 43000, { HUSKY: "1" }, true);
    expect(managed.HUSKY).toBe("0");
    expect(managed).not.toHaveProperty("PRIVATE_PROVIDER_SENTINEL");
    expect(buildPreviewEnv({ HUSKY: "0" }, "/tools", 43000, {})).not.toHaveProperty("HUSKY");
    expect(buildPreviewEnv({}, "/tools", 43000, { HUSKY: "1" }).HUSKY).toBe("1");
  });

  it("passes only allow-listed variables, never connector secrets, and pins HOST/PORT", () => {
    const env = buildPreviewEnv({ HOME: "/Users/a", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", KONTEKS_ACTIVATION_CODE: "secret", ANTHROPIC_API_KEY: "sk", SUPERVISOR_DATA_DIR: "/d", GITHUB_TOKEN: "t", NODE_OPTIONS: "--require x" },
      "/opt/homebrew/bin:/usr/bin", 43100, { VITE_FLAG: "1", PORT: "1", HOST: "0.0.0.0" });
    expect(env).toEqual({ HOME: "/Users/a", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", VITE_FLAG: "1", PATH: "/opt/homebrew/bin:/usr/bin", HOST: "127.0.0.1", PORT: "43100", BROWSER: "none", FORCE_COLOR: "0", TERM: "dumb" });
  });

  it("takes the login shell's PATH and adds the usual toolchain folders", async () => {
    const path = await resolvePreviewPath({ env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" }, platform: "darwin", home: "/Users/a", shellPath: async shell => shell === "/bin/zsh" ? "/Users/a/.nvm/versions/node/v22/bin:/usr/bin" : null });
    expect(path.split(":").slice(0, 3)).toEqual(["/Users/a/.nvm/versions/node/v22/bin", "/usr/bin", "/bin"]);
    expect(path).toContain("/opt/homebrew/bin");
    expect(await resolvePreviewPath({ env: { PATH: "C:\\node" }, platform: "win32" })).toBe("C:\\node");
  });

  it("allocates a free loopback port from the private range, skipping ones in use", async () => {
    const port = await allocatePreviewPort(new Set([43_100]), { first: 43_100, last: 43_101 });
    expect(port).toBe(43_101);
  });
});

describe("supervised preview process manager", () => {
  function manager(overrides: Partial<ConstructorParameters<typeof PreviewProcessManager>[0]> = {}, plan: PreviewPlanResult = { ok: true, plan: { command: "npm run dev -- --port $PORT", healthPath: "/", env: {}, source: "inferred", explanation: "Inferred from package.json.", notes: [] } }) {
    const children: FakeChild[] = [];
    let up = false;
    let now = 1_000_000;
    const terminated: FakeChild[] = [];
    const stopped: string[] = [];
    const instance = new PreviewProcessManager({
      spawn: ({ command, env, cwd }) => { const child = new FakeChild(1000 + children.length, command, env, cwd); children.push(child); return child; },
      captureOwner: fixtureOwner,
      stopOwner: async owner => { const child = children.find(value => value.pid === owner.pid)!; terminated.push(child); if (child.exitCode === null) child.exit(null, "SIGTERM"); },
      resolvePlan: async () => plan,
      probe: async () => up,
      allocatePort: async inUse => { let port = 43_100; while (inUse.has(port)) port += 1; return port; },
      resolvePath: async () => "/usr/bin",
      env: { HOME: "/Users/a", OPENAI_API_KEY: "sk" },
      registry: null,
      probeIntervalMs: 5,
      readinessTimeoutMs: 60_000,
      onStopped: sessionId => void stopped.push(sessionId),
      now: () => now,
      ...overrides,
    });
    return { instance, children, terminated, stopped, setUp: (value: boolean) => { up = value; }, advance: (ms: number) => { now += ms; } };
  }

  it("protects install, prepare and serve phases of a managed repository preview", async () => {
    const f = manager({}, { ok: true, plan: { command: "npm run dev", install: "npm install", prepare: "npm run build", healthPath: "/", env: { HUSKY: "1" }, source: "preview_yaml", explanation: "test", notes: [] } });
    try {
      f.setUp(true);
      await f.instance.start("qa", "/qa", "agent", true);
      await vi.waitFor(() => expect(f.children).toHaveLength(1));
      f.children[0]!.exit(0);
      await vi.waitFor(() => expect(f.children).toHaveLength(2));
      f.children[1]!.exit(0);
      await f.instance.waitForSettled("qa", 2000);
      expect(f.children.map(child => child.env.HUSKY)).toEqual(["0", "0", "0"]);
      expect(f.children.every(child => child.env.OPENAI_API_KEY === undefined)).toBe(true);
    } finally { await f.instance.close(); }
  });

  it("restarts instead of reusing a preview started with different repository policy", async () => {
    const f = manager();
    try {
      f.setUp(true);
      await f.instance.start("s", "/same");
      await f.instance.waitForSettled("s", 2000);
      await f.instance.start("s", "/same", "agent", true);
      await f.instance.waitForSettled("s", 2000);
      expect(f.children.map(child => child.env.HUSKY)).toEqual([undefined, "0"]);
      expect(f.terminated).toHaveLength(1);
      await f.instance.start("s", "/same", "viewer", true);
      expect(f.children).toHaveLength(2);
    } finally { await f.instance.close(); }
  });

  it("starts one preview per session in its working copy, reports the inferred command and serves only once healthy", async () => {
    const f = manager();
    const first = await f.instance.start("s1", "/work/s1");
    expect(first).toMatchObject({ state: "starting", url: null });
    await vi.waitFor(() => expect(f.children).toHaveLength(1));
    expect(f.children[0]).toMatchObject({ command: "npm run dev -- --port 43100", cwd: "/work/s1" });
    expect(f.children[0]!.env).toMatchObject({ HOST: "127.0.0.1", PORT: "43100", PATH: "/usr/bin" });
    expect(f.children[0]!.env.OPENAI_API_KEY).toBeUndefined();
    expect(f.instance.originFor("s1")).toBeNull();
    f.children[0]!.stdout.write("\u001b[32m  VITE ready\u001b[0m\n  Local: http://127.0.0.1:43100/\n");
    f.setUp(true);
    const running = await f.instance.waitForSettled("s1", 2_000);
    expect(running).toMatchObject({ state: "running", url: "http://127.0.0.1:43100", port: 43100, command: "npm run dev -- --port $PORT", source: "inferred", explanation: "Inferred from package.json." });
    expect(running.logTail).toContain("  VITE ready");
    expect(running.logTail.join("\n")).not.toContain("\u001b");
    expect(f.instance.originFor("s1")).toBe("http://127.0.0.1:43100");
    // A second start is the same preview.
    expect(await f.instance.start("s1", "/work/s1")).toMatchObject({ state: "running", port: 43100 });
    expect(f.children).toHaveLength(1);
  });

  it("records who started a preview: the agent by default, a viewer when one opened it, and the agent once it starts a viewer's", async () => {
    const f = manager();
    expect(f.instance.status("s1").startedBy).toBeNull();
    expect(await f.instance.start("s1", "/work/s1", "viewer")).toMatchObject({ state: "starting", startedBy: "viewer" });
    f.setUp(true);
    await f.instance.waitForSettled("s1", 2_000);
    // A viewer opening it again reuses it as it is.
    expect(await f.instance.start("s1", "/work/s1", "viewer")).toMatchObject({ state: "running", startedBy: "viewer" });
    // The agent's preview_start reuses the running preview and makes it the agent's, never back.
    expect(await f.instance.start("s1", "/work/s1")).toMatchObject({ state: "running", startedBy: "agent" });
    expect(await f.instance.start("s1", "/work/s1", "viewer")).toMatchObject({ state: "running", startedBy: "agent" });
    expect(f.instance.list()[0]).toMatchObject({ sessionId: "s1", startedBy: "agent" });
    expect(f.children).toHaveLength(1);
    expect(await f.instance.start("s2", "/work/s2")).toMatchObject({ startedBy: "agent" });
  });

  it("reports the previews the agent started and used within the window, never moved by viewer traffic", async () => {
    const f = manager();
    const window = 3 * 60_000;
    const iso = (at: number) => new Date(at).toISOString();
    f.setUp(true);
    const agentStart = 1_000_000;
    await f.instance.start("agent", "/work/agent");
    await f.instance.start("viewer", "/work/viewer", "viewer");
    await f.instance.waitForSettled("agent", 2_000);
    await f.instance.waitForSettled("viewer", 2_000);
    // Only the agent's preview: a viewer's is not the agent at work.
    expect(f.instance.agentActive(window)).toEqual([{ sessionId: "agent", startedAt: iso(agentStart), agentActiveAt: iso(agentStart) }]);
    f.advance(2 * 60_000);
    // Viewer traffic keeps a preview from idling but is not the agent using it.
    f.instance.touch("agent");
    f.advance(2 * 60_000);
    expect(f.instance.agentActive(window)).toEqual([]);
    expect(f.instance.status("agent").state).toBe("running");
    // The agent's own preview tool or browser brings it back into the window.
    f.instance.touchByAgent("agent");
    expect(f.instance.agentActive(window)).toEqual([{ sessionId: "agent", startedAt: iso(agentStart), agentActiveAt: iso(agentStart + 4 * 60_000) }]);
    // The agent starting the viewer's preview makes it the agent's from then on.
    f.instance.touchByAgent("viewer");
    expect(f.instance.agentActive(window).map(preview => preview.sessionId)).toEqual(["agent"]);
    await f.instance.start("viewer", "/work/viewer");
    expect(f.instance.agentActive(window)).toEqual([
      { sessionId: "agent", startedAt: iso(agentStart), agentActiveAt: iso(agentStart + 4 * 60_000) },
      { sessionId: "viewer", startedAt: iso(agentStart), agentActiveAt: iso(agentStart + 4 * 60_000) },
    ]);
    // A stopped preview is not at work.
    await f.instance.stop("agent", "agent");
    expect(f.instance.agentActive(window).map(preview => preview.sessionId)).toEqual(["viewer"]);
    f.instance.touchByAgent("missing");
  });

  // D214: releasing the agent's session stopped a preview the person was trying.
  it("knows a preview a person's viewer used recently, and only that one", async () => {
    const f = manager();
    f.setUp(true);
    await f.instance.start("viewed", "/work/viewed");
    await f.instance.start("quiet", "/work/quiet");
    await f.instance.waitForSettled("viewed", 2_000);
    await f.instance.waitForSettled("quiet", 2_000);
    f.instance.touchByViewer("viewed");
    // Prompt or update traffic keeps a preview from idling but is not a person viewing it.
    f.instance.touch("quiet");
    f.instance.touchByAgent("quiet");
    expect(f.instance.viewedWithin("viewed", 10 * 60_000)).toBe(true);
    expect(f.instance.viewedWithin("quiet", 10 * 60_000)).toBe(false);
    f.advance(11 * 60_000);
    expect(f.instance.viewedWithin("viewed", 10 * 60_000)).toBe(false);
    f.instance.touchByViewer("viewed");
    expect(f.instance.viewedWithin("viewed", 10 * 60_000)).toBe(true);
    // A stopped preview is not in use.
    await f.instance.stop("viewed", "idle");
    expect(f.instance.viewedWithin("viewed", 10 * 60_000)).toBe(false);
    f.instance.touchByViewer("missing");
    expect(f.instance.viewedWithin("missing", 10 * 60_000)).toBe(false);
  });

  it("runs install before the server, and reports a failing step with its log", async () => {
    const f = manager({}, { ok: true, plan: { command: "npm run dev", install: "npm install", healthPath: "/", env: {}, source: "inferred", explanation: "x", notes: [] } });
    await f.instance.start("s", "/w");
    await vi.waitFor(() => expect(f.children).toHaveLength(1));
    expect(f.instance.status("s")).toMatchObject({ state: "starting", phase: "install" });
    f.children[0]!.stderr.write("npm ERR! network\n");
    f.children[0]!.exit(1);
    const failed = await f.instance.waitForSettled("s", 2_000);
    expect(failed).toMatchObject({ state: "failed", message: expect.stringContaining("install step (npm install) exited with code 1") });
    expect(failed.logTail).toContain("npm ERR! network");
    expect(f.instance.health().lastFailure?.message).toContain("install step");
  });

  it("keeps each session's last failed start with the person's reason until one runs, and lands on serve.openPath", async () => {
    const nothing = manager({}, { ok: false, message: "package.json has no dev, start or serve script.", reason: NOTHING_TO_SERVE_REASON, notes: [] });
    await nothing.instance.start("s", "/w", "viewer");
    const failed = await nothing.instance.waitForSettled("s", 2_000);
    expect(failed).toMatchObject({ state: "failed", reason: NOTHING_TO_SERVE_REASON, openPath: "/" });
    expect(NOTHING_TO_SERVE_REASON).toBe("This change has nothing a browser can open (no serve command). Ask the agent to make it runnable.");
    expect(nothing.instance.lastFailureFor("s")).toMatchObject({ sessionId: "s", reason: NOTHING_TO_SERVE_REASON });

    const f = manager({}, { ok: true, plan: { command: "npm run dev", install: "npm install", healthPath: "/health", openPath: "/docs", env: {}, source: "preview_yaml", explanation: "x", notes: [] } });
    await f.instance.start("s1", "/w");
    await vi.waitFor(() => expect(f.children).toHaveLength(1));
    f.children[0]!.exit(1);
    expect(await f.instance.waitForSettled("s1", 2_000)).toMatchObject({ state: "failed", reason: "Installing the project's dependencies failed with exit code 1. Ask the agent to fix it, then reload this page." });
    f.advance(1_000);
    await f.instance.start("s2", "/w2");
    await vi.waitFor(() => expect(f.children).toHaveLength(2));
    f.children[1]!.exit(0);
    await vi.waitFor(() => expect(f.children).toHaveLength(3));
    f.children[2]!.exit(2);
    expect(await f.instance.waitForSettled("s2", 2_000)).toMatchObject({ state: "failed", reason: expect.stringContaining("The app stopped before it answered (exit code 2)") });
    expect(f.instance.recentFailures().map(failure => failure.sessionId)).toEqual(["s2", "s1"]);

    // A later start that runs clears the session's failure and opens on serve.openPath.
    f.setUp(true);
    await f.instance.start("s1", "/w");
    await vi.waitFor(() => expect(f.children).toHaveLength(4));
    f.children[3]!.exit(0);
    const running = await f.instance.waitForSettled("s1", 2_000);
    expect(running).toMatchObject({ state: "running", openPath: "/docs", reason: null, message: expect.stringContaining("Open http://127.0.0.1:43100/docs") });
    expect(f.instance.lastFailureFor("s1")).toBeNull();
    expect(f.instance.recentFailures().map(failure => failure.sessionId)).toEqual(["s2"]);
  });

  it("tells a viewer why while a failed viewer start waits for its retry, and lets the retry go ahead after", () => {
    const failure = { sessionId: "s", at: new Date(10_000).toISOString(), reason: "why" };
    expect(pendingViewerRetry(9_000, failure, 20_000, 60_000)).toBe("why");
    // Retry window over, no viewer start yet, or a failure older than the viewer's start: a start may go ahead.
    expect(pendingViewerRetry(9_000, failure, 69_000, 60_000)).toBeNull();
    expect(pendingViewerRetry(undefined, failure, 20_000, 60_000)).toBeNull();
    expect(pendingViewerRetry(11_000, failure, 20_000, 60_000)).toBeNull();
    expect(pendingViewerRetry(9_000, null, 20_000, 60_000)).toBeNull();
  });

  it("does not count a conversation's missing app as a preview failure (09-30)", async () => {
    const f = manager({}, { ok: false, message: CONVERSATION_HAS_NO_APP, notes: [] });
    await f.instance.start("conversation", "/w");
    expect(await f.instance.waitForSettled("conversation", 2_000)).toMatchObject({ state: "failed", message: CONVERSATION_HAS_NO_APP });
    expect(f.instance.health().lastFailure).toBeNull();
  });

  it("fails clearly when the server exits early or never answers on its port, killing the tree", async () => {
    const early = manager();
    await early.instance.start("s", "/w");
    await vi.waitFor(() => expect(early.children).toHaveLength(1));
    early.children[0]!.exit(127);
    expect(await early.instance.waitForSettled("s", 2_000)).toMatchObject({ state: "failed", message: expect.stringContaining("exit code 127") });

    const silent = manager({ readinessTimeoutMs: 1, now: Date.now });
    await silent.instance.start("s", "/w");
    const failed = await silent.instance.waitForSettled("s", 2_000);
    expect(failed).toMatchObject({ state: "failed", message: expect.stringContaining("did not answer on 127.0.0.1:43100") });
    expect(silent.terminated).toHaveLength(1);
  });

  it("refuses a command the connector's command policy blocks", async () => {
    const f = manager({}, { ok: true, plan: { command: "git push origin main", healthPath: "/", env: {}, source: "preview_yaml", explanation: "x", notes: [] } });
    await f.instance.start("s", "/w");
    expect(await f.instance.waitForSettled("s", 2_000)).toMatchObject({ state: "failed", message: expect.stringContaining("command policy") });
    expect(f.children).toHaveLength(0);
  });

  it("caps previews running at once with a clear message, and frees a slot when one stops", async () => {
    const f = manager({ maxRunning: 2 });
    f.setUp(true);
    await f.instance.start("a", "/a");
    await f.instance.start("b", "/b");
    const refused = await f.instance.start("c", "/c");
    expect(refused).toMatchObject({ state: "failed", message: expect.stringContaining("2 previews are already running") });
    await f.instance.waitForSettled("b", 2_000);
    await f.instance.stop("a", "agent");
    expect(f.stopped).toContain("a");
    expect(await f.instance.start("c", "/c")).toMatchObject({ state: "starting" });
  });

  it("stops a preview after the idle window unless viewers or the agent keep it active, and says why", async () => {
    const f = manager({ idleMs: 30 * 60_000 });
    f.setUp(true);
    await f.instance.start("s", "/w");
    await f.instance.waitForSettled("s", 2_000);
    f.advance(29 * 60_000);
    f.instance.touch("s");
    f.advance(29 * 60_000);
    await f.instance.sweepIdle();
    expect(f.instance.status("s").state).toBe("running");
    f.advance(2 * 60_000);
    await f.instance.sweepIdle();
    expect(f.instance.status("s")).toMatchObject({ state: "stopped", url: null, message: expect.stringContaining("idle") });
    expect(f.instance.originFor("s")).toBeNull();
    expect(f.terminated).toHaveLength(1);
  });

  it("stops every preview when the connector stops and refuses new ones", async () => {
    const f = manager();
    f.setUp(true);
    await f.instance.start("a", "/a");
    await f.instance.waitForSettled("a", 2_000);
    await f.instance.close();
    expect(f.instance.status("a").state).toBe("stopped");
    expect(await f.instance.start("b", "/b")).toMatchObject({ state: "failed", message: expect.stringContaining("stopping") });
  });

  it("reports the unexpected exit of a running preview", async () => {
    const f = manager();
    f.setUp(true);
    await f.instance.start("s", "/w");
    await f.instance.waitForSettled("s", 2_000);
    f.children[0]!.exit(1);
    expect(f.instance.status("s")).toMatchObject({ state: "failed", message: expect.stringContaining("stopped unexpectedly") });
    await vi.waitFor(() => expect(f.stopped).toEqual(["s"]));
  });

  it("retains a failed stop, withdraws forwarding, keeps the cap and permits an explicit retry", async () => {
    let confirmed = false;
    const unavailable: string[] = [];
    const f = manager({ maxRunning: 1, onUnavailable: id => void unavailable.push(id), stopOwner: async () => {
      if (!confirmed) throw new Error("tree observation failed");
    } });
    f.setUp(true);
    await f.instance.start("s", "/w");
    await f.instance.waitForSettled("s", 2_000);
    await expect(f.instance.stop("s", "agent")).rejects.toThrow("tree observation failed");
    expect(f.instance.status("s")).toMatchObject({ state: "failed", url: null, message: expect.stringContaining("unconfirmed") });
    expect(f.instance.originFor("s")).toBeNull();
    expect(f.stopped).toEqual([]);
    expect(unavailable).toContain("s");
    expect(await f.instance.start("other", "/other")).toMatchObject({ state: "failed", message: expect.stringContaining("limit is 1") });
    await expect(f.instance.start("s", "/w")).rejects.toThrow("tree observation failed");
    expect(f.children).toHaveLength(1);
    confirmed = true;
    expect(await f.instance.stop("s", "agent")).toMatchObject({ state: "stopped" });
    expect(await f.instance.start("other", "/other")).toMatchObject({ state: "starting" });
    await f.instance.close();
  });

  it("does not turn a leader exit into confirmed group exit or forget its capacity", async () => {
    const f = manager({ maxRunning: 1, stopOwner: async () => { throw new Error("group survives its leader"); } });
    f.setUp(true);
    await f.instance.start("s", "/w");
    await f.instance.waitForSettled("s", 2_000);
    f.children[0]!.exit(0);
    await vi.waitFor(() => expect(f.instance.status("s").message).toContain("unconfirmed"));
    expect(f.stopped).toEqual([]);
    expect(await f.instance.start("other", "/other")).toMatchObject({ state: "failed" });
    expect(f.children).toHaveLength(1);
    await expect(f.instance.close()).rejects.toThrow("cleanup remains unconfirmed");
  });

  it("does not advance from setup while the exited setup group remains unconfirmed", async () => {
    const f = manager({ stopOwner: async () => { throw new Error("setup descendants survive"); } },
      { ok: true, plan: { command: "npm run dev", install: "npm install", healthPath: "/", env: {}, source: "inferred", explanation: "x", notes: [] } });
    await f.instance.start("s", "/w");
    await vi.waitFor(() => expect(f.children).toHaveLength(1));
    f.children[0]!.exit(0);
    await vi.waitFor(() => expect(f.instance.status("s").message).toContain("unconfirmed"));
    expect(f.children).toHaveLength(1);
    expect(f.stopped).toEqual([]);
    await expect(f.instance.close()).rejects.toThrow("cleanup remains unconfirmed");
  });

  it("never reports running after failed identity capture and retains the unknown reservation", async () => {
    const f = manager({ maxRunning: 1, captureOwner: pid => ({ ...fixtureOwner(pid), process: null }),
      stopOwner: async () => { throw new Error("original identity unknown"); } });
    f.setUp(true);
    await f.instance.start("s", "/w");
    await vi.waitFor(() => expect(f.instance.status("s").message).toContain("unconfirmed"));
    expect(f.instance.originFor("s")).toBeNull();
    expect(f.stopped).toEqual([]);
    expect(await f.instance.start("other", "/other")).toMatchObject({ state: "failed" });
    await expect(f.instance.close()).rejects.toThrow("cleanup remains unconfirmed");
  });

  it("stopAll attempts every owner and reports failure after the other owner stopped", async () => {
    const calls: number[] = [];
    const f = manager({ stopOwner: async owner => { calls.push(owner.pid!); if (owner.pid === 1000) throw new Error("first survives"); } });
    f.setUp(true);
    await f.instance.start("a", "/a");
    await f.instance.start("b", "/b");
    await f.instance.waitForSettled("b", 2_000);
    await expect(f.instance.stopAll("lease_lost")).rejects.toThrow("cleanup remains unconfirmed");
    expect(calls).toEqual([1000, 1001]);
    expect(f.instance.status("b")).toMatchObject({ state: "stopped" });
    expect(f.instance.status("a")).toMatchObject({ state: "failed" });
    expect(f.stopped).toEqual(["b"]);
  });
});

describe("preview process registry (restart never adopts)", () => {
  it("retires confirmed owners but preserves a failed owner for restart recovery", async () => {
    const file = join(dir, "preview-processes.json");
    const registry = new PreviewProcessRegistry(file);
    const first = fixtureOwner(501), second = fixtureOwner(502);
    await registry.retain(first);
    await registry.retain(second);
    const signalled: number[] = [];
    const next = new PreviewProcessRegistry(file, { stop: async owner => {
      if (owner.pid === 502) throw new Error("identity changed");
      signalled.push(owner.pid!);
    } });
    await expect(next.sweep()).rejects.toThrow("startup is fenced");
    expect(signalled).toEqual([501]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([second]);
  });

  it("does nothing on a clean start", async () => {
    await writeFile(join(dir, "other"), "");
    const registry = new PreviewProcessRegistry(join(dir, "preview-processes.json"), { stop: async () => { throw new Error("never"); } });
    expect(await registry.sweep()).toBe(0);
  });
});

describe("missingStepCommand (E56)", () => {
  it.each([
    ["dotnet restore App.sln", "dotnet"],
    ["DOTNET_CLI_TELEMETRY_OPTOUT=1 /usr/local/bin/dotnet restore", "dotnet"],
    ["mvn -q install", "mvn"],
  ])("names %s's own program when the shell could not find it", (command, program) => {
    expect(missingStepCommand(command, 127)).toBe(program);
  });

  it("leaves a script runner's 127 and every other exit to the agent", () => {
    expect(missingStepCommand("npm run build", 127)).toBeUndefined();
    expect(missingStepCommand("pnpm install", 127)).toBeUndefined();
    expect(missingStepCommand("dotnet restore", 1)).toBeUndefined();
    expect(missingStepCommand("dotnet restore", null)).toBeUndefined();
  });
});

describe("preview.yaml key lines", () => {
  it("reads a padded value and an empty one as before", () => {
    const parsed = parsePreviewYaml("serve:\n  command: npm run dev   \n  cwd:   \n");
    expect(parsed.ok).toBe(true);
  });

  it("stays fast on a long padded value", () => {
    const started = performance.now();
    parsePreviewYaml(`serve:\n  command: x${" ".repeat(200_000)}y\r`);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
