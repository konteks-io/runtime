import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GRAFT_WIRED_FILES, parseGraftWiredFiles } from "@konteks/remote-common";
import { OutputCaptureRefusal, type OutputGitStep } from "./delivery-output-failure.js";

/** One Git call in the worktree; `env` points it at capture's private index and objects. */
export type WiringGit = (gitStep: OutputGitStep, args: string[], env?: NodeJS.ProcessEnv, input?: Buffer | string) => Promise<Buffer>;

/**
 * What capture does with the tracked files Graft wiring hid with
 * skip-worktree: never add them from disk (`skip`), and stage the ones the
 * agent also edited as only that edit on top of the baseline (`merged`,
 * path → `<mode> <oid>`). Everything else in `skip` stays at its baseline.
 */
export type WiringPlan = { skip: ReadonlySet<string>; merged: ReadonlyMap<string, string> };

type Outcome = "baseline" | "agent" | { staged: string };
type Context = { git: WiringGit; cwd: string; baselineCommit: string; env: NodeJS.ProcessEnv; scratch: string; wired: Record<string, string> };

/**
 * Graft wiring (launcher `prepareDeliveryGraft`) edits tracked agent files in
 * a delivery copy, hides each with skip-worktree in the worktree's own index
 * and records the blob it left there. Capture's private index starts from the
 * baseline, where that flag does not exist, so the wiring's changes were
 * published as the agent's: deletions and executable-bit flips (11-28:
 * core#714/#726, runtime#207/#208) and content rewrites (11-28: runtime#213
 * stripped Graft's hooks from `.claude/settings.json` and rewrote its
 * `AGENTS.md` section). A hidden file is kept at its baseline when it is
 * gone, holds the baseline's bytes or holds exactly the wiring's; an agent's
 * edit on top of the wiring's is staged with the wiring's hunks taken back
 * out. Without a record for the file, a content change is the agent's.
 */
export async function wiringPlan(git: WiringGit, input: { cwd: string; baselineCommit: string; env: NodeJS.ProcessEnv; scratch: string; hidden: readonly string[] }): Promise<WiringPlan> {
  const skip = new Set<string>();
  const merged = new Map<string, string>();
  if (!input.hidden.length) return { skip, merged };
  const context: Context = { ...input, git, wired: await wiredFiles(git) };
  for (const path of input.hidden) {
    const outcome = await outcomeOf(context, path);
    if (outcome === "agent") continue;
    skip.add(path);
    if (outcome !== "baseline") merged.set(path, outcome.staged);
  }
  return { skip, merged };
}

/** The blobs the wiring recorded beside the worktree's own index; none when it never recorded. */
async function wiredFiles(git: WiringGit): Promise<Record<string, string>> {
  const gitDir = (await git("rev_parse", ["rev-parse", "--absolute-git-dir"])).toString("utf8").trim();
  return parseGraftWiredFiles(await readFile(join(gitDir, GRAFT_WIRED_FILES), "utf8").catch(() => ""));
}

async function outcomeOf(context: Context, path: string): Promise<Outcome> {
  const entry = await lstat(join(context.cwd, path)).catch(() => null);
  if (!entry) return "baseline";
  if (!entry.isFile()) return "agent";
  const [disk, baseline] = await Promise.all([
    context.git("hash_object", ["hash-object", "--", path]).then(oidOf),
    baselineEntry(context, path),
  ]);
  if (!baseline) return "agent";
  if (disk === baseline.oid) return "baseline";
  const wired = context.wired[path];
  if (!wired) return "agent";
  if (disk === wired) return "baseline";
  const staged = await withoutWiring(context, path, wired, baseline.oid);
  return staged === baseline.oid ? "baseline" : { staged: `${baseline.mode} ${staged}` };
}

/** The baseline's mode and blob at `path`, if it has a file there. */
async function baselineEntry(context: Context, path: string): Promise<{ mode: string; oid: string } | null> {
  const row = (await context.git("baseline_blob", ["ls-tree", "-z", context.baselineCommit, "--", path])).toString("utf8").split("\0")[0] ?? "";
  const match = /^(100644|100755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\t/u.exec(row);
  return match ? { mode: match[1]!, oid: match[2]! } : null;
}

/**
 * The file on disk with the wiring's change undone: a three-way merge of the
 * disk bytes and the baseline over the wiring's bytes. An agent's edit that
 * overlaps the wiring's cannot be told apart, so it is refused by name.
 */
async function withoutWiring(context: Context, path: string, wired: string, baseline: string): Promise<string> {
  const { git, env, scratch } = context;
  const base = join(scratch, "graft-wired"), other = join(scratch, "graft-baseline");
  await writeFile(base, await git("cat_file", ["cat-file", "blob", wired], env), { mode: 0o600 });
  await writeFile(other, await git("cat_file", ["cat-file", "blob", baseline], env), { mode: 0o600 });
  const merged = await git("graft_merge", ["merge-file", "-p", `./${path}`, base, other]).catch(() => {
    throw new OutputCaptureRefusal("graft_wiring_unmergeable", { gitStep: "graft_merge" });
  });
  return oidOf(await git("hash_object", ["hash-object", "-w", "--stdin"], env, merged));
}

function oidOf(value: Buffer): string {
  const oid = value.toString("ascii").trim();
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(oid)) throw new OutputCaptureRefusal("object_id_unparsable");
  return oid;
}

/** Stage each merged file in capture's private index, after everything read from disk. */
export async function stageWiringMerges(git: WiringGit, env: NodeJS.ProcessEnv, plan: WiringPlan): Promise<void> {
  if (!plan.merged.size) return;
  const rows = [...plan.merged].map(([path, staged]) => `${staged}\t${path}\0`).join("");
  await git("graft_stage", ["update-index", "-z", "--index-info"], env, rows);
}
