import type { AgentLoginGcp, AgentLoginOptionId, ConnectedAgentView,
  DirectModelSelection,
  DirectModelSelectionPolicy, EngineeringMemoryApplication, RemoteAssignmentMemoryReadResult,
  RemoteSessionLabel, RetainedProcessOwner,
} from "@konteks/remote-common";

/** Which sign-in to start or remove, for an agent with several (OpenCode, Antigravity). */
export interface RunnerLoginRequest {
  provider?: string;
  method?: string;
  loginOption?: AgentLoginOptionId;
  reuse?: boolean;
  /** Gemini Enterprise's Google Cloud project and location (Antigravity). */
  gcp?: AgentLoginGcp;
}

/** Core's settings for host agents on this computer (from the applied desired configuration). */
export interface RunnerHostSettings {
  openCodeFreeModels: boolean;
  coreAcceptsRouteBilling: boolean;
}

export interface RunnerSessionInput {
  context: { instanceId: string; assignmentId: string; attempt: number; agentId: string };
  /** Absolute outer readiness deadline; every nested native retry clips to it. */
  readinessDeadlineAt: string;
  cwd: string;
  engineeringMemory?: RemoteAssignmentMemoryReadResult;
  /** Set only by authorized repository preparation; never inferred from a path. */
  managedRepository?: true;
  /** Local input-preparation authority, never read from model tool arguments. */
  readOnlyRoots?: readonly string[];
  mcpServers: Array<{ type: "http" | "sse"; name: string; url: string; headers: Array<{ name: string; value: string }> }>;
  sessionConfig?: Record<string, string>;
  modelSelectionPolicy?: DirectModelSelectionPolicy;
  modelSelection?: DirectModelSelection;
  /** Exact live predecessor owned in this process. */
  acpSessionRef?: string;
  /** Durable prior ref whose provider session must be loaded under a new local ref. */
  restoreAcpSessionRef?: string;
  /** Start with staged platform context rather than loading the provider transcript. */
  freshProviderSessionOnRestore?: boolean;
  /** A person's turn: when the agent's transcript cannot be reopened, open one new session instead of failing. */
  freshSessionWhenRestoreLost?: boolean;
  /** Display-only naming for the provider session list; never authority. */
  sessionLabel?: RemoteSessionLabel;
  /** A person's direct session: the agent titles it; Konteks adds only `[konteks] `. */
  agentTitled?: true;
  /** Instance-bound direct Claude session; account tools still require a one-time human decision. */
  directAccountConnectors?: true;
  /**
   * Give the agent the session's browser (QA and validator sessions): the
   * runner adds its bundled browser MCP server, launched through this
   * session's gateway. Ignored by a runner whose agent carries no browser.
   */
  browser?: { proxyUrl: string; outputDir: string; browsersPath: string };
  /**
   * An integration task's own NEW session: the one
   * personal MCP server the Codex bridge leaves on for this thread, or whether
   * Claude may load the account's connectors. Every call still meets the
   * integration gate; this only decides what the agent can see.
   */
  integration?: {
    admittedMcpServerNames: string[];
    accountConnectors: boolean;
    /** A utility turn: the model Core routed (when offered), the lowest effort, no extended thinking. */
    utility?: { model?: string };
  };
}

export interface RunnerSessionCreated {
  acpSessionRef: string;
  resumed: boolean;
  capabilities: { forkSession: boolean; sessionResume: boolean };
  modelSelection?: DirectModelSelection;
  engineeringMemoryApplication?: EngineeringMemoryApplication | undefined;
}

/** In-process native ownership only; never serialized onto ACP or HTTP. */
export interface RunnerSessionLifecycle {
  beforeCreate(opaqueRef: string): Promise<void>;
  recordProcessOwner(owner: RetainedProcessOwner): Promise<void>;
  /** Pre-ready only: atomically replace one confirmed-stopped bootstrap owner. */
  replaceProcessOwner?(previous: RetainedProcessOwner, replacement: RetainedProcessOwner): Promise<void>;
  assertCurrent(): void;
}

/** The supervisor depends on behavior, not an appliance HTTP endpoint. */
export interface RunnerPort {
  readonly agentId: string;
  /** The browser version this agent can drive (its package's Playwright MCP), or null for none. */
  browserVersion?(): string | null;
  readiness(): Promise<{ agent: ConnectedAgentView; utilization: { activeSessions: number; activeTurns: number } }>;
  createSession(input: RunnerSessionInput, lifecycle?: RunnerSessionLifecycle): Promise<RunnerSessionCreated>;
  closeSession(ref: string, options?: { completed: true }): Promise<unknown>;
  /** A warm integration session (new, never prompted) now runs this assignment's task; throws for any other session. */
  adoptSession?(ref: string, context: RunnerSessionInput["context"]): void;
  /** Native stage one: tracked ACP settlement only, NEVER quiescence.
   * Retains the fenced live owner; no close-only fallback or finalization. */
  stopForRecovery?(ref: string): Promise<void>;
  /** Native: release an idle sealed completion no successor continues and
   * finalize its bridge. `processRetained` says the runtime kept the healthy
   * process resident for the next session instead of stopping it; a `void`
   * result means the process was stopped as before. */
  releaseSealedSession?(ref: string): Promise<{ processRetained: boolean } | void>;
  /** Native: drop a recovery-stopped owner whose process exited, after Core
   * settled its turn. Throws (`forget_not_recovered`) for anything else,
   * before anything changes. Synchronous: the successor gate calls it. */
  forgetRecoveredSession?(ref: string): void;
  /** Restart-only exact process stop. This is not qualified quiescence, and a
   * native runner refuses it for an identity still live under a local owner. */
  stopRetainedExecution?(owner: RetainedProcessOwner): Promise<void>;
  prompt(ref: string, id: string, params: unknown): Promise<unknown>;
  cancel(ref: string): Promise<unknown>;
  setMode(ref: string, id: string, params: unknown): Promise<unknown>;
  setConfigOption(ref: string, id: string, params: unknown): Promise<unknown>;
  answer(ref: string, id: string, response: unknown): Promise<{ delivered: boolean }>;
  /** `personal`: the person asked for their own device login on this machine. */
  login(organization: boolean, loginId: string, personal?: boolean, request?: RunnerLoginRequest): Promise<{ loginId: string }>;
  loginInput(loginId: string, text: string): Promise<unknown>;
  loginCancel(loginId: string): Promise<unknown>;
  logout(request?: RunnerLoginRequest): Promise<ConnectedAgentView>;
  /** Apply Core's host-agent settings (OpenCode's free models, route billing). */
  applyHostSettings?(settings: RunnerHostSettings): Promise<void>;
  /** The reviewed sign-ins the site may start for this agent here (OpenCode, Antigravity); empty for the others. */
  siteLoginOptions?(): readonly AgentLoginOptionId[];
  /** Take the agent out of service until the connector restarts (a governance bypass). */
  quarantine?(reason: string): Promise<void>;
  probe(): Promise<ConnectedAgentView>;
  startEvents(): void;
  stopEvents(): void;
}
