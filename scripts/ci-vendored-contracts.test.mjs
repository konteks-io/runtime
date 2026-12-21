import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("declares every vendored contract at the root before workspace version resolution", () => {
  const root = mkdtempSync(join(tmpdir(), "runtime-vendored-contracts-"));
  const write = (path, data) => writeFileSync(join(root, path), JSON.stringify(data));
  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "vendor"));
    mkdirSync(join(root, "packages", "common"), { recursive: true });
    copyFileSync(
      new URL("./ci-vendored-contracts.mjs", import.meta.url),
      join(root, "scripts", "ci-vendored-contracts.mjs"),
    );
    write("package.json", {
      dependencies: { "@konteks/agent-core": "file:../packages/agent-core", zod: "^4.0.0" },
      konteksContracts: {
        "@konteks/agent-core": "7.36.0",
        "@konteks/backstage-plugin-common": "7.36.0",
      },
    });
    write("packages/common/package.json", {
      dependencies: {
        "@konteks/backstage-plugin-common": "file:../../../packages/backstage-plugin-common",
      },
    });
    for (const name of ["agent-core", "backstage-plugin-common"]) {
      writeFileSync(join(root, "vendor", `konteks-${name}-7.36.0.tgz`), "existence fixture only");
    }
    const run = () =>
      execFileSync(process.execPath, ["scripts/ci-vendored-contracts.mjs", "--yes"], { cwd: root });
    run();
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    assert.equal(
      manifest.dependencies["@konteks/backstage-plugin-common"],
      "file:vendor/konteks-backstage-plugin-common-7.36.0.tgz",
    );
    assert.equal(
      manifest.dependencies["@konteks/agent-core"],
      "file:vendor/konteks-agent-core-7.36.0.tgz",
    );
    assert.equal(manifest.dependencies.zod, "^4.0.0");
    const workspace = JSON.parse(readFileSync(join(root, "packages/common/package.json"), "utf8"));
    assert.equal(workspace.dependencies["@konteks/backstage-plugin-common"], "7.36.0");
    assert.match(run().toString(), /already vendored; nothing changed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
