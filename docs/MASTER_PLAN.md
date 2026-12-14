# CoLaTeX: Master Architecture & Build Plan

> **Status:** Cross-Verified Architecture Specification & Implementation Plan (Ready for User Approval)  
> **Companion Specifications:**  
> - Prior Art & Ecosystem Analysis: [`docs/research/prior-art.md`](./research/prior-art.md)  
> - HCI & Multi-Agent Empirical Principles: [`docs/research/hci-multiagent-principles.md`](./research/hci-multiagent-principles.md)  
> - Sync, VCS, Merge-Clash, Local Compile & Topology: [`docs/architecture/sync-vcs-compile.md`](./architecture/sync-vcs-compile.md)  
> - Agent Middleware & Multi-Agent Protocol: [`docs/architecture/agent-middleware.md`](./architecture/agent-middleware.md)  
> - Frontend Architecture & Collaborative UX: [`docs/architecture/frontend-ux.md`](./architecture/frontend-ux.md)

---

## 1. Executive Summary & Architectural Verdict

**CoLaTeX** (working name for the CLI/platform) is a real-time collaborative, locally compiled, harness-agnostic agentic LaTeX writing environment designed to combine **Overleaf-class human co-editing** with **safe, structured multi-agent collaboration**—starting effortlessly on a local network (LAN) and scaling cleanly to remote/WAN teams.

### 1.1 Why Greenfield (CRDT + Git + Local Compile) Beats Forking Overleaf CE

We strongly reject forking `overleaf/overleaf` Community Edition (CE):
- **Core primitives are gated in Server Pro:** Overleaf CE omits Track Changes, inline comments, the Git bridge, and sandboxed compiles—the exact primitives required for human + multi-agent review.
- **Architectural mismatch:** Overleaf couples centralized Operational Transformation (`ShareJS`) to 10+ Node microservices, Redis AOF, a mandatory MongoDB Replica Set, and server-side TeX Live (`clsi`) under AGPL-3.0. Ripping out `clsi` for local per-device compilation and bolting multi-edition agent branching onto linear OT fights the entire codebase.
- **Proven greenfield precedent:** A single-process **Yjs CRDT + Bare Git + SQLite + Local Companion Daemon** architecture (validated by modern OSS systems like Aldine, TeXlyre, and ColTex) launches in seconds on LAN, eliminates server-side LaTeX RCE/compute costs, natively supports concurrent multi-agent proposal branches, and allows permissive open-source licensing.

### 1.2 How We Build On and Surpass BlattBot

We adopt **BlattBot's** highest-value workflow breakthroughs while eliminating its structural single-user limitations:

| Dimension | BlattBot (`LckyLke/blattbot`) | CoLaTeX Architecture |
| :--- | :--- | :--- |
| **Multi-Human Collaboration** | Loopback single-user proxy over Overleaf's undocumented session/WebSocket internals. | Native real-time multi-human CRDT (`Yjs` + CodeMirror 6) with documented sync, presence, and anchored comments. |
| **Visual Review Gate** | **Adopted:** Rendered visual PDF diffs alongside `.tex` source diffs + local compile-before-propose. | **Extended:** Client-side PDF.js visual diff overlays + page-budget delta badges (`+0.2 pp`) over isolated proposal preview builds. |
| **Multi-Agent Coordination** | Single-user, single-agent loop; fail-stop push if Overleaf changed. | Shared Agent Middleware with unified principals (`Agent · Owner`), simultaneous competing editions, 3-way LaTeX semantic clash resolver, and structured multi-agent deliberation SOPs. |
| **Harness Lock-In** | Embeds its own agent loop (Claude / OpenAI API). | **Harness-zero:** MCP Streamable HTTP/`stdio`, Local Git Worktree CLI Bridge, and Open REST/WS/SSE/A2A—plus first-class parity for co-authors using **zero agents**. |
| **License** | PolyForm Noncommercial. | Permissive OSI open-source license (MIT / Apache-2.0, pending approval). |

### 1.3 Core Human-in-the-Loop (HITL) Multi-Agent Philosophy

Grounded in 26 peer-reviewed CHI, CSCW, UIST, ACL/EMNLP, NeurIPS/ICLR, and TOCHI studies ([`hci-multiagent-principles.md`](./research/hci-multiagent-principles.md)), the system enforces **seven non-negotiable invariants (`P1–P7`)**:

1. **`P1` Non-Destructive Isolation by Default:** Agents never mutate canonical live `Y.Doc` prose by default; all concurrent edits live as versioned Git-backed **Proposals** anchored to CRDT relative positions.
2. **`P2` Human Territorial Sovereignty:** Active human editing zones are protected territories. Even opt-in `co-editor` agents auto-downgrade to Proposals when a human cursor enters their section (**Human Territory Preemption**). Humans hold final merge and `decision` authority.
3. **`P3` Rationales & Grounded Verification ("Why + Verify"):** Every proposal requires a non-empty `rationale` and automated InkSync **Warn–Verify–Audit** badges (compile check, `\cite`/`\ref` integrity, novel-claim warning).
4. **`P4` Structured Deliberation Over Free-Form Chat:** Multi-agent debates follow a server-enforced 5-stage SOP with **Blind Round-1** initial positions (defeating sycophancy/conformity bias), typed discourse acts, hard turn budgets, loop breakers, and pinned Co-STORM **Synthesis Cards**.
5. **`P5` Calm, Breakpoint-Aligned Attention:** Three user-controlled calmness modes (*Focus*, *Co-Writing*, *Review & Orchestration*), a hard **15-second Active Typing Shield**, and **Breakpoint-Batched Digests** eliminate mid-sentence cognitive collisions.
6. **`P6` Explicit Provenance & Anti-Ghostwriter Auditability:** Unmistakable `Human` vs. `Agent · Owner` visual badges, dual-attribution Git merge trailers (`Proposed-by-Agent` + `Approved-by`), and an optional **Provenance & Disclosure Report**.
7. **`P7` Zero-Agent First-Class Parity:** A collaborator with zero agents requires zero agent setup, sees familiar Overleaf Track-Changes/Comments UI, and can enable **"Collapse Agent-to-Agent Chatter"** or project-level **Owner-Staged ("Sponsor-to-Share")** visibility.

