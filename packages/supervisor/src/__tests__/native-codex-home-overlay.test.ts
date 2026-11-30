import { link, lstat, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codexHomeBehindOverlay, prepareCodexHomeOverlay, sanitizeCodexConfig } from "../native/codex-home-overlay.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function homes(): Promise<{ root: string; real: string; overlay: string }> {
  const root = await mkdtemp(join(tmpdir(), "codex-home-overlay-"));
  roots.push(root);
  const real = join(root, "operator-codex");
  const overlay = join(root, "credentials", "codex", "codex-home");
  await mkdir(join(real, "sessions"), { recursive: true });
  await mkdir(join(real, "memories"), { recursive: true });
  await mkdir(join(real, "skills", "personal"), { recursive: true });
  await mkdir(join(real, "prompts"), { recursive: true });
  await mkdir(join(real, "plugins", "personal"), { recursive: true });
  await writeFile(join(real, "auth.json"), "{}\n");
  await writeFile(join(real, "sessions", "rollout.jsonl"), "{}\n");
  await writeFile(join(real, "AGENTS.md"), "operator AGENTS\n");
  await writeFile(join(real, "AGENTS.override.md"), "operator override\n");
  await writeFile(join(real, "memories", "note.md"), "private memory\n");
  await writeFile(join(real, "memories_1.sqlite"), "private memory db\n");
  await writeFile(join(real, "skills", "personal", "SKILL.md"), "PERSONAL_SKILL\n");
  await writeFile(join(real, "prompts", "personal.md"), "PERSONAL_PROMPT\n");
  await writeFile(join(real, "plugins", "personal", "plugin.md"), "PERSONAL_PLUGIN\n");
  await writeFile(join(real, "config.toml"), [
    'model = "approved"',
    'developer_instructions = "OPERATOR_CONFIG_INSTRUCTIONS"',
    'model_instructions_file = "/operator/model.md"',
    'experimental_instructions_file = "/operator/experimental.md"',
    "",
    "[projects.\"/tmp/example\"]",
    'trust_level = "trusted"',
    "",
  ].join("\n"));
  return { root, real, overlay };
}

