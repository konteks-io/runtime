import { chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeRemoteDeliveryOutputDigest, computeRemoteFileTreeDigest } from "@konteks/remote-common";
import { captureNativeDeliveryOutput, checkOutputTreeLimits, staleCheckoutVerdict } from "../native/output-capture.js";

/** Whether the capture's file system holds an executable bit; false simulates a Windows work tree. */
const fileSystem = vi.hoisted(() => ({ executableBits: true }));
vi.mock("../native/executable-bit.js", () => ({ filesystemKeepsExecutableBit: async () => fileSystem.executableBits }));

let dir = "";
let linked = "";
const run = promisify(execFile);
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kr-output-"));
  await run("git", ["init", "-q", dir]);
  await writeFile(join(dir, "kept.txt"), "before\n");
  await writeFile(join(dir, "deleted.txt"), "delete me\n");
  await writeFile(join(dir, ".gitignore"), "generated/\n");
  await run("git", ["-C", dir, "add", "."]);
  await run("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@invalid", "commit", "-qm", "base"]);
});
afterEach(async () => {
  fileSystem.executableBits = true;
  if (linked) await rm(linked, { recursive: true, force: true });
  await rm(dir, { recursive: true, force: true });
  linked = "";
});

describe("native delivery output capture", () => {
  async function outputOptions() {
    const { stdout } = await run("git", ["-C", dir, "rev-parse", "HEAD"]);
    return { cwd: dir, gitExecutable: "/usr/bin/git", baselineCommit: stdout.trim(),
      binding: { workspaceId: "tenant", sessionId: "session", assignmentId: "assignment", attempt: 1, instanceId: "instance" },
      claimId: "claim", invocationRef: "invocation", inputSelectionDigest: "sha256:" + "a".repeat(64), baseRevision: stdout.trim() };
  }

  async function writeFixtureFiles(paths: string[]) {
    for (const file of paths) {
      await mkdir(dirname(join(dir, file)), { recursive: true });
      await writeFile(join(dir, file), "fixture content\n");
    }
  }

  async function gitlinkOptions() {
    const initial = await outputOptions();
    await writeFile(join(dir, "README.md"), "before\n");
    await run("git", ["-C", dir, "add", "README.md"]);
    await run("git", ["-C", dir, "update-index", "--add", "--cacheinfo", `160000,${initial.baselineCommit},lib/external`]);
    await run("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@invalid", "commit", "-qm", "gitlink base"]);
    await mkdir(join(dir, "lib", "external"), { recursive: true });
    return outputOptions();
  }

  it("captures only README beside an unchanged empty gitlink, retaining the real index and HEAD", async () => {
    const options = await gitlinkOptions();
    const index = await readFile(join(dir, ".git", "index"));
    await writeFile(join(dir, "README.md"), "architecture\n");
    const result = await captureNativeDeliveryOutput(options);
    expect(result.files.entries.map(entry => entry.path)).toEqual(["README.md"]);
    expect(result.deletions).toEqual([]);
    expect(await readFile(join(dir, ".git", "index"))).toEqual(index);
    expect((await run("git", ["-C", dir, "rev-parse", "HEAD"])).stdout.trim()).toBe(options.baselineCommit);
    const { resultDigest: _digest, ...body } = result;
    expect(result.resultDigest).toBe(computeRemoteDeliveryOutputDigest(body));
  });

  it("classifies clean, unsaved and accepted README work beside an unchanged empty gitlink", async () => {
    const options = await gitlinkOptions();
    const input = { ...options, publishedCommit: options.baselineCommit };
    await expect(staleCheckoutVerdict(input)).resolves.toBe("clean");
    await writeFile(join(dir, "README.md"), "architecture\n");
    await expect(staleCheckoutVerdict(input)).resolves.toBe("unsaved");
    const result = await captureNativeDeliveryOutput(options);
    await expect(staleCheckoutVerdict({ ...input, accepted: { files: result.files, treeDigest: result.files.treeDigest, deletions: [] } })).resolves.toBe("accepted");
  });

  it("recognizes published README work beside an unchanged empty gitlink", async () => {
    const options = await gitlinkOptions();
    await writeFile(join(dir, "README.md"), "architecture\n");
    await run("git", ["-C", dir, "add", "README.md"]);
    await run("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@invalid", "commit", "-qm", "published"]);
    const published = (await run("git", ["-C", dir, "rev-parse", "HEAD"])).stdout.trim();
    await expect(staleCheckoutVerdict({ ...options, publishedCommit: published })).resolves.toBe("published");
  });

  const gitlinkChanges = {
    populated: async (_head: string) => writeFile(join(dir, "lib", "external", "private-untracked.txt"), "retained\n"),
    initialized: async (_head: string) => writeFile(join(dir, "lib", "external", ".git"), "gitdir: retained-private-location\n"),
    missing: async (_head: string) => rm(join(dir, "lib", "external"), { recursive: true }),
    replaced: async (_head: string) => {
      await rm(join(dir, "lib", "external"), { recursive: true });
      await writeFile(join(dir, "lib", "external"), "retained replacement\n");
    },
    symlink: async (_head: string) => {
      await rm(join(dir, "lib", "external"), { recursive: true });
      await symlink(join(dir, "kept.txt"), join(dir, "lib", "external"));
    },
    "staged changed": async (head: string) => run("git", ["-C", dir, "update-index", "--cacheinfo", `160000,${head},lib/external`]),
    "staged removed": async (_head: string) => run("git", ["-C", dir, "update-index", "--force-remove", "lib/external"]),
    "staged new": async (head: string) => {
      await mkdir(join(dir, "lib", "new"));
      await run("git", ["-C", dir, "update-index", "--add", "--cacheinfo", `160000,${head},lib/new`]);
    },
  };

  it.each(Object.entries(gitlinkChanges))("refuses %s gitlinks without certifying a stale checkout as disposable", async (_name, change) => {
    const options = await gitlinkOptions();
    await change(options.baselineCommit);
    await expect(captureNativeDeliveryOutput(options)).rejects.toThrow();
    await expect(staleCheckoutVerdict({ ...options, publishedCommit: options.baselineCommit })).rejects.toThrow();
  });

  it("refuses a newly staged gitlink when the baseline has none", async () => {
    const options = await outputOptions();
    await mkdir(join(dir, "external"));
    await run("git", ["-C", dir, "update-index", "--add", "--cacheinfo", `160000,${options.baselineCommit},external`]);
    await expect(captureNativeDeliveryOutput(options)).rejects.toThrow();
    await expect(staleCheckoutVerdict({ ...options, publishedCommit: options.baselineCommit })).rejects.toThrow();
  });

  it("refuses an unchanged gitlink reached through a symlinked parent", async () => {
    const options = await gitlinkOptions();
    await mkdir(join(dir, "elsewhere", "external"), { recursive: true });
    await rm(join(dir, "lib"), { recursive: true });
    await symlink(join(dir, "elsewhere"), join(dir, "lib"), "dir");
    await expect(captureNativeDeliveryOutput(options)).rejects.toThrow();
    await expect(staleCheckoutVerdict({ ...options, publishedCommit: options.baselineCommit })).rejects.toThrow();
  });

  it.each(["file", "deletion"])("does not silently discard a legacy accepted %s at a protected gitlink", async kind => {
    const options = await gitlinkOptions();
    const bytes = Buffer.from("previous regular output\n");
    const entries = kind === "file" ? [{ path: "lib/external", mode: 384 as const,
      sizeBytes: bytes.length, contentBase64: bytes.toString("base64"), digest: "sha256:" + createHash("sha256").update(bytes).digest("hex") }] : [];
    const previousOutput = { files: { format: "konteks-file-tree-v1" as const, entries, treeDigest: computeRemoteFileTreeDigest(entries) },
      deletions: kind === "deletion" ? ["lib/external"] : [] };
    await expect(captureNativeDeliveryOutput({ ...options, previousOutput })).rejects.toThrow();
  });

  it("logs only a bounded gitlink reason when hidden submodule work prevents capture", async () => {
    const options = await gitlinkOptions();
    await writeFile(join(dir, "lib", "external", "credential-shaped-private-file"), "retained-private-content\n");
    const warn = vi.fn();
    await expect(captureNativeDeliveryOutput({ ...options, logger: { warn } as never })).rejects.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "native.output.capture_failed", diagnostic: "gitlink_not_empty" }), expect.any(String));
    const logs = JSON.stringify(warn.mock.calls);
    expect(logs).not.toContain("lib/external");
    expect(logs).not.toContain("credential-shaped-private-file");
    expect(logs).not.toContain("retained-private-content");
    expect(await readFile(join(dir, "lib", "external", "credential-shaped-private-file"), "utf8")).toBe("retained-private-content\n");
  });

  it("excludes internal Graft output without wiring while retaining project Graft files", async () => {
    const options = await outputOptions();
    const index = await readFile(join(dir, ".git", "index"));
    await writeFixtureFiles(["graft/.cache/session/s.json", "graft/.cache/stats.json", "graft/.graph/index.db",
      "graft/INDEX.md", "graft/config.json", "src/graft/.cache/source.ts"]);
    const result = await captureNativeDeliveryOutput(options);
    expect(result.files.entries.map(entry => entry.path)).toEqual(["graft/INDEX.md", "graft/config.json", "src/graft/.cache/source.ts"]);
    expect(result.deletions).toEqual([]);
    expect(await readFile(join(dir, ".git", "index"))).toEqual(index);
    const { resultDigest: _digest, ...body } = result;
    expect(result.resultDigest).toBe(computeRemoteDeliveryOutputDigest(body));
  });

  describe("tracked files Graft wiring hid with skip-worktree", () => {
    async function wiredBase() {
      await writeFixtureFiles([".claude/helpers/graft-hooks.cjs", ".claude/skills/graft/SKILL.md", "AGENTS.md"]);
      await chmod(join(dir, ".claude/helpers/graft-hooks.cjs"), 0o755);
      await run("git", ["-C", dir, "add", "."]);
      await run("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@invalid", "commit", "-qm", "wired base"]);
      return outputOptions();
    }

    /** What `wireGraft` leaves: its edits to tracked files, hidden in the worktree's own index. */
    const edit = {
      removed: (path: string) => unlink(join(dir, path)),
      demoded: (path: string) => chmod(join(dir, path), 0o644),
      rewritten: (path: string) => writeFile(join(dir, path), "rewritten by the agent\n"),
    };
    async function wire(edits: Partial<Record<keyof typeof edit, string[]>>) {
      const changes = Object.entries(edits).flatMap(([kind, paths]) => paths.map(path => ({ kind: kind as keyof typeof edit, path })));
      for (const change of changes) await edit[change.kind](change.path);
      await run("git", ["-C", dir, "update-index", "--skip-worktree", "--", ...changes.map(change => change.path)]);
    }

    it("never publishes the wiring's deletion or mode change as the agent's work", async () => {
      const options = await wiredBase();
      await wire({ removed: [".claude/skills/graft/SKILL.md"], demoded: [".claude/helpers/graft-hooks.cjs"] });
      await writeFile(join(dir, "kept.txt"), "the agent's change\n");
      const result = await captureNativeDeliveryOutput(options);
      expect(result.files.entries.map(entry => entry.path)).toEqual(["kept.txt"]);
      expect(result.deletions).toEqual([]);
    });

    it("still publishes a real edit to a file the wiring hid", async () => {
      const options = await wiredBase();
      await wire({ rewritten: ["AGENTS.md"] });
      const result = await captureNativeDeliveryOutput(options);
      expect(result.files.entries.map(entry => [entry.path, Buffer.from(entry.contentBase64, "base64").toString()]))
        .toEqual([["AGENTS.md", "rewritten by the agent\n"]]);
    });

    /** What launcher `prepareDeliveryGraft` records: the blob the wiring wrote to each tracked file. */
    async function recordWiring(paths: string[]) {
      const files: Record<string, string> = {};
      for (const path of paths) files[path] = (await run("git", ["-C", dir, "hash-object", "-w", "--", path])).stdout.trim();
      await writeFile(join(dir, ".git", "konteks-graft-wired-files.json"), JSON.stringify({ version: 1, files }));
    }
    const lines = (count: number, change: Record<number, string> = {}) =>
      Array.from({ length: count }, (_, index) => change[index] ?? `line ${index}`).join("\n") + "\n";
    async function wiredRules() {
      await writeFile(join(dir, "AGENTS.md"), lines(12));
      await run("git", ["-C", dir, "add", "AGENTS.md"]);
      await run("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@invalid", "commit", "-qm", "rules"]);
      const options = await outputOptions();
      // Graft rewrites its own section (11-28: runtime#213 shipped it as the agent's change).
      await writeFile(join(dir, "AGENTS.md"), lines(12, { 1: "graft map" }));
      await recordWiring(["AGENTS.md"]);
      await run("git", ["-C", dir, "update-index", "--skip-worktree", "--", "AGENTS.md"]);
      return options;
    }
    const contents = (result: Awaited<ReturnType<typeof captureNativeDeliveryOutput>>) =>
      result.files.entries.map(entry => [entry.path, Buffer.from(entry.contentBase64, "base64").toString()]);

    it("keeps the wiring's own rewrite of a tracked file at its baseline", async () => {
      const options = await wiredRules();
      await writeFile(join(dir, "kept.txt"), "the agent's change\n");
      expect(contents(await captureNativeDeliveryOutput(options))).toEqual([["kept.txt", "the agent's change\n"]]);
    });

    it("publishes only the agent's edit to a file the wiring also rewrote", async () => {
      const options = await wiredRules();
      await writeFile(join(dir, "AGENTS.md"), lines(12, { 1: "graft map", 9: "the agent's rule" }));
      expect(contents(await captureNativeDeliveryOutput(options))).toEqual([["AGENTS.md", lines(12, { 9: "the agent's rule" })]]);
    });

    it("names an agent's edit that overlaps the wiring's rewrite, never publishing either", async () => {
      const options = await wiredRules();
      await writeFile(join(dir, "AGENTS.md"), lines(12, { 1: "the agent's own map" }));
      await expect(captureNativeDeliveryOutput(options)).rejects.toMatchObject({ diagnostic: "graft_wiring_unmergeable" });
    });

    it("restores the baseline when an earlier accepted output carried the wiring's change", async () => {
      const options = await wiredBase();
      await chmod(join(dir, ".claude/helpers/graft-hooks.cjs"), 0o644);
      await unlink(join(dir, ".claude/skills/graft/SKILL.md"));
      const leaked = await captureNativeDeliveryOutput(options);
      expect(leaked.deletions).toEqual([".claude/skills/graft/SKILL.md"]);
      await run("git", ["-C", dir, "update-index", "--skip-worktree", "--", ".claude/helpers/graft-hooks.cjs", ".claude/skills/graft/SKILL.md"]);
      const corrected = await captureNativeDeliveryOutput({ ...options, invocationRef: "corrected", previousOutput: leaked });
      expect(corrected.deletions).toEqual([]);
      expect(corrected.files.entries.map(entry => [entry.path, entry.mode])).toEqual([
        [".claude/helpers/graft-hooks.cjs", 0o700], [".claude/skills/graft/SKILL.md", 0o600],
      ]);
    });
  });

  it("keeps tracked and pre-staged internal cache changes out without altering the real index or HEAD", async () => {
    await writeFixtureFiles(["graft/.cache/tracked.json", "graft/.graph/base.db"]);
    await run("git", ["-C", dir, "add", "--force", "graft"]);
    await run("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@invalid", "commit", "-qm", "tracked fixtures"]);
    const options = await outputOptions();
    await writeFile(join(dir, "graft", ".cache", "tracked.json"), "changed cache\n");
    await unlink(join(dir, "graft", ".graph", "base.db"));
    await writeFixtureFiles(["graft/.cache/pre-staged.json"]);
    await writeFile(join(dir, "kept.txt"), "real project change\n");
    await run("git", ["-C", dir, "add", "--force", "-A"]);
    const index = await readFile(join(dir, ".git", "index"));
    const result = await captureNativeDeliveryOutput(options);
    expect(result.files.entries.map(entry => entry.path)).toEqual(["kept.txt"]);
    expect(result.deletions).toEqual([]);
    expect(await readFile(join(dir, ".git", "index"))).toEqual(index);
    expect((await run("git", ["-C", dir, "rev-parse", "HEAD"])).stdout.trim()).toBe(options.baselineCommit);
  });

  it("does not force legacy accepted cache paths back into a correction or its deletions", async () => {
    const options = await outputOptions();
    const bytes = Buffer.from("legacy cache fixture\n");
    const entry = { path: "graft/.cache/session/legacy.json", mode: 384 as const,
      sizeBytes: bytes.length, contentBase64: bytes.toString("base64"),
      digest: "sha256:" + createHash("sha256").update(bytes).digest("hex") };
    await writeFixtureFiles([entry.path]);
    await writeFile(join(dir, ".git", "info", "exclude"), "graft/\n");
    await writeFile(join(dir, "kept.txt"), "real correction\n");
    const previousOutput = { files: { format: "konteks-file-tree-v1" as const, entries: [entry],
      treeDigest: computeRemoteFileTreeDigest([entry]) }, deletions: ["graft/.graph/removed.db"] };
    const result = await captureNativeDeliveryOutput({ ...options, previousOutput });
    expect(result.files.entries.map(file => file.path)).toEqual(["kept.txt"]);
    expect(result.deletions).toEqual([]);
  });

  it("does not count only internal cache activity as project output or unsaved source", async () => {
    const options = await outputOptions();
    await writeFixtureFiles(["graft/.cache/stats.json", "graft/.graph/index.db"]);
    const result = await captureNativeDeliveryOutput(options);
    expect(result.files.entries).toEqual([]);
    expect(result.deletions).toEqual([]);
    await expect(staleCheckoutVerdict({ ...options, publishedCommit: options.baselineCommit })).resolves.toBe("clean");
    expect(await readFile(join(dir, "graft", ".cache", "stats.json"), "utf8")).toBe("fixture content\n");
  });

  it("captures exact changed/untracked bytes and explicit deletions against the pinned base", async () => {
    await writeFile(join(dir, "kept.txt"), "after\n");
    await writeFile(join(dir, "new.sh"), "#!/bin/sh\nexit 0\n");
    await chmod(join(dir, "new.sh"), 0o700);
    await mkdir(join(dir, "generated"));
    await writeFile(join(dir, "generated", "ignored.txt"), "ignored but required\n");
    await unlink(join(dir, "deleted.txt"));
    const binding = { workspaceId: "tenant", sessionId: "session", assignmentId: "assignment", attempt: 1, instanceId: "instance" };
    const { stdout } = await run("git", ["-C", dir, "rev-parse", "HEAD"]);
    const result = await captureNativeDeliveryOutput({ cwd: dir, gitExecutable: "/usr/bin/git", baselineCommit: stdout.trim(), binding,
      claimId: "claim", invocationRef: "invocation", inputSelectionDigest: `sha256:${"a".repeat(64)}`, baseRevision: "revision" });
    expect(result.deletions).toEqual(["deleted.txt"]);
    expect(result.files.entries.map(entry => [entry.path, Buffer.from(entry.contentBase64, "base64").toString(), entry.mode])).toEqual([
      ["kept.txt", "after\n", 0o600], ["new.sh", "#!/bin/sh\nexit 0\n", 0o700],
    ]);
    const { resultDigest: _, ...digestBody } = result;
    expect(result.resultDigest).toBe(computeRemoteDeliveryOutputDigest(digestBody));
  });

  it("keeps corrections against the previous accepted output across turns", async () => {
    const { stdout } = await run("git", ["-C", dir, "rev-parse", "HEAD"]);
    const options = { cwd: dir, gitExecutable: "/usr/bin/git", baselineCommit: stdout.trim(),
      binding: { workspaceId: "tenant", sessionId: "session", assignmentId: "assignment", attempt: 1, instanceId: "instance" },
      claimId: "claim", invocationRef: "first", inputSelectionDigest: `sha256:${"a".repeat(64)}`, baseRevision: stdout.trim() };
    await writeFile(join(dir, "added.txt"), "unwanted change\n");
    await writeFile(join(dir, "kept.txt"), "changed\n");
    await unlink(join(dir, "deleted.txt"));
    const first = await captureNativeDeliveryOutput(options);
    await unlink(join(dir, "added.txt"));
    await writeFile(join(dir, "kept.txt"), "before\n");
    await writeFile(join(dir, "deleted.txt"), "delete me\n");
    const second = await captureNativeDeliveryOutput({ ...options, invocationRef: "second", previousOutput: first });
    expect(second.deletions).toEqual(["added.txt"]);
    expect(second.files.entries.map(entry => [entry.path, Buffer.from(entry.contentBase64, "base64").toString()])).toEqual([
      ["deleted.txt", "delete me\n"], ["kept.txt", "before\n"],
    ]);
    const third = await captureNativeDeliveryOutput({ ...options, invocationRef: "third", previousOutput: second });
    expect(third.files).toEqual(second.files);
    expect(third.deletions).toEqual(second.deletions);
    const accepted = { treeDigest: second.files.treeDigest, files: second.files, deletions: second.deletions };
    await expect(staleCheckoutVerdict({ ...options, publishedCommit: stdout.trim(), accepted })).resolves.toBe("accepted");
    await writeFile(join(dir, "kept.txt"), "unaccepted work\n");
    await expect(staleCheckoutVerdict({ ...options, publishedCommit: stdout.trim(), accepted })).resolves.toBe("unsaved");
  });

  it("retains previously accepted files when later ignored without capturing new ignored files", async () => {
    const { stdout } = await run("git", ["-C", dir, "rev-parse", "HEAD"]);
    const options = { cwd: dir, gitExecutable: "/usr/bin/git", baselineCommit: stdout.trim(),
      binding: { workspaceId: "tenant", sessionId: "session", assignmentId: "assignment", attempt: 1, instanceId: "instance" },
      claimId: "claim", invocationRef: "first", inputSelectionDigest: `sha256:${"a".repeat(64)}`, baseRevision: stdout.trim() };
    await writeFile(join(dir, "accepted.txt"), "accepted\n");
    const first = await captureNativeDeliveryOutput(options);
    await writeFile(join(dir, ".git", "info", "exclude"), "accepted.txt\nprivate.txt\n");
    await writeFile(join(dir, "accepted.txt"), "corrected\n");
    await writeFile(join(dir, "private.txt"), "never accepted\n");
    const second = await captureNativeDeliveryOutput({ ...options, invocationRef: "second", previousOutput: first });
    expect(second.files.entries.map(entry => entry.path)).toEqual(["accepted.txt"]);
    expect(Buffer.from(second.files.entries[0]!.contentBase64, "base64").toString()).toBe("corrected\n");
  });

  it("honors connector exclude rules without suppressing tracked project changes", async () => {
    await writeFile(join(dir, ".git", "info", "exclude"), "graft/\n.mcp.json\nkept.txt\n");
    await mkdir(join(dir, "graft"));
    await writeFile(join(dir, "graft", "INDEX.md"), "connector metadata");
    await writeFile(join(dir, ".mcp.json"), "connector config");
    await writeFile(join(dir, "kept.txt"), "project change");
    const { stdout } = await run("git", ["-C", dir, "rev-parse", "HEAD"]);
    const result = await captureNativeDeliveryOutput({ cwd: dir, gitExecutable: "/usr/bin/git", baselineCommit: stdout.trim(),
      binding: { workspaceId: "tenant", sessionId: "session", assignmentId: "assignment", attempt: 1, instanceId: "instance" },
      claimId: "claim", invocationRef: "invocation", inputSelectionDigest: `sha256:${"a".repeat(64)}`, baseRevision: stdout.trim() });
    expect(result.files.entries.map(entry => entry.path)).toEqual(["kept.txt"]);
  });

  it("captures a repository that tracks files inside a folder its own rules ignore", async () => {
    // Laravel's layout: storage/.gitignore ignores every folder under storage/, which still track their own .gitignore.
    await writeFixtureFiles(["storage/logs/.gitignore", "storage/framework/views/.gitignore"]);
    await writeFile(join(dir, "storage", ".gitignore"), "*\n!.gitignore\n");
    await run("git", ["-C", dir, "add", "-f", "storage"]);
    await run("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@invalid", "commit", "-qm", "storage"]);
    await writeFile(join(dir, "kept.txt"), "after\n");
    await writeFixtureFiles(["app/New.php", "storage/logs/laravel.log", "storage/framework/views/compiled.php"]);
    await unlink(join(dir, "deleted.txt"));
    const result = await captureNativeDeliveryOutput(await outputOptions());
    expect(result.files.entries.map(entry => entry.path)).toEqual(["app/New.php", "kept.txt"]);
    expect(result.deletions).toEqual(["deleted.txt"]);
  });

  it("emits bounded diagnostic-correlated capture telemetry without output content or paths", async () => {
    await writeFile(join(dir, "secret-path.txt"), "payload-canary-secret\n");
    const { stdout } = await run("git", ["-C", dir, "rev-parse", "HEAD"]);
    const info = vi.fn();
    const result = await captureNativeDeliveryOutput({ cwd: dir, gitExecutable: "/usr/bin/git", baselineCommit: stdout.trim(),
      binding: { workspaceId: "tenant", sessionId: "session", assignmentId: "assignment", attempt: 1, instanceId: "instance" },
      claimId: "claim", invocationRef: "c01-correlation", inputSelectionDigest: `sha256:${"a".repeat(64)}`, baseRevision: "revision",
      logger: { info } as never });
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: "native.output.capture_completed", correlationId: "c01-correlation",
      stage: "capture", outcome: "success", bytes: result.files.entries[0]?.sizeBytes, resultDigest: result.resultDigest, durationMs: expect.any(Number) }), expect.any(String));
    expect(JSON.stringify(info.mock.calls)).not.toContain("payload-canary-secret");
    expect(JSON.stringify(info.mock.calls)).not.toContain("secret-path.txt");
  });

  it("never captures a package-manager cache, even when nothing ignores it", async () => {
    await mkdir(join(dir, "node_modules", "left-pad"), { recursive: true });
    await writeFile(join(dir, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "src", "app.js"), "// app\n");
    const { stdout } = await run("git", ["-C", dir, "rev-parse", "HEAD"]);
    const result = await captureNativeDeliveryOutput({ cwd: dir, gitExecutable: "/usr/bin/git", baselineCommit: stdout.trim(),
      binding: { workspaceId: "tenant", sessionId: "session", assignmentId: "assignment", attempt: 1, instanceId: "instance" },
      claimId: "claim", invocationRef: "invocation", inputSelectionDigest: `sha256:${"a".repeat(64)}`, baseRevision: stdout.trim() });
    expect(result.files.entries.map(entry => entry.path)).toEqual(["src/app.js"]);
  });

  it("refuses a tree past the transfer contract before it leaves the runtime", () => {
    expect(() => checkOutputTreeLimits(Array.from({ length: 1001 }, () => ({ sizeBytes: 1 }))))
      .toThrow(/exceeds the transfer contract \(1001 files/);
    expect(() => checkOutputTreeLimits([{ sizeBytes: 10 * 1024 * 1024 + 1 }])).toThrow(/exceeds the transfer contract/);
    expect(() => checkOutputTreeLimits([{ sizeBytes: 10 }])).not.toThrow();
  });

  it("fails closed if the pinned base moved", async () => {
    await expect(captureNativeDeliveryOutput({ cwd: dir, gitExecutable: "/usr/bin/git",
      baselineCommit: "0".repeat(40), binding: { workspaceId: "tenant", sessionId: "session", assignmentId: "assignment", attempt: 1, instanceId: "instance" },
      claimId: "claim", invocationRef: "invocation", inputSelectionDigest: `sha256:${"a".repeat(64)}`, baseRevision: "not-the-local-base" })).rejects.toThrow();
  });

  it("captures output from a linked worktree through its verified common object store", async () => {
    linked = join(dirname(dir), `${basename(dir)}-linked`);
    const { stdout } = await run("git", ["-C", dir, "rev-parse", "HEAD"]);
    await run("git", ["-C", dir, "worktree", "add", "--detach", linked, stdout.trim()]);
    await writeFile(join(linked, "kept.txt"), "linked change\n");
    const result = await captureNativeDeliveryOutput({ cwd: linked, gitExecutable: "/usr/bin/git",
      baselineCommit: stdout.trim(), binding: { workspaceId: "tenant", sessionId: "session", assignmentId: "assignment", attempt: 1, instanceId: "instance" },
      claimId: "claim", invocationRef: "invocation", inputSelectionDigest: `sha256:${"a".repeat(64)}`, baseRevision: stdout.trim() });
    expect(result.files.entries.map(entry => entry.path)).toEqual(["kept.txt"]);
  });

  describe("on a file system without executable bits (Windows)", () => {
    const script = "#!/usr/bin/env sh\nexit 0\n";
    async function windowsCheckout() {
      await writeFile(join(dir, "run.sh"), script);
      await chmod(join(dir, "run.sh"), 0o755);
      await run("git", ["-C", dir, "add", "run.sh"]);
      await run("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@invalid", "commit", "-qm", "executable base"]);
      expect((await run("git", ["-C", dir, "ls-files", "--stage", "run.sh"])).stdout).toMatch(/^100755 /u);
      // How Git for Windows and Node read every file there: never executable.
      fileSystem.executableBits = false;
      await chmod(join(dir, "run.sh"), 0o644);
      return outputOptions();
    }
    const view = (entries: { path: string; mode: number; contentBase64: string }[]) =>
      entries.map(entry => [entry.path, entry.mode, Buffer.from(entry.contentBase64, "base64").toString()]);

    it("never publishes an untouched executable file as a mode change", async () => {
      const options = await windowsCheckout();
      await writeFile(join(dir, "kept.txt"), "after\n");
      const result = await captureNativeDeliveryOutput(options);
      expect(view(result.files.entries)).toEqual([["kept.txt", 0o600, "after\n"]]);
      expect(result.deletions).toEqual([]);
      await writeFile(join(dir, "kept.txt"), "before\n");
      await expect(staleCheckoutVerdict({ ...options, publishedCommit: options.baselineCommit })).resolves.toBe("clean");
    });

    it("publishes the agent's edit to an executable file with its base mode", async () => {
      const options = await windowsCheckout();
      await writeFile(join(dir, "run.sh"), "#!/usr/bin/env sh\nexit 1\n");
      const result = await captureNativeDeliveryOutput(options);
      expect(view(result.files.entries)).toEqual([["run.sh", 0o700, "#!/usr/bin/env sh\nexit 1\n"]]);
    });

    it("keeps a file the accepted output made executable executable", async () => {
      fileSystem.executableBits = true;
      const options = await outputOptions();
      await writeFile(join(dir, "tool.sh"), script);
      await chmod(join(dir, "tool.sh"), 0o755);
      await chmod(join(dir, "kept.txt"), 0o755);
      const first = await captureNativeDeliveryOutput(options);
      expect(view(first.files.entries)).toEqual([["kept.txt", 0o700, "before\n"], ["tool.sh", 0o700, script]]);
      fileSystem.executableBits = false;
      await chmod(join(dir, "tool.sh"), 0o644);
      await chmod(join(dir, "kept.txt"), 0o644);
      const second = await captureNativeDeliveryOutput({ ...options, invocationRef: "second", previousOutput: first });
      expect(second.files).toEqual(first.files);
    });
  });

  it("still publishes a real mode change where the file system holds executable bits", async () => {
    await writeFile(join(dir, "run.sh"), "#!/bin/sh\n");
    await chmod(join(dir, "run.sh"), 0o755);
    await run("git", ["-C", dir, "add", "run.sh"]);
    await run("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@invalid", "commit", "-qm", "executable base"]);
    const options = await outputOptions();
    await chmod(join(dir, "run.sh"), 0o644);
    const result = await captureNativeDeliveryOutput(options);
    expect(result.files.entries.map(entry => [entry.path, entry.mode])).toEqual([["run.sh", 0o600]]);
  });

  it.skipIf(process.platform === "win32")("probes a POSIX file system as holding executable bits", async () => {
    const actual = await vi.importActual<typeof import("../native/executable-bit.js")>("../native/executable-bit.js");
    await expect(actual.filesystemKeepsExecutableBit(dir)).resolves.toBe(true);
  });
});