---

## 2. End-to-End System Architecture

```mermaid
flowchart TB
    subgraph ClientDevice["User Workstation / Browser (LAN or WAN)"]
        WebUI["Web Client SPA (React 19 + CodeMirror 6 + PDF.js + Yjs)"]
        WASM["BusyTeX WASM Worker (Zero-Install Fallback)"]
        Daemon["Local Companion Daemon (colatex daemon @ 127.0.0.1:47821)"]
        TeX["Local TeX Engine (TeX Live/MiKTeX latexmk + SyncTeX / tectonic)"]
        TexLab["Optional TexLab LSP (Phase 2)"]
        Worktrees["Isolated Agent Git Worktrees + .colatex/ Sidecar"]

        WebUI <-->|"Loopback WS/HTTP + PNA/TLS (PDF, Visual Diff, SyncTeX, Diagnostics)"| Daemon
        WebUI -.->|"Fallback when Daemon offline"| WASM
        Daemon --> TeX
        Daemon -.-> TexLab
        Daemon <--> Worktrees
    end

    subgraph ExternalAgents["Heterogeneous External Agents (User-Chosen)"]
        MCPAgents["MCP Agents (Claude Code, Antigravity, Cursor, Codex, OpenCode)"]
        CLIAgents["CLI/FS Agents (Aider, Shell Agents, Custom Scripts)"]
        APIAgents["Workflow/Bot Agents (LangGraph, AutoGen, Ollama, A2A)"]
        ZeroHuman["Zero-Agent Human Collaborator (Standard Browser)"]
    end

    subgraph HubServer["Single-Process Hub Server (colatex serve @ :8443)"]
        Hocus["Hocuspocus CRDT Gateway (/ws/yjs)"]
        Adapters["Protocol Adapters (MCP /mcp, REST+WS/SSE /api/v1, Git HTTP /git)"]
        Pipeline["Unified Middleware Pipeline (AuthN -> RBAC -> Guardrails -> Audit)"]
        Kernel["Domain Command & Event Kernel (Proposals, SOP Discussions, Diagnostics)"]
        MergeEng["Two-Stage LaTeX/BibTeX Merge & Clash Engine"]
        SQLite["SQLite WAL (Metadata, Proposals, SOP State, Audit, Yjs Log)"]
        BareGit["Bare Git Repos (refs/heads/main + refs/proposals/id)"]
        Blobs["Content-Addressed Blob Store (SHA-256)"]

        Adapters --> Pipeline --> Kernel
        Kernel <--> MergeEng
        Kernel <--> Hocus
        Hocus <--> SQLite
        Kernel <--> SQLite
        MergeEng <--> BareGit
        Kernel <--> Blobs
    end

    WebUI <-->|"WSS Multiplexed Yjs + Awareness"| Hocus
    WebUI <-->|"HTTPS REST + WS/SSE Events"| Adapters
    ZeroHuman <-->|"Standard Browser Only"| HubServer
    Daemon <-->|"WSS File Sync + HTTPS Blobs/Diagnostics + Git HTTP"| HubServer
    MCPAgents <-->|"Streamable HTTP /mcp or stdio bridge"| Adapters
    CLIAgents <-->|"Edits local worktree + colatex CLI"| Worktrees
    APIAgents <-->|"REST + SSE/WS + Webhooks + A2A"| Adapters
```

### Component Boundaries

1. **Web Client (`apps/web`):**
   - Strictly separates state into **3 domains**: (1) **Live CRDT** via multiplexed per-file `Y.Doc`s over one `HocuspocusProviderWebsocket` + `y-indexeddb` offline cache; (2) **Collaboration & VCS** via TanStack Query + real-time Event Bus (`/events/ws` or `/events/sse`); (3) **Local Workspace & Daemon** via Zustand (layout, calmness mode, compiler telemetry, SyncTeX highlights).
   - Overleaf-familiar 3-pane default (**Files/Outline | CodeMirror 6 Editor | Double-Buffered PDF.js Viewer**) + collapsible right Activity Rail (`Proposals | Comments | Discussions | History | Agents`).
   - Zero-install **BusyTeX WASM Web Worker** fallback when a user has no local daemon.

2. **Local Companion Daemon (`apps/cli-daemon` — `colatex daemon` on `127.0.0.1:47821`):**
   - Syncs canonical Yjs text files and hardlinked SHA-256 binary blobs to `~/.cache/colatex/projects/<project_id>/`.
   - Drives native **TeX Live / MiKTeX via `latexmk -synctex=1`** (or optional `tectonic`) with `-no-shell-escape` enforced by default, 600ms debouncing, `.fls` dependency tracking, and cancellation on mid-build edits.
   - Materializes unmerged `refs/proposals/<id>` into `previews/<proposal_id>/` for sub-second pre-merge PDF previews and paired base/proposal PDF serving (powering client-side Visual PDF Diffs).
   - Parses `.log`/`.blg` into structured `CompileDiagnostic[]` JSON (sent to UI locally + metadata-only to Hub Server; never uploads PDFs to the server).
   - Hosts **Adapter B (Local Git/FS Bridge)**: isolated agent Git worktrees + read-only `.colatex/` sidecar files (`status.json`, `diagnostics.json`, `comments.json`, `discussions.md`, `CONFLICTS.md`).
   - Optionally proxies **TexLab LSP** (`ws://127.0.0.1:47821/lsp/texlab`) in Phase 2.

