import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Buffer } from "node:buffer";
import process from "node:process";
import console from "node:console";
import { setTimeout } from "node:timers";
import {
  dshMemoryModule,
  renderDshMemoryPatch,
} from "../packages/agent-runner/dist/bridge/dsh-memory-profile.js";
// Explicit native-provider boundary proof. Uses only a loopback endpoint and disposable credentials.
const root = await mkdtemp(join(tmpdir(), "konteks-memory-wire-"));
const modulePath = join(root, "memory.mjs"),
  evidence = join(root, "evidence.jsonl"),
  patch = join(root, "memory.patch.yml");
const rendered =
  '{"policy":"engineering-memory-v1","instructions":[{"key":"workspace","scope":"workspace","instruction":"WORKSPACE_TEST {{literal}}"},{"key":"system","scope":"system","instruction":"SYSTEM_TEST"}]}';
const digest = (x) => createHash("sha256").update(x).digest("hex");
const memory = {
  memoryPolicyVersion: 1,
  approvalSnapshotId: randomUUID(),
  revisionDigest: digest("revision"),
  renderedDigest: digest(rendered),
  renderedBytes: Buffer.byteLength(rendered),
  rendered,
  eligibility: "engineering_implementation",
  systemId: "fixture",
  boundTokenEstimate: 40,
};
const observed = [];
async function requestBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    return JSON.parse(Buffer.concat(chunks));
  } catch {
    return {};
  }
}
function providerSystemText(body) {
  const roleText =
    typeof body.system === "string"
      ? body.system
      : Array.isArray(body.system)
        ? body.system.map((x) => x.text ?? "").join("")
        : "";
  const roles = (body.messages ?? [])
    .filter((m) => m.role === "system")
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : (m.content ?? []).map((x) => x.text ?? "").join(""),
    );
  return roleText || roles.at(-1) || "";
}
const server = createServer(async (req, res) => {
  const body = await requestBody(req);
  if (req.method !== "POST") {
    res.writeHead(404);
    res.end();
    return;
  }
  const effective = providerSystemText(body);
  const user = JSON.stringify((body.messages ?? []).filter((m) => m.role === "user"));
  observed.push({
    path: req.url,
    systemHasExactMemory: effective.includes(rendered),
    hasBase: effective.includes("You are"),
    userHasMemory: user.includes("WORKSPACE_TEST"),
    systemDigest: digest(effective),
  });
  const events = [
    {
      type: "message_start",
      message: {
        id: "fixture-model-response",
        type: "message",
        role: "assistant",
        content: [],
        model: body.model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Fixture implementation complete." },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 4 },
    },
    { type: "message_stop" },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
});
let child;
try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  await writeFile(modulePath, dshMemoryModule(), { mode: 0o600 });
  await writeFile(
    patch,
    renderDshMemoryPatch(modulePath, evidence, memory) +
      `\n- id: llm-deepseek\n  config:\n    baseURL: ${JSON.stringify(endpoint)}\n    apiKeyEnv: DSH_TEST_KEY\n- id: llm-deepseek-account\n  disabled: true\n- id: deepseek-account\n  disabled: true\n`,
    { mode: 0o600 },
  );
  await mkdir(join(root, "home"));
  const binary = process.env.KONTEKS_DSH_TEST_BIN || "dsh";
  const environment = {
    PATH: process.env.PATH,
    HOME: join(root, "home"),
    DSH_HOME: join(root, "home"),
    LANG: "C.UTF-8",
    DSH_TEST_KEY: "fixture-local-only-key",
  };
  const version = spawnSync(binary, ["--version"], {
    env: environment,
    encoding: "utf8",
    timeout: 5000,
  });
  if (version.status !== 0 || version.stdout.trim() !== "0.1.7-rc.2")
    throw Error("Memory wire test requires reviewed DSH 0.1.7-rc.2");
  child = spawn(
    binary,
    ["--profile", "konteks-memory-proof", "--from-default-profile", "acp", "--patch", patch],
    { cwd: root, env: environment, stdio: ["pipe", "pipe", "pipe"] },
  );
  const replies = new Map();
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) replies.set(msg.id, msg);
      } catch {
        continue;
      }
    }
  });
  child.stderr.resume();
  async function waitForReply(id) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !replies.has(id) && child.exitCode === null)
      await new Promise((r) => setTimeout(r, 50));
    return replies.get(id);
  }
  async function rpc(id, method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const reply = await waitForReply(id);
    if (!reply?.result) throw Error(`${method} refused: ${reply?.error?.message ?? "timeout"}`);
    return reply.result;
  }
  await rpc(1, "initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "memory-wire-local-test", version: "1.0" },
  });
  const session = await rpc(2, "session/new", { cwd: root, mcpServers: [] });
  await rpc(3, "session/prompt", {
    sessionId: session.sessionId,
    prompt: [{ type: "text", text: "Return one sentence; do not use tools." }],
  });
  const rows = await readFile(evidence, "utf8").then((text) =>
    text.split("\n").filter(Boolean).map(JSON.parse),
  );
  const matched = observed.find(
    (row) => row.systemHasExactMemory && row.hasBase && !row.userHasMemory,
  );
  const providerEvidence = rows.find(
    (row) =>
      row.event === "provider_system_instruction" &&
      row.renderedDigest === memory.renderedDigest &&
      row.systemDigest === matched?.systemDigest &&
      row.sessionId === session.sessionId,
  );
  console.log(
    JSON.stringify({
      nativePromptCompleted: true,
      providerRequests: observed.length,
      systemRoleExact: !!matched,
      matchingProviderBoundaryEvidence: !!providerEvidence,
      providerSessionMatches: !!providerEvidence,
      observed,
    }),
  );
  if (!matched || !providerEvidence) process.exitCode = 1;
} catch (error) {
  console.log(
    JSON.stringify({ error: error.message, providerRequests: observed.length, observed }),
  );
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await new Promise((r) => {
      child.once("exit", r);
      setTimeout(r, 700).unref();
    });
  }
  server.close();
  await rm(root, { recursive: true, force: true });
}
