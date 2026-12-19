# Supervisor (the connector daemon)

## Purpose

The long-running service (`src/daemon.ts`, `src/supervisor.ts`): leases and
heartbeats with Core, the relay connection, the pull-based work orchestrator,
relayed ACP sessions and their tool policy, native runners, previews and the
QA browser, structured results, updates and doctor/support.

## Map (`src/`)

- `core/client.ts` (Core HTTP), `relay/` (relay socket, channel mux),
  `lease/`, `heartbeat/` (heartbeat, liveness watchdog), `reconnect/`.
- `control/`: signed Core directives (version policy, permissions, cancellations).
- `work/`: orchestrator, accepted work kinds, direct/continued sessions.
- `session/`: relayed ACP session and permission policy. See `src/session/AGENTS.md`.
- `integration/`: integration task carrier. See `src/integration/AGENTS.md`.
- `native/`: install record, runners, host-agent install adapters, updates,
  execution gate, supported agents, Antigravity fetch/update/removal.
- `preview/`: dev-server process manager, forwarder, preview MCP server, browser gateway.
- `structured-result/`: `konteks-result` MCP server and turn handling.
- `mcp/capability-facade.ts`: the platform MCP facade a session sees.
- `onboard/`, `skills/`, `state/` (journal, outbox), `support/` (doctor, bundle).

## Invariants

- **Previews.** At most one dev server per session, in that session's
  worktree, on a loopback port it picks (`PREVIEW_PORT_RANGE`), with an
  allow-listed environment; the in-process forwarder for `preview:<sessionId>`
  dials ONLY that port. The per-machine on/off switch is Core's: do not add a
  local one, a `preview` work kind or a separate forwarder process. A viewer
  may auto-start a preview only in the worktree the session registered
  (`SessionPreviewAccess.permit`).
- **Preview activity.** The heartbeat's `previews` lists the previews the
  agent started (an agent start on a viewer's preview makes it the agent's,
  never back) and used within 3 minutes (`agentActive`,
  `PREVIEW_AGENT_ACTIVE_WINDOW_MS`). Only `touchByAgent` (preview tool,
  agent browser) and an agent start move `agentActiveAt`; viewer traffic,
  prompts and session updates use `touch`, which only defers the idle stop.
  Sent only to a Core at `REMOTE_PREVIEW_ACTIVITY_MIN_CORE_CONTRACT_VERSION`
  (7.8): an older Core's strict schema refuses the whole heartbeat.
- **QA browser boundary.** `PreviewBrowserGateway` (`preview/browser-gateway.ts`)
  is the security boundary, not Playwright's `--allowed-origins`. It admits
  the session's running preview plus origins Core granted, read only from the
  `environment_open` answer by `McpCapabilityFacade` (same session, http(s),
  capped expiry). Never add another way to grant an origin; the agent must
  not widen the list. A registered application host must not resolve to this
  computer. CONNECT and upgrade sockets get an `error` listener first: an
  unhandled reset ends the connector.
- **Structured results.** Every non-direct session gets `konteks-result`
  (`submit_result`). Never move the schema into a `session/prompt` request
  field: the native operation permit signs the parsed request's digest. The
  follow-up prompt (`<id>#konteks-result-follow-up`) is never sent to Core.
- **Failure history.** Capture bounded typed facts at operation owners; the
  supervisor supplies the instance and exact retained claim. The separate
  bounded durable queue requires native recovery authority and Core 7.12,
  and checks instance, failure ID and digest before acknowledging a receipt.
  Diagnostics never settle work, meter usage or delay an operation or stop.
  Never include raw logs, provider text, private paths or inferred causes.
