import { createHash } from "node:crypto";
import { konteksPrefixedName } from "./konteks-session-prefix.mjs";

// Build-time compatibility change only. Never mutate an installed signed artifact.
// Reuse upstream's history conversion; do not reconstruct or read local files.
// It admits an integration task's own server, switches every other configured
// MCP server off, shows a direct session's own title behind the [konteks]
// prefix, and refuses to start a thread whose CODEX_HOME still exposes the
// operator's AGENTS.md, AGENTS.override.md or memories. The connector points
// Codex at a private home overlay that omits those files; this guard fails
// closed if that overlay is ever bypassed.
export const codexAcpLiveUserPatch = {
  id: "konteks-codex-acp-live-user-v13",
  package: "@agentclientprotocol/codex-acp",
  version: "1.10.0",
  upstreamSha256: "4602784c5896fbf05a7d89b09655bacc768d0bf281e0d03a10333ff81da45268",
};

// Konteks titles start "[konteks]" (legacy) or "[konteks/<system>/<kind>]".
export const konteksTitlePrefixCheck = String.raw`/^\[konteks[\]\/]/`;

// A terminal app-server turn is the authority for tool item outcomes. One live
// turn reached Assistant without a completion for a provider-completed tool;
// the loss stage is not yet proven. Reconcile only items whose start reached
// ACP but whose terminal update did not, preserving genuine failed statuses.
export function missingCodexToolTerminals(turn, openToolIds) {
  if (!turn || !Array.isArray(turn.items) || !(openToolIds instanceof Set)) return [];
  const toolTypes = new Set(["mcpToolCall", "dynamicToolCall"]);
  const terminalStatuses = new Set(["completed", "failed", "declined", "interrupted"]);
  return turn.items.filter(
    (item) =>
      item &&
      typeof item.id === "string" &&
      openToolIds.has(item.id) &&
      toolTypes.has(item.type) &&
      terminalStatuses.has(item.status),
  );
}

export async function reconcileCodexToolTerminals(turn, openByTurn, emit) {
  if (!turn || typeof turn.id !== "string" || !(openByTurn instanceof Map)) return;
  const open = openByTurn.get(turn.id);
  if (!(open instanceof Set)) return;
  for (const item of missingCodexToolTerminals(turn, open)) {
    await emit(item, turn.id);
  }
}

// A Konteks thread runs only the MCP servers Konteks gave it.
// codex-acp keeps the person's configured servers (user and trusted project
// layers) and adds the ACP ones; this turns each configured server off for
// the thread (`mcp_servers.<name>.enabled = false`, deep-merged per thread;
// measured against the pinned Codex 0.153.4: the server is never started).
// `admittedNames` are the servers an integration task's binding admits
// (`konteksAdmittedMcpServerNames`).
export function konteksCodexMcpServers(existingNames, requestedNames, admittedNames) {
  const conflict = requestedNames.find((name) => existingNames.has(name));
  if (conflict !== undefined) {
    throw new Error("A personal Codex MCP server uses a name this Konteks session needs for its own; rename it in your Codex config.");
  }
  const keep = new Set([...requestedNames, ...admittedNames]);
  return Object.fromEntries(
    [...existingNames].filter((name) => !keep.has(name)).sort().map((name) => [name, { enabled: false }]),
  );
}

// The one personal server an integration task's
// binding admits, read ONLY from that task's own session/new
// (`_meta.konteksIntegration`, version 1, at most 8 bounded names). Any other
// shape admits nothing; resume, load and fork never carry an admission.
export function konteksAdmittedMcpServerNames(meta) {
  const integrationOf = (value) => {
    const integration = value && typeof value === "object" ? value.konteksIntegration : undefined;
    return integration && typeof integration === "object" && integration.version === 1 ? integration : undefined;
  };
  const validName = (name) => typeof name === "string" && name.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
  const integration = integrationOf(meta);
  if (!integration) return [];
  const names = integration.admittedMcpServerNames;
  if (!Array.isArray(names) || names.length > 8 || !names.every(validName)) return [];
  return [...names];
}

export function konteksRepositoryConfig(config, meta) {
  const policy = meta?.konteksRepository;
  if (policy?.version !== 1 || policy.managed !== true) return config;
  return { ...config, "shell_environment_policy.set.HUSKY": "0" };
}