3. **LAN/WAN Hub Server (`apps/server` — `colatex serve` on `:8443`):**
   - Single Node.js/TypeScript process with zero TeX binaries and zero external database dependencies on Day 1.
   - Hosts Hocuspocus CRDT server (`/ws/yjs`), HTTP/REST/SSE/WS API (`/api/v1`), MCP Streamable HTTP endpoint (`/mcp`), Git Smart HTTP (`/git/:projectId.git`), and optional A2A Agent Card (`/.well-known/agent-card.json`).
   - Enforces the **Unified Middleware Pipeline** (`AuthN -> RBAC -> Guardrails -> Immutable Audit Log`) symmetrically across Web UI, MCP, CLI Bridge, and REST/A2A adapters.
   - Runs the **CRDT ↔ Git Bridge** and **Two-Stage LaTeX/BibTeX Merge Engine** against SQLite WAL + bare Git repos + SHA-256 blob storage.

4. **Heterogeneous External Agents:**
   - **Adapter A (MCP):** Streamable HTTP `/mcp?project=:projectId` + `colatex mcp-stdio` bridge for Claude Code, Antigravity (`agy`), Cursor, Codex, OpenCode.
   - **Adapter B (Local Git/FS Bridge):** `colatex workspace open` mounts isolated worktrees for Aider, shell agents, and local scripts.
   - **Adapter C (Open HTTP/WS/SSE + Webhooks + A2A):** Standard OpenAPI 3.1 REST + `Last-Event-ID` SSE + HMAC-signed webhooks + optional A2A `tasks/send` for LangGraph, AutoGen, CrewAI, and Ollama scripts.

5. **Zero-Agent Human Collaborators:**
   - Open the project URL, authenticate via invite link or OIDC, and edit LaTeX immediately—optionally installing `colatex daemon` for full native TeX Live speed or relying on BusyTeX WASM in-browser.

---

## 3. Canonical Cross-Cutting Contracts

This section is the **single source of truth** resolving all cross-spec schemas, naming, endpoints, and behavioral invariants across `sync-vcs-compile.md`, `agent-middleware.md`, and `frontend-ux.md`.

### 3.1 Canonical Naming, Ports & Endpoints

| Surface | Canonical Value |
| :--- | :--- |
| **CLI / Daemon Binary** | `colatex` (`colatex serve`, `colatex daemon`, `colatex mcp-stdio`, `colatex workspace open`) |
| **Hub Server Default Port** | `:8443` (relative URLs in frontend; mDNS `_colatex._tcp.local` on LAN) |
| **Local Daemon Loopback** | `127.0.0.1:47821` (never `0.0.0.0`; per-install pairing secret + Origin allowlist) |
| **REST & Events Base** | `/api/v1/projects/:projectId/...` (events: `/events/ws`, `/events/sse`) |
| **Agent Onboarding** | `POST /api/v1/projects/:projectId/agents` (returns scoped principal + `colatex_agt_...` key + copy-paste MCP/CLI/REST configs) |
| **MCP Endpoint** | `POST /mcp?project=:projectId` (Streamable HTTP + `subscriptions/listen`) |
| **Yjs CRDT WebSocket** | `/ws/yjs` (multiplexed per-file `Y.Doc`s: `prj_<id>:manifest` + `prj_<id>:file:<file_id>`) |
| **Git Smart HTTP** | `/git/:projectId.git` |
| **Daemon PDF & SyncTeX** | `/builds/:buildId/output.pdf`, `/builds/proposal/:proposalId/output.pdf`, `/builds/:buildId/synctex/{forward\|inverse}` |

### 3.2 Unified Principal, Permissions & Human Territory Preemption

```ts
export type PrincipalKind = 'human' | 'agent';
export type AgentCapability = 'observer' | 'reviewer' | 'proposer' | 'co-editor';

export interface Principal {
  id: string;                     // UUIDv7: "usr_019..." | "agt_019..."
  kind: PrincipalKind;
  handle: string;                 // Unique per project, e.g. "alice" | "reviewer-alice"
  display_name: string;           // e.g. "Alice Chen" | "Methods Reviewer"
  owner_user_id: string | null;   // Mandatory sponsoring human for agents; null for humans
  role_tag: string | null;        // Collaboration role: "reviewer" | "copyeditor" | "latex-fixer" | etc.
  capability: AgentCapability | null; // Scalar hierarchical tier for agents (default: "proposer")
  harness_hint?: string | null;   // Informational only (UI badge & audit); middleware never branches on it
  model_hint?: string | null;     // Informational only
  avatar_color: string;
  status: 'active' | 'paused' | 'revoked';
  created_at: string;
}
```

- **Effective Permission Intersection:**
  $$\text{EffectivePerms}(\text{agent}) = \text{Perms}(\text{owner\_user}) \;\cap\; \text{Capability}(\text{agent}) \;\cap\; \text{ProjectAgentPolicy} \;\cap\; \text{PathScope}(\text{allow} \setminus \text{deny})$$
- **Human-Only Gates:** Merging Proposals into `main` and posting `decision` discussion acts are restricted to `HumanPrincipal` (`editor`/`owner`).
- **Human Territory Preemption (Hard Safety Rule):** Even if an agent is granted opt-in `co-editor` capability on an explicitly scoped section/draft branch, the instant *any* human places a cursor or types inside that section, the middleware **automatically downgrades** the agent's writes to an isolated `Proposal` for the duration of human presence **+ 60-second cooldown**, and immediately expires any advisory soft-lease held by the agent.

### 3.3 Git Ref, Proposal Lifecycle & CRDT ↔ Git Bridge

- **Canonical Git Refs:**
  - Canonical branch: `refs/heads/main` (materialized via pure bare-repo plumbing: `hash-object`, `mktree`, `commit-tree`, `update-ref` on 3-minute quiescence, manual checkpoint, or on-demand before proposal creation/merge).
  - Server proposal refs: **`refs/proposals/<proposal_id>`** (handle-independent so renames never break refs; local CLI worktree branches may use `proposals/<handle>/<proposal_id>` mapping to `refs/proposals/<proposal_id>`).
