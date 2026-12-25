---
title: QA continuations need the browser gateway of the active assignment
author: Mulia
date: 2026-12-25
branch: fix/refresh-qa-browser-transport
id: l-f44a6da9
scope: repo
status: active
src: agent
touches:
  - packages/agent-runner/src/__tests__/continuation-mcp-refresh.test.ts
  - packages/agent-runner/src/sessions/manager.ts
---

## Decided
Use the existing Codex detach and resume path when the continuation receives the assignment-owned browser server, even without a managed checkout, because the retained subscription keeps the previous browser gateway.
## Tried and ruled out
Core issued the exact preview origin grant and recorded the target. After resuming QA, Playwright returned ERR_BLOCKED_BY_CLIENT. The browser launchers from the first turns still had the initial allowlist and pointed to closed gateways.
## Watch out
The provider thread can retain its transcript while the browser proxy is assignment-specific. Preserve the close, ownership check and resume sequence. Do not widen the browser origin allowlist or refresh an ownerless session.
In the code: detachContinuationMcp in packages/agent-runner/src/sessions/manager.ts, exercised by continuation-mcp-refresh.test.ts.