- **Coordination calls.** Claude Code and Codex use their structured ACP tool
  identity; qualified DeepSeek Harness uses its committed call ledger and the
  exact session-installed MCP name mapping. Both ordinary policy and host
  fast-allow paths capture before `allow_once`; the native journal retains
  only its bound operation identity and payload hash. The platform facade
  requires one matching capture and supplies Core's invocation header itself.
  Missing, changed or ambiguous capture fails closed. DSH advertises capture
  only for the verified provider version; other adapters do not advertise
  `coordination-invocations-v1:<agentId>`. A structured wait is only a request;
  Harness owns blocker validation and publishing its durable checkpoint.
- **Direct work** (`work/continued-session.ts`, `isDirectAssignment`): no
  preamble, no Konteks MCP servers, no preview/browser/result tool, policy root
  = the session's own folder, no repository selection.
- **Workspace checkpoints** use the signed Core checkpoint contract gate.
  Dirty ownership is retained before agent writes. A stopped execution can
  retain an immutable snapshot for retry; this grants no new execution or
  accepted-output authority. Restore into a fresh private folder, verify before
  acknowledging, and retain every superseded checkout. An active recovered
  folder keeps later uncommitted edits across preparation and supervisor restarts.
  The repository's `info/exclude` must hold only comments, or Graft's own
  block (launcher `wireGraft`: its mark, then anchored literal paths); any
  other rule is `git_info_exclude_custom`. Graft's ignored, untracked files
  are left out of the checkpoint like rebuildable folders (`skippedPaths`),
  so a restored folder never carries them as visible untracked output.
- **A delivery session coming back** (D105): a harness turn that finds its own
  old checkout started at another commit (`staleCheckout`) replaces it only when
  `staleCheckoutVerdict` says nothing is unsaved (no edits, exactly its last
  accepted output, or every edit already in the published commit). Otherwise the
  checkout is moved aside intact (`<worktree>.kept-<baseline>-<ms>`, warn
  `native.repository.stale_checkout` `outcome: kept`) and a fresh checkout
  continues. With a Core at contract 7.10 it reports the `kept` workspace
  operation, so the delivery's session and Updates say so; a failed report
  only logs. A restored folder is retired, never deleted. Other preserved
  checkouts at another commit still refuse.
- **Core contract gating.** `availableCommands`, `supportedAgents`,
  `connectorCommands`, pay-per-use and option billing go only to a 7.1 Core;
  `operations` work (an ops session's conversation turn, the `ops` role any
  ready agent advertises) from 7.1 too; `integration` work only from 7.3
  (`work/accepted-kinds.ts`); a heartbeat's
  `previews` only from 7.8; workspace checkpoints and their chunk transfer
  only from 7.9; an OpenCode out-of-credit or no-route turn's
  `route_unavailable` terminal reason and `acp_error.routeUnavailable` only
  from 7.15 (older: `provider_failure`, no field); the
  `provider_unavailable` cause (the provider is overloaded or cut the stream
  off) only from 7.16 (older: the 7.15 frame is sent without the cause). The
  `agent_runner` component always advertises `core-contract-version-v1`.
  Supported-agent detection (`NotAddedAgentsDetector`) never runs on the
  heartbeat path.
- **Execution gate** (`native/execution-gate.ts`): a running agent survives
  timeouts; renewals retry with backoff. A signed check outside its time window
  (`expired` or `not_yet_valid`) is retried without adopting its authority;
  new dispatch still requires a current verified lease. Core refusals, revision
  fences, invalid signatures and authority mismatches stop the execution.
  `CoreClient.executionSigningKeys` serves the last confirmed key set for a
  bounded time, never an unknown key id.
- **A ready turn must get its prompt** (`RelayedSession.awaitFirstPrompt`).
  A non-direct session with no prompt 5 minutes after `session_ready` closes
  as `relay_replay_gap`, and a Stop before any prompt ends the turn
  (`stopsTurnBeforeDispatch`). 12-08: a prompt lost in a `to_runtime` sequence gap
  left a turn waiting 52 minutes while its lease renewed, and Stop did nothing.