- **Canonical Proposal Model:**
  - `status`: `'draft' | 'open' | 'merged' | 'rejected' | 'superseded' | 'withdrawn'`
  - `mergeability` (orthogonal): `'unknown' | 'clean' | 'auto_rebased' | 'conflicted'`
  - `visibility`: `'team_visible' | 'owner_staged'` (supports *Sponsor-to-Share*: owner reviews agent drafts privately before clicking *Share with Co-Authors* via `PATCH /proposals/:id/visibility`).
  - `rationale`: **Mandatory** non-empty 1–2 sentence explanation (`422` rejected if missing).
  - `revision_number`: Monotonic integer (`v1 -> v2`) when an agent updates its own proposal.
  - `verification_badges`: `{ compile_status: 'pass'|'warn'|'fail'|'unchecked', ref_integrity: 'ok'|'missing_cite'|'missing_ref', novel_claim_flags: string[] }` (InkSync Warn–Verify–Audit).
  - `supersedes_proposal_ids: string[]` and `superseded_by_proposal_id: string | null`.
- **Minimal-Delta CRDT Merge Injection (`Git -> CRDT`):**
  - Accepting a proposal **never** replaces an entire `Y.Text` string (which would wipe cursors and anchors). Instead, the server computes a minimal Myers/word diff from live `Y.Text` to the resolved merged tree and applies targeted edits inside one atomic `ydoc.transact(..., origin)` transaction carrying `{ kind: 'proposal_merge', proposalId, authorPrincipalId, approvedByPrincipalId }`.
  - Immediately writes a 2-parent Git merge commit onto `refs/heads/main` with portable Git attribution trailers (`Approved-by`, `Proposed-by-Agent`, `Agent-Owner`, `Agent-Harness`, `Proposal-Id`, `Linked-Discussion`).
- **Dual-Layer Comment Anchoring:** Primary `Y.RelativePosition` (tracks live edits in $O(1)$–$O(\log n)$) + W3C `TextQuoteSelector` (`prefix`/`exact`/`suffix`) fallback for cut-and-paste re-anchoring or graceful `'orphaned'` state on deletion/rollback.

### 3.4 Two-Stage LaTeX/BibTeX Merge & Clash Resolution Model

Raw Git line-diff produces constant false conflicts on single-line LaTeX paragraphs and trailing `.bib` appends, while raw character-diff corrupts macros (`\cite{...}`). The server runs a **Two-Stage Hybrid Pipeline**:

1. **Stage 1 — Zero-Checkout Bare-Repo Check:** Runs `git merge-tree --write-tree --merge-base=<base> <live_head> <proposal_head>` in memory (lock-free, parallel across all open proposals). Exit `0` marks `clean` / `auto_rebased`.
2. **Stage 2 — LaTeX-Aware Semantic 3-Way Merge:** For conflicted `.tex`/`.bib` files, tokenizes `Base`, `Canonical`, and `Incoming` into semantic merge units before Patience/Myers `diff3`:
   - **Protected Atomic Units:** Inline/display math (`$...$`, `\[...\]`, `equation`/`align`), citations/refs (`\cite`, `\ref`, `\label`), table rows (`tabular`), and structural commands (`\section`, `\begin`/`\end`).
   - **Academic Sentence Splitter:** Splits prose paragraphs on sentence terminators while ignoring abbreviations (`Fig.`, `Eq.`, `Sec.`, `Tab.`, `et al.`, `e.g.`, `i.e.`, `cf.`, `vs.`).
   - **`.bib` Entry Merger:** Keyed by citation key; distinct key additions at the end of `refs.bib` always auto-merge cleanly.
   - **Syntax Guard (<5 ms):** Validates balanced `{}` braces, `\begin{X}`/`\end{X}` stacks, and math delimiters, tagging `syntax_risk` if unbalanced.
3. **Pairwise Clash Clusters & ABScribe-Style Resolution:**
   - An interval index detects pairwise overlaps across open proposals *before* merge time (`ClashGroup`), grouping them under calm gutter pills (`◆ 2P` / `⚡Clash`) without ever writing `<<<<<<<` markers into live `.tex`.
   - Clicking opens the **Edition Comparison Deck / 3-Way Clash Resolver** with **5 resolution actions**:
     1. **Accept Edition A** (marks competing editions `superseded`, recoverable in history).
     2. **Cherry-Pick Hunks / Accept Both** (with optimistic `expectedLiveHeadVector` guard).
     3. **Manual Edit & Resolve** (live editable Combined Result with real-time syntax check).
     4. **Ask Agent to Synthesize** (emits `synthesis_requested`; agent creates a *new child Proposal* with `supersedes_proposal_ids`, never auto-merging).
     5. **Reject / Request Revision** (agent updates the same proposal `v1 -> v2`).

### 3.5 Structured Multi-Agent Discussion SOP & Anti-Chaos Guardrails

**Two Linked Communication Spaces:**
- **Inline Text-Anchored Comments:** Micro/tactical feedback bound to `Y.RelativePosition`; supports **1-click "Promote to Board"** (`POST /comments/:threadId/promote`) when a local comment escalates to structural scope.
- **Paper-Level Discussion Board:** Strategic debates, review rounds, and decision logs; supports **1-click "Spawn Proposal"** from any human Decision.

**5-Stage Deliberation SOP (`discussion_threads.stage`):**
`framing` $\rightarrow$ `blind_propose` $\rightarrow$ `critique` $\rightarrow$ `synthesize` $\rightarrow$ `awaiting_human` $\rightarrow$ `closed` (plus `open_qa` fast path for simple 1-agent questions).
- **Blind Round-1 Gate (`blind_propose`):** For structured rounds with 2+ agents, `blind_round_hidden = true` hides peer Round-1 posts until all invited agents submit or `blind_round_deadline` expires, defeating early-hallucination conformity cascades.
- **Typed Discourse Acts:** `proposal | critique | evidence | question | synthesis | decision | comment` (`decision` strictly human-only). Empty agreement posts (`"Great point, +1!"`) are suppressed/converted into non-turn **Endorsements** (`POST /discussions/:tid/messages/:mid/endorse`).
- **Co-STORM Synthesis Card:** Pinned (`synthesis_card_json`) at the top of threads entering `awaiting_human` or exceeding 4 agent turns, summarizing Consensus, Unresolved Trade-offs, Linked Proposals, and Open Human Questions.

