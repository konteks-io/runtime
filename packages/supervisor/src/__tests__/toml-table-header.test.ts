import { describe, expect, it } from "vitest";
import { tableHeaderContent } from "../native/toml-table-header.js";

/** The expression the scanner replaces, kept as the reference behaviour. */
const ORIGINAL = /^\s*\[\[?\s*(.+?)\s*\]\]?\s*(?:#.*)?$/;

describe("tableHeaderContent", () => {
  it.each([
    "[profiles.work]",
    "  [[ mcp_servers.x ]]  # comment",
    "[ ]",
    "[[]]",
    "[a]]",
    "[[a] # x]",
    '["a.b".c]',
    "[a] trailing",
    "[a\n]",
    "[\n a]",
    "key = 1",
    "[a]\r",
    "[a] #\nb",
  ])("matches the regular expression on %j", (line) => {
    expect(tableHeaderContent(line)).toBe(ORIGINAL.exec(line)?.[1]);
  });

  it("stays fast on a header that never closes", () => {
    const started = performance.now();
    for (const line of [
      `[${" ".repeat(200_000)}x`,
      `[x${" ".repeat(200_000)}y`,
      `[[${" ]".repeat(100_000)}x`,
    ]) {
      expect(tableHeaderContent(line)).toBeUndefined();
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