describe("the private Codex home overlay", () => {
  it("links the login and thread store but never personal instructions, skills, prompts or plugins", async () => {
    const f = await homes();
    await prepareCodexHomeOverlay(f.real, f.overlay);
    expect(await readFile(join(f.overlay, "auth.json"), "utf8")).toBe("{}\n");
    expect(await readFile(join(f.overlay, "sessions", "rollout.jsonl"), "utf8")).toBe("{}\n");
    // config.toml is a sanitized copy, never a link to the operator's file.
    expect((await lstat(join(f.overlay, "config.toml"))).isSymbolicLink()).toBe(false);
    const config = await readFile(join(f.overlay, "config.toml"), "utf8");
    expect(config).toContain('model = "approved"');
    expect(config).toContain('trust_level = "trusted"');
    for (const denied of ["developer_instructions", "model_instructions_file", "experimental_instructions_file", "OPERATOR_CONFIG_INSTRUCTIONS"]) {
      expect(config).not.toContain(denied);
    }
    for (const blocked of ["AGENTS.md", "AGENTS.override.md", "memories", "memories_1.sqlite", "skills", "prompts", "plugins"]) {
      await expect(lstat(join(f.overlay, blocked))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect((await lstat(join(f.overlay, "auth.json"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(f.overlay, ".konteks-codex-overlay"), "utf8")).toBe("konteks-codex-home-overlay-v1\n");
    expect(await codexHomeBehindOverlay(f.overlay)).toBe(f.real);
  });

  // 11-29: v0.20.27 linked app-server-control to the operator's folder; the
  // signed Codex app-server refuses a non-directory there ("socket directory
  // path exists and is not a directory") and never started on any Mac.
  it("gives the overlay its own app-server-control folder, replacing an earlier link", async () => {
    const { real, overlay } = await homes();
    await mkdir(join(real, "app-server-control"), { recursive: true });
    await mkdir(overlay, { recursive: true });
    await symlink(join(real, "app-server-control"), join(overlay, "app-server-control"));
    await prepareCodexHomeOverlay(real, overlay);
    const control = await lstat(join(overlay, "app-server-control"));
    expect(control.isSymbolicLink()).toBe(false);
    expect(control.isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(control.mode & 0o777).toBe(0o700);
    // The operator's own folder is never touched.
    expect((await lstat(join(real, "app-server-control"))).isDirectory()).toBe(true);
  });

  it("strips a multi-line or array instruction value and keeps every other top-level key", () => {
    const sanitized = sanitizeCodexConfig([
      'developer_instructions = """',
      "OPERATOR_MULTILINE",
      '"""',
      'compact_prompt = ["one", "two"]',
      'model = "approved"',
      "",
      "[features]",
      "memories = false",
      "",
      '[plugins."personal"]',
      "enabled = true",
      "",
      "[marketplaces.personal]",
      'source = "/operator/home/.codex/.tmp/personal"',
      "",
      '[projects."/tmp/example"]',
      'trust_level = "trusted"',
      "",
    ].join("\n"));
    expect(sanitized).not.toContain("OPERATOR_MULTILINE");
    expect(sanitized).not.toContain("developer_instructions");
    expect(sanitized).not.toContain("compact_prompt");
    expect(sanitized).toContain('model = "approved"');
    expect(sanitized).toContain("[features]");
    expect(sanitized).toContain("memories = false");
    expect(sanitized).not.toContain("[plugins");
    expect(sanitized).not.toContain("[marketplaces");
    expect(sanitized).not.toContain("personal");
    expect(sanitized).toContain('[projects."/tmp/example"]');
  });

  it("strips quoted, dotted, inline and profile-scoped instruction keys", () => {
    const sanitized = sanitizeCodexConfig([
      'profile = "work"',
      '"model_instructions_file" = "/operator/quoted.md"',
      'profiles.work.experimental_instructions_file = "/operator/dotted.md"',
      'profiles = { work = { developer_instructions = "INLINE" } }',
      "[profiles.work]",
      'model = "approved"',
      'model_instructions_file = "/operator/profile.md"',
      'instructions = "PROFILE_INSTRUCTIONS"',
      '[skills.personal]',
      'path = "/operator/skill"',
      '["plugins"."personal"]',
      "enabled = true",
      "[features]",
      "memories = false",
      "",
    ].join("\n"));
    expect(sanitized).toContain('profile = "work"');
    expect(sanitized).toContain('model = "approved"');
    expect(sanitized).toContain("[features]");
    expect(sanitized).toContain("memories = false");
    for (const gone of ["quoted.md", "dotted.md", "INLINE", "profile.md", "PROFILE_INSTRUCTIONS", "[skills", "/operator/skill", "[plugins"]) {
      expect(sanitized).not.toContain(gone);
    }
    // An unparseable table header drops the whole operator config (minimal).
    expect(sanitizeCodexConfig('[broken\nmodel = "approved"')).toBe("");
  });

  it("picks up a new real entry, drops one that disappeared, and never deletes a connector-created store", async () => {
    const f = await homes();
    await prepareCodexHomeOverlay(f.real, f.overlay);
    await writeFile(join(f.real, "history.jsonl"), "one\n");
    await prepareCodexHomeOverlay(f.real, f.overlay);
    expect(await readFile(join(f.overlay, "history.jsonl"), "utf8")).toBe("one\n");
    await rm(join(f.real, "history.jsonl"));
    await prepareCodexHomeOverlay(f.real, f.overlay);
    await expect(lstat(join(f.overlay, "history.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(join(f.overlay, "connector-store"));
    await writeFile(join(f.overlay, "connector-store", "own.txt"), "kept\n");
    await prepareCodexHomeOverlay(f.real, f.overlay);
    expect(await readFile(join(f.overlay, "connector-store", "own.txt"), "utf8")).toBe("kept\n");
  });

  it("removes an instruction, skill or memory entry a session created in the overlay", async () => {
    const f = await homes();
    await prepareCodexHomeOverlay(f.real, f.overlay);
    await writeFile(join(f.overlay, "AGENTS.md"), "leaked\n");
    await mkdir(join(f.overlay, "memories"));
    await mkdir(join(f.overlay, "skills"));
    await prepareCodexHomeOverlay(f.real, f.overlay);
    for (const blocked of ["AGENTS.md", "memories", "skills"]) {
      await expect(lstat(join(f.overlay, blocked))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("picks up a replaced real auth.json after the operator signs out and in again", async () => {
    const f = await homes();
    await prepareCodexHomeOverlay(f.real, f.overlay);
    const overlayAuth = join(f.overlay, "auth.json");
    // Windows links the login as a hard link, so a sign-out and sign-in that
    // replaces the real file leaves the overlay on the old token.
    await rm(overlayAuth);
    await link(join(f.real, "auth.json"), overlayAuth);
    const replacement = join(f.root, "auth.json.new");
    await writeFile(replacement, '{"token":"fresh-sign-in"}\n');
    await rename(replacement, join(f.real, "auth.json"));
    await prepareCodexHomeOverlay(f.real, f.overlay);
    expect(await readFile(overlayAuth, "utf8")).toBe('{"token":"fresh-sign-in"}\n');
  });

  it("carries a sign-in Codex saved over the overlay's link into the shared profile", async () => {
    const f = await homes();
    await prepareCodexHomeOverlay(f.real, f.overlay);
    const overlayAuth = join(f.overlay, "auth.json");
    // Codex writes a new file and renames it into place, replacing the link.
    const staged = join(f.overlay, "auth.json.tmp");
    await writeFile(staged, '{"token":"organization-sign-in"}\n');
    await rename(staged, overlayAuth);
    const later = new Date(Date.now() + 60_000);
    await utimes(overlayAuth, later, later);
    expect((await lstat(overlayAuth)).isSymbolicLink()).toBe(false);

    await prepareCodexHomeOverlay(f.real, f.overlay);

    expect(await readFile(join(f.real, "auth.json"), "utf8")).toBe('{"token":"organization-sign-in"}\n');
    expect((await lstat(overlayAuth)).isSymbolicLink()).toBe(true);
    expect(await readFile(overlayAuth, "utf8")).toBe('{"token":"organization-sign-in"}\n');
    expect((await stat(join(f.real, "auth.json"))).mode & 0o777).toBe(0o600);
  });

  it("carries a sign-in the overlay holds when the shared profile has none yet", async () => {
    const f = await homes();
    await rm(join(f.real, "auth.json"));
    await prepareCodexHomeOverlay(f.real, f.overlay);
    const overlayAuth = join(f.overlay, "auth.json");
    await rm(overlayAuth);
    await writeFile(overlayAuth, '{"token":"first-sign-in"}\n');

    await prepareCodexHomeOverlay(f.real, f.overlay);

    expect(await readFile(join(f.real, "auth.json"), "utf8")).toBe('{"token":"first-sign-in"}\n');
    expect((await lstat(overlayAuth)).isSymbolicLink()).toBe(true);
  });

  it("keeps the profile a legacy record's runner already used when the environment names another", async () => {
    const f = await homes();
    await prepareCodexHomeOverlay(f.real, f.overlay);
    const other = join(f.root, "other-codex");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "auth.json"), "{\"other\":true}\n");
    await prepareCodexHomeOverlay(other, f.overlay, false);
    expect(await codexHomeBehindOverlay(f.overlay)).toBe(f.real);
    expect(await readFile(join(f.overlay, "auth.json"), "utf8")).toBe("{}\n");
    // A record that names its profile is authoritative and may rebind.
    await prepareCodexHomeOverlay(other, f.overlay);
    expect(await codexHomeBehindOverlay(f.overlay)).toBe(other);
    expect(await readFile(join(f.overlay, "auth.json"), "utf8")).toBe("{\"other\":true}\n");
  });

  it("points a not-yet-signed-in profile's auth at the real path and refuses a non-directory overlay", async () => {
    const f = await homes();
    await rm(join(f.real, "auth.json"));
    await prepareCodexHomeOverlay(f.real, f.overlay);
    expect((await lstat(join(f.overlay, "auth.json"))).isSymbolicLink()).toBe(true);
    const file = join(f.root, "not-a-directory");
    await writeFile(file, "x");
    await expect(prepareCodexHomeOverlay(f.real, file)).rejects.toMatchObject({ diagnostic: "codex_home_overlay_unavailable" });
    await rm(f.overlay, { recursive: true, force: true });
    await symlink(join(f.root, "elsewhere"), f.overlay, "dir");
    await expect(prepareCodexHomeOverlay(f.real, f.overlay)).rejects.toMatchObject({ diagnostic: "codex_home_overlay_unavailable" });
  });
});