**Deterministic Middleware Guardrails (Server-Enforced, Never Prompt-Only):**
| Guardrail | Canonical Default | Enforcement |
| :--- | :--- | :--- |
| **Silent-by-Default Routing** | Zero wakeups without `@mention`, assignment, or narrow subscription | Event Bus |
| **Agent `@all` Ban** | Hard forbidden (`403`); role mentions (e.g. `@reviewers`) capped at fan-out 3 | Middleware Gate |
| **Thread Turn Budget** | Inline: `2` agent turns total. Board: `max_agent_turns_without_human = 6`, `max_turns_per_agent_per_round = 2` | Auto-pauses in `awaiting_human` (`429`) |
| **Open Proposal Cap** | `max_open_proposals = 5` per agent per project | Forces consolidation/updates |
| **Loop & Oscillation Breakers** | `A -> B -> A -> B` ping-pong without new diff hash freezes thread (`impasse_detected`); reverting/re-submitting rejected content hash returns `409 edit_oscillation_detected` | Middleware State Machine |
| **Compile-Error Storm Gate** | Agents receive `compile.diagnostics.actionable` only on explicit "Ask Agent to Fix" OR opt-in auto-notify after `15s` persistent error with no human typing | Diagnostic Gate |
| **Human Priority Interception** | Any human post immediately cancels queued/pending agent wakeups on that thread and resets impasse/budgets | Event Bus |
| **Global & Per-Agent Kill-Switch** | 1-click Pause Agent / Pause All Agents (`423 Locked`) & instant token revocation | AuthN/Middleware Gate |

### 3.6 Human Attention Ergonomics & Zero-Agent Parity

- **3 Calmness Modes:**
  1. **Focus Mode:** Pure Overleaf editor + local PDF. Zero proposal pills, zero comment underlines, zero agent notifications (silently queued into a digest).
  2. **Co-Writing Mode (Default):** Subtle monochrome gutter pills (`◆ 2P`); **Breakpoint-Batched Digests** surface only at natural breakpoints (manual compile, file switch, >90s idle, or clicking "Review Updates").
  3. **Review & Orchestration Mode:** Full inline diff overlays, ABScribe Edition Comparison Deck, Visual PDF Diff, Discussion Board split view, and live deliberation controls.
- **Active Typing Shield (Hard Rule):** Within **15 seconds** of any human keystroke, zero toasts, popovers, or layout shifts may fire anywhere in the editor pane.
- **Zero-Agent Parity:** No onboarding wizard; personal **"Collapse Agent-to-Agent Chatter"** toggle (collapses raw agent debates into Synthesis Cards + Human Decisions); project-level **Owner-Staged ("Sponsor-to-Share")** visibility option; optional **Provenance & Disclosure Report** in History.

### 3.7 Local Compilation, BusyTeX Fallback, Visual PDF Diffs & TexLab

- **Two-Tier Compilation:**
  1. **Primary (`colatex daemon`):** Native **TeX Live / MiKTeX + `latexmk -synctex=1`** (100% IEEE/ACM/NeurIPS/arXiv parity, `biber`, SyncTeX, opt-in `-shell-escape` per trusted project) + optional `tectonic` driver.
  2. **Fallback (Browser Web Worker):** **BusyTeX (`texlyre-busytex`)** with IndexedDB/OPFS package caching and in-browser `synctex-js` for zero-install tablet/reviewer access (clearly flagging `-shell-escape` limitations).
- **Rendered Visual PDF Diffs (BlattBot Pattern):**
  - `colatex daemon` builds unmerged proposals into `build/previews/<proposal_id>/` (reusing cached `.aux`/`.bbl` and hardlinked blobs) and emits `CompileReport` with `baseBuildId` and `pageCountDelta`.
  - Web client fetches both `/builds/:baseBuildId/output.pdf` and `/builds/proposal/:proposalId/output.pdf` locally over loopback, renders paired pages to offscreen PDF.js canvases in a Web Worker, and overlays highlighted visual diff bounding regions alongside a page-budget pill (e.g., `+0.2 pp · Within 9-page limit`).
- **LaTeX Intelligence Progression:** Lightweight Lezer grammar + Web Worker indexer on Day 1 (works offline & in WASM) $\rightarrow$ optional **TexLab LSP** (`ws://127.0.0.1:47821/lsp/texlab` + `codemirror-languageserver`) in Phase 2.

### 3.8 Seven Day-1 LAN-to-WAN Invariants

1. **Real Auth & Scoped Tokens from Day 1:** Pluggable `AuthProvider` (LAN invite/passphrase sessions + SHA-256 hashed `colatex_agt_...` / `colatex_pat_...` Bearer tokens; Phase-3 drop-in OIDC / Tailscale-WhoIs / OAuth 2.1 PKCE + RFC 9728). Never trust unauthenticated identity headers.
2. **Relative URLs & Proxy Readiness:** Zero hardcoded `localhost`/IPs in the SPA; dynamic `ws:`/`wss:` upgrade; honors `X-Forwarded-Proto`; 25-second WebSocket keepalive pings for NAT/Cloudflare/Tailscale tunnels.
3. **HTTPS ↔ Localhost Daemon PNA & Safari Mitigation:** Daemon responds to Chromium **Private Network Access** preflights (`Access-Control-Allow-Private-Network: true` + paired `Access-Control-Allow-Origin`), supports optional localhost TLS (`mkcert`/self-signed), falls back to HTTP SSE/long-polling if Safari blocks `ws://127.0.0.1` from `https://`, and degrades cleanly to BusyTeX WASM if unreachable.
4. **Offline-First Sync & Idempotency:** `y-indexeddb` browser persistence + `Idempotency-Key` on all mutating endpoints (`create_proposal`, `post_discussion`, `merge_proposal`).
5. **Content-Addressed Immutable Blobs:** Figures served at `/api/v1/projects/:projectId/blobs/:sha256` with `Cache-Control: public, max-age=31536000, immutable`.
6. **Zero-Server-Compile Security Boundary:** Hub never executes TeX or untrusted macros (`\write18`), keeping server RAM ~100–250 MB and eliminating remote RCE.
7. **Four Narrow Storage/Bus Interfaces:** Code against `MetadataStore` (SQLite $\rightarrow$ Postgres), `BlobStore` (Local FS $\rightarrow$ S3/R2), `RealtimeBus` (In-process $\rightarrow$ Redis/Hocuspocus Redis), and `GitStore` (Local bare repo $\rightarrow$ Shared NVMe + optional GitHub mirror).