- **Owner refresh.** `NativeEnrollment` signs `issuedAt` Unix seconds from
  `clock.coreNow()` with the instance-key body. Core and Common require that
  field within a ±300s window; release the matched cohort before enforcing it.
  Other enrollment bodies and the running connector's root-lock handoff keep
  their existing contracts.
- **Self-recovery.** A lapsed lease is never renewed in-process: the liveness
  watchdog asks the service manager to restart (`leaseLapseNeedsRestart`).
  Startup recovery is bounded (`reconnect/startup-recovery-bound.ts`): five
  minutes from the first failed `establish()` the connector leaves `starting`
  for `recovery_pending`, so `status`, `doctor` and the control socket answer
  with why recovery has not completed. The bound opens no work gate: work
  pull, the transport (and so every non-control channel), the ordinary
  heartbeat and recovery authority stay closed, reconciliation keeps retrying
  every 15 s, and only a completed recovery reports `started`. Startup is timed
  from one `StartupPhases` recorder (`reconnect/startup-phases.ts`): every phase
  logs `startup.phase`, an open recovery step names itself every 30 s, and the
  summary is logged at `startup.timings` and carried in the `last-exit.json`
  ledger entry recorded for a non-zero exit.
  A runtime below Core's minimum may install a strictly newer signed release
  without an accepted one (`mayUpdateWithoutAcceptedRelease`). A release on
  update probation (`updateProbation`) takes no new work. Native runners stop
  side by side (`Promise.allSettled`). `reapStrayServers` touches only
  `<root>/releases/`.
- **Holder-bound replay** (`relay/channel-mux.ts`): session and preview
  frames stay until their holder acknowledges them, with no age limit. On a
  relay whose upgrade response names `holder-replay-request-v1` in
  `konteks-relay-features` (`relay/relay-client.ts`), they are re-sent after
  a reconnect only on its `replay_request` or ahead of the channel's next
  frame; an older relay gets them on every handshake. The connector is never
  told a session ended, and Core keeps idle sessions open, so do not retire
  or renumber a session channel: the App holder drops any frame at or below
  its durable cursor.
- **Handshake channel cap.** `handshakeCursors` never names more than
  `maxHandshakeChannels` (512; over it the relay refuses every handshake
  with 4401). Fully acknowledged holder-bound channels are left out first,
  least recently active first, and keep their local cursor.
- **Codex on Windows reads staged inputs only once granted.** Codex's
  elevated Windows sandbox runs commands as its `CodexSandboxUsers` users,
  which read only what an ACL grants and never the person's profile, where
  the private root lives. After staging, `grantCodexSandboxRead`
  (`native/codex-sandbox-read.ts`) gives that group inheritable read
  (`(OI)(CI)(RX)`, never write) on exactly the turn's `readOnlyRoots`
  (staged skills, session context). Without the group it logs and goes on.
- **Host agents never fail the connector.** A listed host agent the load cannot
  find or verify is returned in `unavailableAgents` and parked with
  `NativeAgentRetry` (`parkUnavailableHostAgent`).
- A personal Claude profile runs the operator's own `claude`; the runner
  advertises `claude-code-executable:<version>:sha256:<hex>`
  (`native/claude-executable-identity.ts`).
- Fetched-agent integrity (`native/fetched-archive.ts`,
  `antigravity-installation.ts`): download exactly the pinned bytes, refuse
  zip64/encrypted/linked/`..` entries, verify signature and hashes on every
  load and start. Never place fetched agents on PATH or under `credentials/`.

## Gotchas

- `status` must stay parseable by older launchers: add control ops, not fields.
- Core re-sends a person's control delivery until its report arrives, so a
  repeat is normal: a sign-in that ended is answered with its terminal report
  (`native/finished-logins.ts`, the last 200 within 24 h, kept on disk), and
  an on-computer start is claimed before its first await so two copies open
  one window. Every arrival logs `control_delivery.received`.