// A Konteks thread must not load the operator's own instructions or memories.
// Codex reads `$CODEX_HOME/AGENTS.md` and `AGENTS.override.md` into
// `Config.user_instructions` independently of project-document discovery;
// `project_doc_max_bytes: 0` skips project docs but still returns those user
// instructions (measured against the installed Codex CLI). The connector
// therefore gives Codex a private CODEX_HOME overlay that links the official
// login and thread store but not those files or the operator's memories
// (supervisor `native/codex-home-overlay.ts`). This guard fails the thread
// closed unless the effective home is exactly that marked overlay, so a
// regression cannot silently load the operator's personal instructions.
export function konteksCodexHomeGuard(env = process.env) {
  if (typeof env.CODEX_HOME !== "string" || env.CODEX_HOME.length === 0) return;
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  if (!fs.existsSync(path.join(env.CODEX_HOME, ".konteks-codex-overlay"))) {
    throw new Error(
      "Konteks refuses to start Codex from a CODEX_HOME that is not its private home overlay. Restart the connector so its private Codex home is used.",
    );
  }
  const exposed = konteksCodexInstructionEntries(env.CODEX_HOME);
  if (exposed.length === 0) return;
  throw new Error(
    `Konteks refuses to start Codex with personal instructions in its CODEX_HOME (${exposed.join(", ")}). Restart the connector so its private Codex home is used.`,
  );
}

export function konteksCodexInstructionEntries(home) {
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  return ["AGENTS.md", "AGENTS.override.md"].filter(name => fs.existsSync(path.join(home, name)));
}

// Codex's project-document walk is not bounded by the working copy when it is
// not a Git repository: it reads a parent or grandparent `AGENTS.md` too
// (measured against the installed Codex CLI). Zero stops that walk, including
// nested working-copy files; the working copy's own root file is then carried
// explicitly. `developer_instructions` is always set, empty when the working
// copy has none, so an operator value from config.toml cannot survive. That
// replaces an operator's value for this thread, which is intentional.
export function konteksCodexThreadScope(projectPath) {
  return { project_doc_max_bytes: 0, developer_instructions: konteksWorkingCopyInstructions(projectPath) };
}

// The working copy's own AGENTS.md: a regular file whose real path stays
// inside the working copy. A link out, a folder or a book is no instructions.
export function konteksWorkingCopyInstructions(projectPath) {
  const regularFileInside = (fs, path, root, file) => {
    const inside = path.relative(root, file);
    if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside)) return false;
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.nlink === 1 && stat.size <= 32768;
  };
  if (typeof projectPath !== "string" || projectPath.length === 0) return "";
  try {
    const fs = process.getBuiltinModule("node:fs");
    const path = process.getBuiltinModule("node:path");
    const root = fs.realpathSync(projectPath);
    const file = fs.realpathSync(path.join(root, "AGENTS.md"));
    return regularFileInside(fs, path, root, file) ? fs.readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
}