---

## 4. Concrete Tech Stack & Monorepo Layout

### 4.1 Technology Stack

| Layer | Technology & Key Packages | Why |
| :--- | :--- | :--- |
| **Monorepo & Language** | **TypeScript 5.x (strict) + Node.js 22 LTS + pnpm workspaces + Turborepo** | Shared types, Yjs wire protocol, LaTeX merge engine, and `.log` parser across `web`, `server`, and `cli-daemon` with zero code duplication. |
| **Frontend SPA** | **React 19, Vite 6, Tailwind CSS v4, Radix UI, Zustand, TanStack Query v5** | Fast LAN bundle, accessible modals/drawers, crisp 3-domain state separation. |
| **Editor & PDF** | **CodeMirror 6** (`@codemirror/state`, `view`, `merge`, `lint`, `y-codemirror.next`), **PDF.js** (`pdfjs-dist`), `pako` + `synctex-js` | Battle-tested Overleaf editor core, compartment-toggled Focus Mode, double-buffered zero-flicker PDF rendering + SyncTeX. |
| **CRDT & Sync** | **Yjs** (`yjs`, `y-indexeddb`), **`@hocuspocus/server`** + **`@hocuspocus/provider`** | Mature CM6 integration, `Y.RelativePosition` anchors, native multiplexed per-file `Y.Doc`s over one WebSocket, Redis scale-out path. |
| **Hub Server** | **Fastify 5** (or Hono), **Drizzle ORM** + **`better-sqlite3`** (WAL), **`@modelcontextprotocol/sdk`** (Streamable HTTP), system `git` plumbing (`execFile`) | Single-process LAN launch, Postgres-compatible Drizzle schema, official MCP transport, zero-checkout `git merge-tree`. |
| **Local Companion CLI** | **Commander/Clipanion**, `chokidar`, `ws`, `latexmk` / `tectonic` child runner, optional **TexLab** & **`texlyre-busytex`** (Phase 2/3) | Lightweight single CLI (`colatex daemon`, `colatex workspace`, `colatex mcp-stdio`); compiles locally with full TeX Live parity. |
| **Testing & CI** | **Vitest** (unit/merge/guardrail/API tests), **Playwright** (multi-user + mock-agent E2E) | Deterministic verification of CRDT↔Git merges, loop breakers, Active Typing Shield, and SyncTeX. |

### 4.2 Monorepo Layout

```text
agentic_overleaf/
├── package.json                     # pnpm workspace root + Turborepo scripts
├── pnpm-workspace.yaml
├── turbo.json
├── docs/
│   ├── MASTER_PLAN.md               # This canonical architecture & build plan
│   ├── research/
│   │   ├── prior-art.md
│   │   └── hci-multiagent-principles.md
│   └── architecture/
│       ├── sync-vcs-compile.md
│       ├── agent-middleware.md
│       └── frontend-ux.md
├── packages/
│   ├── shared/                      # Canonical TS schemas (Zod + types): Principal, Proposal,
│   │                                # Discussion, CompileReport, Events, MCP tool contracts
│   ├── latex-merge/                 # Stage-2 LaTeX semantic lexer, sentence splitter,
│   │                                # BibTeX entry merger, syntax guard, InkSync claim/ref heuristics
│   └── tex-log-parser/              # 79-col unwrap, file-stack tracker, .log/.blg structured diagnostics
├── apps/
│   ├── server/                      # `colatex serve` single-process Hub Server
│   │   ├── src/
│   │   │   ├── adapters/            # MetadataStore (SQLite), BlobStore (FS), RealtimeBus, GitStore
│   │   │   ├── crdt/                # Hocuspocus server + CRDT<->Git 3-op bridge + minimal-delta merge
│   │   │   ├── vcs/                 # Bare git plumbing, git merge-tree Stage 1, ClashGroup index
│   │   │   ├── middleware/          # AuthN, RBAC intersection, Territory Preemption, Guardrails, Audit
│   │   │   ├── kernel/              # Command dispatcher: Proposals, Comments, SOP Discussions, Diagnostics
│   │   │   ├── api/                 # REST /api/v1, WS/SSE Event Bus, Git Smart HTTP
│   │   │   └── mcp/                 # Streamable HTTP /mcp + subscriptions/listen (+ Phase-3 A2A)
│   │   └── drizzle/                 # SQL migrations (SQLite WAL, PG-portable DDL)
│   ├── web/                         # React 19 + Vite 6 + CodeMirror 6 + PDF.js SPA
│   │   └── src/
│   │       ├── stores/              # Domain 1 (Yjs), Domain 2 (Query+Events), Domain 3 (Zustand)
│   │       ├── editor/              # CM6 extensions (yCollab, gutters, overlays, typing shield, Focus)
│   │       ├── pdf/                 # Double-buffered PDF.js, SyncTeX, Visual PDF Diff worker, BusyTeX
│   │       ├── features/            # Proposals/ClashResolver, Comments, DiscussionBoard, History, Agents
│   │       └── components/          # AppShell, TopBar, CalmnessMode switcher, ConnectAgentModal
│   └── cli-daemon/                  # `colatex` CLI: `daemon`, `workspace`, `mcp-stdio`, `propose`
│       └── src/
│           ├── daemon/              # Loopback HTTP/WS (127.0.0.1:47821), PNA/TLS, SyncTeX, PDF serve
│           ├── compiler/            # latexmk / tectonic runner, .fls tracker, preview overlay builder
│           ├── worktree/            # Adapter B isolated Git worktrees + .colatex/ sidecar sync
│           └── mcp-bridge/          # stdio <-> Streamable HTTP proxy for legacy MCP harnesses
└── tests/
    └── e2e/                         # Playwright multi-human + simulated MCP/CLI agent integration suite
```

