import { describe, expect, it, vi } from "vitest";
import { gitOk } from "../onboard/git.js";
import { RawFileApi } from "../onboard/raw-file-api.js";

const request = {
  provider: "azure-devops",
  url: "https://dev.azure.com/acme/My%20Project/_git/orders",
  repoOwner: "acme",
  repoName: "orders",
  ref: "refs/heads/release/current",
  path: "services/orders/package.json",
};

describe("Azure DevOps discovery file reads", () => {
  it.each([
    [request.url, "/acme/My%20Project"],
    ["https://acme.visualstudio.com/My%20Project/_git/orders", "/My%20Project"],
    ["https://ado.example/tfs/Collection/Project/_git/orders.git", "/tfs/Collection/Project"],
  ])("downloads raw bytes from the repository Items endpoint for %s", async (url, projectPath) => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"name":"orders"}'));
    const credential = vi.fn(async () => gitOk({ username: "user", password: "pat" }));
    const api = new RawFileApi({ git: { credential }, fetchFn });

    expect(await api.read({ ...request, url })).toEqual(gitOk(Buffer.from('{"name":"orders"}')));
    expect(credential).toHaveBeenCalledWith(url);
    const [endpoint, options] = fetchFn.mock.calls[0]!;
    const items = new URL(String(endpoint));
    expect(items.origin).toBe(new URL(url).origin);
    expect(items.pathname).toBe(`${projectPath}/_apis/git/repositories/orders/items`);
    expect(Object.fromEntries(items.searchParams)).toEqual({
      path: "/services/orders/package.json",
      "versionDescriptor.version": "release/current",
      "versionDescriptor.versionType": "branch",
      download: "true",
      "api-version": "7.0",
    });
    expect(options?.headers).toEqual({ accept: "application/octet-stream", authorization: "Basic dXNlcjpwYXQ=" });
  });

  it("retries an authentication challenge with Bearer credentials", async () => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response("manifest"));
    const api = new RawFileApi({
      git: { credential: async () => gitOk({ username: "user", password: "oauth-token" }) },
      fetchFn,
    });

    expect(await api.read(request)).toEqual(gitOk(Buffer.from("manifest")));
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[1]?.[1]?.headers).toMatchObject({ authorization: "Bearer oauth-token" });
  });
});
