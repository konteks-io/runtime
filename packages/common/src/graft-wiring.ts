/**
 * Graft wiring in a delivery worktree rewrites some tracked files (its hooks
 * in `.claude/settings.json`, its section of `AGENTS.md`). The launcher
 * records the blob it left in each, in this file beside the worktree's own
 * index, so delivery capture can tell the wiring's bytes from the agent's.
 */
export const GRAFT_WIRED_FILES = "konteks-graft-wired-files.json";

const OBJECT_ID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;

/** Each recorded path and the object the wiring wrote there; anything unreadable is no record. */
export function parseGraftWiredFiles(text: string): Record<string, string> {
  try {
    const parsed = JSON.parse(text) as { version?: unknown; files?: unknown };
    if (parsed.version !== 1 || !parsed.files || typeof parsed.files !== "object") return {};
    return Object.fromEntries(Object.entries(parsed.files as Record<string, unknown>)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string" && OBJECT_ID.test(entry[1])));
  } catch {
    return {};
  }
}

export function formatGraftWiredFiles(files: Record<string, string>): string {
  return `${JSON.stringify({ version: 1, files })}\n`;
}