### 4.3 Scope Discipline (Preventing MVP Bloat)

To ship a rock-solid, daily-usable editor fast, **Phase 1 explicitly defers**:
- OAuth 2.1 / OIDC / PostgreSQL / Redis / S3 cloud adapters (keep interfaces clean, implement only SQLite + Local FS + LAN invite/Bearer tokens in Phase 1).
- A2A interoperability cards and outbound webhooks (REST + SSE + MCP Streamable HTTP cover 95% of real harnesses first).
- TexLab LSP proxy and BusyTeX WASM worker (Day-1 Web Worker LaTeX indexer + native `colatex daemon` `latexmk` deliver immediate academic fidelity).
- `co-editor` opt-in live editing (Phase 1 ships strictly with `observer`, `reviewer`, and `proposer`—the safe default—adding scoped `co-editor` + Territory Preemption once core proposals are battle-tested).

---

## 5. Phased Implementation Roadmap

### Phase 1: Core Collaborative LaTeX Editor + Local Compile + Agent Proposals (MVP)
**Goal:** A LAN-first Overleaf-class real-time editor where 2+ humans co-edit live, compile locally with `latexmk` + SyncTeX, and safely connect external MCP/REST agents to submit, verify, and merge isolated Proposals without ever overwriting live text.

- **Milestones:**
  1. **Foundation & Storage (`packages/shared`, `apps/server`):** Monorepo scaffold, Drizzle SQLite WAL schema, bare Git repo plumbing, SHA-256 BlobStore, LAN invite auth + scoped Bearer tokens (`colatex_agt_...`, `colatex_pat_...`), and immutable `audit_events`.
  2. **Live CRDT & Editor Core (`apps/server/crdt`, `apps/web`):** Hocuspocus multiplexed per-file `Y.Doc` sync, `y-indexeddb` offline persistence, 3-pane React + CodeMirror 6 workspace, file tree/outline Web Worker indexer, anchored inline comments (`Y.RelativePosition` + `TextQuoteSelector`).
  3. **Local Companion Daemon (`apps/cli-daemon`):** `colatex daemon` on `127.0.0.1:47821` (with PNA headers + pairing secret), Yjs file mirror, native `latexmk -synctex=1` runner, `packages/tex-log-parser` structured diagnostics, double-buffered PDF.js viewer, and bidirectional SyncTeX click-to-jump.
  4. **Proposals, Stage-1 Merge & MCP Adapter:** `refs/proposals/<id>` creation/update/accept/reject, mandatory `rationale`, basic InkSync badges (compile + `\cite`/`\ref` check), minimal-delta `Git -> CRDT` merge injection with Git attribution trailers, Streamable HTTP `/mcp` + `colatex mcp-stdio`, `Connect Your Agent` modal, and Focus/Co-Writing calmness toggle + 15s Active Typing Shield.
- **Verifiable Acceptance Criteria:**
  - Two browsers on a LAN edit `main.tex` simultaneously at <50 ms latency with live cursors; disconnecting Wi-Fi and reconnecting merges offline edits cleanly.
  - Editing a `.tex` file triggers local `latexmk` rebuild in <1.5 s (cached) with zero PDF canvas white-flash and accurate forward/inverse SyncTeX jump; hub server executes zero TeX processes.
  - Connecting Claude Code / Antigravity / Codex via `/mcp` creates an isolated Proposal with rationale; accepting it injects minimal CRDT deltas (keeping active human cursors & inline comments anchored) and writes a 2-parent Git commit with `Proposed-by-Agent` + `Approved-by` trailers.
  - A zero-agent user opens the project URL and edits/comments/reviews proposals with zero agent setup prompts or AI chrome.

### Phase 2: Multi-Agent Deliberation SOP, Visual PDF Diffs, Semantic Clash Resolver & CLI Worktrees
**Goal:** Full multi-agent + multi-human simultaneous-edition mastery—resolving competing paragraph edits visually and running structured, spam-free multi-agent review rounds.

- **Milestones:**
  1. **Stage-2 LaTeX/BibTeX Semantic Merge Engine (`packages/latex-merge`):** Sentence/math/citation/table lexer, `.bib` entry-level merger, syntax guard, pairwise `ClashGroup` interval index, and ABScribe-style **Edition Comparison Deck + 3-Way Clash Resolver** (all 5 actions, including *Ask Agent to Synthesize* -> child proposal).
  2. **Rendered Visual PDF Diffs:** `colatex daemon` builds unmerged proposals into `previews/<id>/` with `pageCountDelta`; Web Worker renders base vs. proposal PDF.js canvas diffs with highlighted change regions inside the Proposal Inspector and History views.
  3. **Structured Discussion Board & Anti-Chaos SOP:** Paper-level Discussion Board + 1-click *Promote Comment to Board* + *Spawn Proposal*; `BLIND_PROPOSE` Round-1 peer-hiding; pinned **Synthesis Card**; 7 discourse acts + non-turn `+1` endorsements; deterministic turn budgets (`6`/`2`), agent `@all` ban, ping-pong & diff-oscillation breakers, 15s diagnostic storm gate, and Human Priority Interception.
  4. **Adapter B (Local Git/FS Worktree Bridge) & Calmness Polish:** `colatex workspace open` isolated worktrees + `.colatex/` sidecar files; full 3 Calmness Modes + Breakpoint-Batched Digests; *Owner-Staged / Sponsor-to-Share* visibility; *Collapse Agent-to-Agent Chatter* filter; Provenance & Disclosure Report export.