- A repository role session whose turn ended unfinished is retired after its
  process is proven gone (`retireAfterClose` in `work/orchestrator.ts`);
  generated changes in the working copy are kept.
- A delivery turn renewed past its issued hour hands in its output through
  `NativeInputClient.recheck`, not `prepare`: Core cannot sign an envelope past
  the selection's pinned stamps (the contract caps it at them), so it answers
  `assignment_inputs_recheck` after the same checks. That answer grants nothing:
  Core's output endpoints authorize the acceptance, and reads keep honouring the
  stamps. Once a turn's output is on its way, the MCP owner stopping
  no longer closes the session (`capabilityOwnerStopped`).
- A claim is never left unreported with no owner (2026-11-18: Core refused the
  delivery's next turns `pending_stop_unproven` for 50 minutes). A session
  fenced because its recovery authority lapsed (`fenceLostAuthority`) hands its
  claim to `recoverLostExecutionAuthority`, which proves the process gone and
  reports it `interrupted`; Core's signed cancellation of a session whose close
  did not report settles it there too, `cancelled` with Core's reason. A takeover
  or assignment-conflict close reports `superseded`; a directive-driven close
  carries Core's reason; only a person's stop reports `user_cancelled`. A turn
  whose output Core accepted is left to restart recovery or that cancellation.
- The delivery-output path names every refusal: capture throws
  `OutputCaptureRefusal` with a diagnostic and Git step, and `DeliveryOutput`
  tags each step (`native/delivery-output-failure.ts`). A retained retry
  (attempt 1, then every 12th) is also reported as a `turn` runtime failure.
  A new bare refusal there is a blind spot again: give it a name.
  Graft wiring's edits to tracked files (marked skip-worktree in the
  worktree's own index) are never the agent's output (`native/output-wiring.ts`).
  The launcher records the blob the wiring left in each such file
  (`konteks-graft-wired-files.json` beside the worktree's own index,
  `@konteks/remote-common` `GRAFT_WIRED_FILES`). Capture keeps a hidden file
  at its baseline when it is gone, holds the baseline's bytes or exactly the
  wiring's; an agent's edit on top of the wiring's is staged with the
  wiring's hunks merged back out, and an overlapping edit is refused
  `graft_wiring_unmergeable`. Without a record, a content change is the
  agent's (11-28: four PRs deleted or un-executabled
  `.claude/helpers/graft-*.cjs`; runtime#213 stripped Graft's hooks from
  `.claude/settings.json` and rewrote its `AGENTS.md` section).
  The recovery-checkpoint path does the same (`NamedRefusal`, each Git call
  takes a `CheckpointGitStep`); `seal()` reports the cause in the stage, e.g.
  `workspace_capture_file_hardlinked` (`native/workspace-checkpoint-failure.ts`).
  A stop waits only for `capture()`; sending the copy runs after the stop has
  settled, because it can take an hour and the next attempt waits on the stop.
  Input preparation does the same (11-25: QA turns failed `source_workspace`
  with a bare `capability_unavailable`): every refusal from `selection` on,
  through the repository cache, worktree isolation, recovered workspaces,
  output state and skill staging, is a `NamedRefusal`, and a step that
  re-raises what it caught keeps the inner name (`innerDiagnostic`).
  `native.inputs.prepare_failed` logs the `diagnostic`. These are
  `LoggedRefusal`s: the name is for the connector log only, and every report
  to Core (a runtime failure's stage, code, cause and evidence) stays exactly
  what the unnamed refusal sent (`reportedDiagnostic`, `refusalFacts`).
- A turn whose output Harness accepted but whose acceptance reply never
  arrived stays `pending` here. When Core's signed selection names that exact
  candidate (same result digest) as the accepted result, the session head
  keeps Core's acceptance as its proof (`recovered`, no `checkpointDigest`)
  and the candidate stays the next turn's previous output until a successor
  is accepted (`native/output-store.ts`). A receipt is never invented.