export function patchCodexAcpLiveUsers(source, version) {
  if (
    version !== codexAcpLiveUserPatch.version ||
    createHash("sha256").update(source).digest("hex") !== codexAcpLiveUserPatch.upstreamSha256
  ) {
    throw new Error(
      "Codex ACP live-user compatibility change requires review of this upstream artifact",
    );
  }
  const replaceOnce = (before, after) => {
    if (source.split(before).length !== 2)
      throw new Error("Codex ACP compatibility anchor is not unique");
    source = source.replace(before, after);
  };
  replaceOnce(
    "    currentValue: currentBaseModelId,\n    options\n  };\n}\nfunction createReasoningEffortConfigOption",
    `    currentValue: currentBaseModelId,
    options,
    _meta: { konteksModelOffer: {
      source: "codex-model-list.v1",
      offeredValues: availableModels.map(model => model.id),
      defaultValue: availableModels.filter(model => model.isDefault === true).length === 1 ?
        availableModels.find(model => model.isDefault === true).id : null
    } }
  };
}
function createReasoningEffortConfigOption`,
  );
  replaceOnce(
    '    codex = process.platform === "win32" ? spawn(`"${codexPath}" app-server`, { shell: true, env: spawnEnv }) : spawn(codexPath, ["app-server"], { env: spawnEnv });',
    '    codex = process.platform === "win32" ? spawn(`"${codexPath}" app-server`, { shell: true, env: spawnEnv, windowsHide: true }) : spawn(codexPath, ["app-server"], { env: spawnEnv });',
  );
  replaceOnce(
    "var CodexEventHandler = class _CodexEventHandler {",
    `${konteksRepositoryConfig.toString()}\n${konteksCodexHomeGuard.toString()}\n${konteksCodexInstructionEntries.toString()}\n${konteksCodexThreadScope.toString()}\n${konteksWorkingCopyInstructions.toString()}\n${missingCodexToolTerminals.toString()}\n${reconcileCodexToolTerminals.toString()}\n${konteksCodexMcpServers.toString()}\n${konteksAdmittedMcpServerNames.toString()}\n${konteksPrefixedName.toString()}\nvar CodexEventHandler = class _CodexEventHandler {`,
  );
  replaceOnce(
    "      config: await this.createSessionConfig(request.cwd, additionalDirectories, request.mcpServers),\n      modelProvider: this.getModelProvider(),",
    "      config: await this.createSessionConfig(request.cwd, additionalDirectories, request.mcpServers, konteksAdmittedMcpServerNames(request._meta)),\n      modelProvider: this.getModelProvider(),",
  );
  replaceOnce(
    `  async createSessionConfig(projectPath, additionalDirectories, mcpServers) {`,
    `  async createSessionConfig(projectPath, additionalDirectories, mcpServers, admittedMcpServerNames = []) {
    konteksCodexHomeGuard();`,
  );
  replaceOnce(
    `    if (mcpServers.length === 0) {
      return configWithWorkspaceRoots;
    }
    const requestedServers = mcpServers.map((mcp) => ({
      name: sanitizeMcpServerName(mcp.name),
      server: mcp
    }));
    let serversToConfigure = requestedServers;
    if (shouldDeduplicateMcpConflicts()) {
      const existingNames = await this.getConfigMcpServerNames(projectPath);
      serversToConfigure = requestedServers.filter((mcp) => !existingNames.has(mcp.name));
    }
    if (serversToConfigure.length === 0) {
      return configWithWorkspaceRoots;
    }
    return {
      ...configWithWorkspaceRoots,
      "mcp_servers": Object.fromEntries(serversToConfigure.map((mcp) => [mcp.name, this.createMcpSeverConfig(mcp.server)]))
    };`,
    `    const requestedServers = mcpServers.map((mcp) => ({
      name: sanitizeMcpServerName(mcp.name),
      server: mcp
    }));
    const existingMcpServerNames = await this.getConfigMcpServerNames(projectPath);
    const disabledMcpServers = konteksCodexMcpServers(existingMcpServerNames, requestedServers.map((mcp) => mcp.name), admittedMcpServerNames.map(sanitizeMcpServerName));
    if (requestedServers.length === 0 && Object.keys(disabledMcpServers).length === 0) {
      return { ...configWithWorkspaceRoots, ...konteksCodexThreadScope(projectPath) };
    }
    return {
      ...configWithWorkspaceRoots,
      ...konteksCodexThreadScope(projectPath),
      "mcp_servers": {
        ...disabledMcpServers,
        ...Object.fromEntries(requestedServers.map((mcp) => [mcp.name, this.createMcpSeverConfig(mcp.server)]))
      }
    };`,
  );
  replaceOnce(
    "  terminalCommandOutputIds = /* @__PURE__ */ new Set();\n  agentMessagePhases = /* @__PURE__ */ new Map();",
    "  terminalCommandOutputIds = /* @__PURE__ */ new Set();\n  konteksOpenToolIdsByTurn = /* @__PURE__ */ new Map();\n  konteksTerminalToolIds = /* @__PURE__ */ new Set();\n  agentMessagePhases = /* @__PURE__ */ new Map();",
  );
  replaceOnce(
    "  async handleNotification(notification) {\n    await this.flushPendingErrors();",
    `  async handleNotification(notification) {
    if (this.nativeUserMessageUpdates && notification.method === "item/completed" &&
        notification.params?.threadId === this.sessionState.sessionId &&
        typeof notification.params?.turnId === "string" &&
        typeof notification.params?.item?.id === "string" &&
        this.konteksTerminalToolIds.has(notification.params.turnId + ":" + notification.params.item.id)) return;
    await this.flushPendingErrors();`,
  );
  replaceOnce(
    '    const [sessionId, modelState, modeState] = await this.getOrCreateSession(params);\n    logger.log("New session created", {',
    `    const [sessionId, modelState, modeState] = await this.getOrCreateSession(params);
    const konteksSession = params._meta?.konteksSession;
    if (konteksSession?.version === 1 && typeof konteksSession.title === "string" && ${konteksTitlePrefixCheck}.test(konteksSession.title) && konteksSession.title.length <= 160 && !/[\\p{Cc}\\p{Cf}]/u.test(konteksSession.title)) {
      await this.runWithProcessCheck(() => this.codexAcpClient.renameSession(sessionId, konteksSession.title));
      const state = this.getSessionState(sessionId);
      state.sessionTitle = konteksSession.title;
      state.sessionTitleSource = "explicit";
      state.titleGen?.markExistingTitle();
    } else if (konteksSession?.version === 1 && konteksSession.prefix === "[konteks]") {
      // A direct session: Codex titles it itself; the name gets only the prefix.
      const titleGen = this.getSessionState(sessionId).titleGen;
      if (titleGen) titleGen.konteksPrefix = konteksSession.prefix;
    }
    logger.log("New session created", {`,
  );
  replaceOnce(
    "  ), onAccountUpdated) {\n    this.onAccountUpdated = onAccountUpdated;",
    "  ), onAccountUpdated, nativeUserMessageUpdates) {\n    this.nativeUserMessageUpdates = nativeUserMessageUpdates;\n    this.onAccountUpdated = onAccountUpdated;",
  );
  replaceOnce(
    "        (accountUpdated) => this.handleAccountUpdated(accountUpdated)\n      );",
    "        (accountUpdated) => this.handleAccountUpdated(accountUpdated),\n        process.env.KONTEKS_NATIVE_CODEX_SOCKET ? (item) => this.createUserMessageUpdates(item) : undefined\n      );",
  );
  replaceOnce(
    "    if (updateEvent) {\n      await this.session.update(updateEvent, this.subagents.notificationSessionId(notification));",
    `    if (updateEvent) {
      if (this.nativeUserMessageUpdates && updateEvent.sessionUpdate === "agent_message_chunk" && typeof notification.params?.turnId === "string" && typeof notification.params?.itemId === "string") {
        updateEvent = { ...updateEvent, _meta: { ...updateEvent._meta, konteksNativeObservation: {
          version: 1, origin: "unclassified", turnId: notification.params.turnId, itemId: notification.params.itemId
        } } };
      }
      await this.session.update(updateEvent, this.subagents.notificationSessionId(notification));
      if (this.nativeUserMessageUpdates &&
          notification.params?.threadId === this.sessionState.sessionId &&
          typeof notification.params?.turnId === "string" &&
          (notification.params?.item?.type === "mcpToolCall" || notification.params?.item?.type === "dynamicToolCall") &&
          typeof notification.params.item.id === "string") {
        const turnId = notification.params.turnId;
        const itemId = notification.params.item.id;
        if (notification.method === "item/started" && updateEvent.status === "in_progress") {
          const open = this.konteksOpenToolIdsByTurn.get(turnId) ?? new Set();
          open.add(itemId);
          this.konteksOpenToolIdsByTurn.set(turnId, open);
        }
        if (notification.method === "item/completed" &&
            (updateEvent.status === "completed" || updateEvent.status === "failed")) {
          this.konteksOpenToolIdsByTurn.get(turnId)?.delete(itemId);
          this.konteksTerminalToolIds.add(turnId + ":" + itemId);
        }
      }`,
  );
  replaceOnce(
    "  async waitForNativeSubagentSession(childThreadId) {",
    `  async reconcileMissingToolTerminals(turn) {
    if (!this.nativeUserMessageUpdates) return;
    await reconcileCodexToolTerminals(turn, this.konteksOpenToolIdsByTurn, async (item, turnId) => {
      await this.handleNotification({ method: "item/completed", params: {
        threadId: this.sessionState.sessionId, turnId, item
      } });
      logger.log("Konteks Codex tool terminal reconciled", {
        threadId: this.sessionState.sessionId, turnId, itemId: item.id, status: item.status
      });
    });
  }
  async waitForNativeSubagentSession(childThreadId) {`,
  );
  replaceOnce(
    '      await this.codexAcpClient.waitForSessionNotifications(params.sessionId);\n      if (turnCompleted.turn.status === "completed") {',
    `      await this.codexAcpClient.waitForSessionNotifications(params.sessionId);
      if (process.env.KONTEKS_NATIVE_CODEX_SOCKET &&
          eventHandler.konteksOpenToolIdsByTurn.get(turnCompleted.turn.id)?.size > 0) {
        await eventHandler.reconcileMissingToolTerminals(turnCompleted.turn);
        if (eventHandler.konteksOpenToolIdsByTurn.get(turnCompleted.turn.id)?.size > 0) {
          const history = await this.codexAcpClient.readSessionThread(params.sessionId);
          const authoritativeTurn = history?.turns?.find(turn => turn.id === turnCompleted.turn.id);
          if (authoritativeTurn) await eventHandler.reconcileMissingToolTerminals(authoritativeTurn);
          if (eventHandler.konteksOpenToolIdsByTurn.get(turnCompleted.turn.id)?.size > 0) {
            logger.log("Konteks Codex tool terminal unconfirmed", {
              threadId: params.sessionId, turnId: turnCompleted.turn.id,
              itemIds: [...eventHandler.konteksOpenToolIdsByTurn.get(turnCompleted.turn.id)].slice(0, 16)
            });
          }
        }
      }
      if (turnCompleted.turn.status === "completed") {`,
  );
  replaceOnce(
    '      case "item/completed":\n        this.completeRetryIncidentOnTurnProgress();\n        return await this.completeItemEvent(notification.params);',
    `      case "item/completed":
        this.completeRetryIncidentOnTurnProgress();
        if (notification.params.item.type === "userMessage" && this.nativeUserMessageUpdates) {
          for (const update of this.nativeUserMessageUpdates(notification.params.item)) {
            await this.session.update({
              ...update,
              _meta: {
                ...update._meta,
                konteksNativeObservation: {
                  version: 1,
                  origin: notification.params.item.konteksInputSource === "connector" ? "connector" : "unclassified",
                  turnId: notification.params.turnId,
                  itemId: notification.params.item.id,
                  clientUserMessageId: notification.params.item.clientId ?? null
                }
              }
            }, this.subagents.notificationSessionId(notification));
          }
          return null;
        }
        return await this.completeItemEvent(notification.params);`,
  );
  // Codex's own title for a direct session, behind "[konteks] ". The title
  // model's failure falls back to the first message, so the thread is still
  // recognisable; a name someone set meanwhile is never replaced.
  replaceOnce(
    "    this.generated = true;\n    this.generateAndPersist(userPromptText).catch(() => {\n    });",
    "    this.generated = true;\n    (this.konteksPrefix ? this.konteksNameThread(userPromptText) : this.generateAndPersist(userPromptText)).catch(() => {\n    });",
  );
  replaceOnce(
    "  async generateAndPersist(userPromptText) {\n",
    `  async konteksNameThread(userPromptText) {
    let title = null;
    try {
      title = await this.generateAndPersist(userPromptText);
    } catch {
    }
    const name = title ? konteksPrefixedName(this.konteksPrefix, title) : konteksPrefixedName(this.konteksPrefix, userPromptText, 80);
    if (!name || this.getSessionTitleSource() === "explicit") return;
    await this.client.threadSetName({
      threadId: this.mainThreadId,
      name
    });
  }
  async generateAndPersist(userPromptText) {
`,
  );
  replaceOnce(
    "    const title = extractTitle(turnResult.turn);\n    if (!title) return;",
    "    const title = extractTitle(turnResult.turn);\n    if (this.konteksPrefix) return title;\n    if (!title) return;",
  );
  const resumedConfig = "config: await this.createSessionConfig(request.cwd, additionalDirectories, request.mcpServers ?? []),";
  if (source.split(resumedConfig).length !== 3) throw new Error("Codex repository policy resume anchors changed");
  source = source.replaceAll(resumedConfig,
    "config: konteksRepositoryConfig(await this.createSessionConfig(request.cwd, additionalDirectories, request.mcpServers ?? []), request._meta),");
  replaceOnce("config: await this.createSessionConfig(request.cwd, additionalDirectories, request.mcpServers, konteksAdmittedMcpServerNames(request._meta)),",
    "config: konteksRepositoryConfig(await this.createSessionConfig(request.cwd, additionalDirectories, request.mcpServers, konteksAdmittedMcpServerNames(request._meta)), request._meta),");
  return {
    source,
    provenance: {
      ...codexAcpLiveUserPatch,
      patchedSha256: createHash("sha256").update(source).digest("hex"),
    },
  };
}