- **Verifiable Acceptance Criteria:**
  - Two agents concurrently rewrite different sentences in the same single-line paragraph and append distinct entries to `refs.bib` $\rightarrow$ auto-merged cleanly with zero false-positive conflict; overlapping edits to the same sentence group into a `ClashGroup` with zero `<<<<<<<` markers in live `.tex`.
  - Proposal Inspector displays side-by-side `.tex` diff AND rendered **Visual PDF Diff** highlighting changed regions + exact page-count delta (`+0.15 pp`).
  - Starting a 2-agent review round in `blind_propose` hides Agent A's post from Agent B until both submit (or deadline); simulated ping-pong loop (`A->B->A->B`) automatically freezes with `impasse_detected` and pins a Synthesis Card; human reply cancels pending agent turns immediately.
  - A shell-only CLI agent (e.g., Aider/script) edits `.tex` files inside `colatex workspace open` and auto-publishes a reviewable Proposal without ever touching `main`.

### Phase 3: Remote/WAN Hardening, Zero-Install BusyTeX, TexLab LSP & Advanced Verification
**Goal:** Seamless remote multi-institution collaboration over HTTPS/WAN, zero-install browser preview, IDE-grade LaTeX intelligence, and optional multi-node cloud deployment.

- **Milestones:**
  1. **WAN & Auth Upgrades:** OAuth 2.1 + PKCE + RFC 9728 Protected Resource Metadata for `/mcp`; OIDC / Tailscale-WhoIs `AuthProvider`; Tailscale Serve & Cloudflare Tunnel turnkey deployment recipes; `colatex daemon` localhost TLS (`mkcert`) + SSE fallback for Safari HTTPS $\rightarrow$ loopback.
  2. **Zero-Install BusyTeX WASM Fallback & TexLab LSP:** In-browser `texlyre-busytex` Web Worker compiler with IndexedDB/OPFS cache and `synctex-js` for reviewers without TeX Live; optional `TexLab` LSP JSON-RPC proxy inside `colatex daemon` wired to CodeMirror 6.
  3. **Scoped `co-editor` + Territory Preemption & Academic Verification:** Opt-in section-scoped `co-editor` capability with automatic downgrade on human cursor entry (+60s cooldown); InkSync novel-claim/numeric-diff heuristics + optional Crossref/OpenAlex `.bib` verification tool; optional A2A Agent Card + signed outbound webhooks.
  4. **Multi-Node Cloud Adapters (Optional):** PostgreSQL `MetadataStore`, S3/R2 `BlobStore`, and `@hocuspocus/extension-redis` `RealtimeBus`.
- **Verifiable Acceptance Criteria:**
  - Remote collaborator connects over `https://papers.lab.org` (Cloudflare Tunnel / Tailscale Serve) from Chrome, Firefox, and Safari: local daemon connects seamlessly (via PNA/TLS/SSE) OR falls back automatically to BusyTeX WASM preview in-browser.
  - External MCP client completes OAuth 2.1 PKCE consent flow with scoped path restrictions; opt-in `co-editor` agent auto-downgrades to a Proposal within <100 ms when a human clicks into its leased section.
  - Swapping SQLite/FS/EventEmitter config to PostgreSQL/S3/Redis passes the full E2E suite without modifying domain kernel code.

---

## 6. Key Open Decisions for User Approval

Before kicking off Phase 1 implementation, please weigh in on these **6 high-impact decisions**:

1. **Project & CLI Name:**
   - **Recommended:** **`CoLaTeX`** (`colatex` CLI/daemon).
   - *Alternatives:* `TexHub`, `OverAgent`, or a custom name of your choice.
2. **Server & Daemon Runtime (Node.js 22 LTS vs. Bun):**
   - **Recommended:** **Node.js 22 LTS + pnpm** (maximum ecosystem stability for `better-sqlite3`, `@hocuspocus/server`, and cross-platform Linux/macOS/Windows packaging, with Node SEA / `pkg` for single-binary distribution).
   - *Alternative:* **Bun** (faster single-binary `bun build --compile` and built-in `bun:sqlite`, with slightly higher edge-case risk on native/WS ecosystem packages).
3. **Default Proposal Visibility for Agent Edits:**
   - **Recommended:** **`team_visible`** by default for small lab teams (verified proposals appear as calm gutter pills for all co-authors), with a 1-click project/personal switch to **`owner_staged` ("Sponsor-to-Share")** for larger or AI-skeptical co-author groups.
   - *Alternative:* Default to `owner_staged` everywhere so teammates never see unvetted agent proposals until the owning human clicks "Share".
4. **Phase 1 Scope Boundary for Visual PDF Diffs & BusyTeX WASM:**
   - **Recommended:** Keep **Phase 1 laser-focused** on native `colatex daemon` (`latexmk` + SyncTeX + live PDF + proposal preview PDF), introducing **Visual PDF Diffs** in early Phase 2 and **BusyTeX WASM** in Phase 3.
   - *Alternative:* Pull **Visual PDF Diffs** directly into Phase 1 MVP if side-by-side rendered PDF diffing (the core BlattBot UX win) is a must-have for your very first dogfooding paper.
5. **Local Daemon Transport Security Under HTTPS (Safari Compatibility):**
   - **Recommended:** Ship **PNA headers + HTTP loopback (`127.0.0.1:47821`)** in Phase 1 (works cleanly on LAN HTTP and on WAN HTTPS in Chrome/Firefox), and add automated **`mkcert` localhost TLS** + SSE fallback in Phase 3 for Safari HTTPS users.
   - *Question:* Do you or key co-authors primarily use **Safari** over remote HTTPS early on? If yes, we should pull localhost TLS into Phase 1/2.
6. **Open-Source License:**
   - **Recommended:** **Apache-2.0** (permissive + explicit patent grant, ideal for academic labs and institutional adoption) or **MIT** (maximally simple).
   - *Alternative:* **AGPL-3.0** (if you specifically want strong network copyleft).
