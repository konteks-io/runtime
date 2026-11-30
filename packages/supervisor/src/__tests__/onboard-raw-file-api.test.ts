import { describe, expect, it, vi } from "vitest";
import { gitOk } from "../onboard/git.js";
import { RawFileApi } from "../onboard/raw-file-api.js";

describe("Azure DevOps discovery file reads", () => {
  it.each([
    ["https://dev.azure.com/org/Project%20Name/_git/web", "/org/Project%20Name"],
    ["https://org.visualstudio.com/Project%20Name/_git/web", "/Project%20Name"],
    ["https://tfs.example.com/tfs/Collection/Project%20Name/_git/web", "/tfs/Collection/Project%20Name"],
  ])("uses the repository-scoped Items API for %s", async (url, prefix) => {
    const credential = vi.fn(async () => gitOk({ username: "user", password: "fixture" }));
    const fetchFn = vi.fn(async (_target: string | URL) => new Response("# Web"));
    const api = new RawFileApi({ git: { credential }, fetchFn });
    const result = await api.read({
      provider: "azure-devops",
      url,
      repoOwner: "Project Name",
      repoName: "web",
      ref: "refs/heads/release/main",
      path: "docs/README.md",
    });
    expect(credential).toHaveBeenCalledWith(url);
    expect(fetchFn).toHaveBeenCalledOnce();
    const item = new URL(fetchFn.mock.calls[0]![0]);
    expect(item.origin).toBe(new URL(url).origin);
    expect(item.pathname).toBe(`${prefix}/_apis/git/repositories/web/items`);
    expect(item.searchParams.get("path")).toBe("/docs/README.md");
    expect(item.searchParams.get("versionDescriptor.version")).toBe("release/main");
    expect(item.searchParams.get("versionDescriptor.versionType")).toBe("branch");
    expect(item.searchParams.get("download")).toBe("true");
    expect(result).toEqual(gitOk(Buffer.from("# Web")));
  });
});
