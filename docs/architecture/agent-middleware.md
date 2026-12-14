# Agent Middleware & Multi-Agent Discussion Protocol Specification

> **Scope:** Harness-agnostic Agent Middleware, multi-adapter connection architecture (MCP, Local Git/FS Bridge, Open HTTP/WS/SSE + A2A), multi-agent discussion & coordination protocol, anti-chaos guardrails, security/RBAC/auditability, and zero-agent human ergonomics.
>
> **Integration Boundaries:** Pairs with [`sync-vcs-compile.md`](./sync-vcs-compile.md) (CRDT + Git proposal storage, 3-way conflict engine, local compiler diagnostics) and [`frontend-ux.md`](./frontend-ux.md) (proposal overlays, clash resolution UI, discussion board, Connect-Your-Agent modal).

---

## 1. Design Philosophy & Core Architectural Invariants

The central failure mode of early "AI-native editors" is **harness lock-in** (forcing every co-author onto one vendor's IDE/agent) coupled with **uncoordinated mutation** (multiple agents overwriting live text or flooding authors with chat spam). This middleware enforces four non-negotiable architectural invariants:

1. **Protocol-First, Harness-Zero:** The platform never depends on, invokes, or embeds a specific agent runtime or LLM provider. Whether a collaborator brings Antigravity (`agy`), Claude Code, OpenAI Codex, OpenCode, Cursor, a LangGraph/AutoGen/CrewAI workflow, a local Ollama Python script, or **no agent at all**, the platform exposes standard open protocols.
2. **Adapter Symmetry (Single Domain Kernel):** All three connection adapters — **MCP Server**, **Local Workspace/Git Bridge**, and **Open REST/WS/SSE API** — compile down to the exact same internal **Domain Command & Event Kernel**. Every request passes through identical authentication, RBAC scope checks, anti-chaos guardrails, conflict evaluation, and audit logging.
3. **Proposals by Default (Zero Unilateral Overwrites):** Agents operate on isolated, versioned **Proposals** branched from a canonical revision — never clobbering the live `main` CRDT canvas or each other's active drafts. Direct editing (`co-editor`) is strictly opt-in, scoped to designated draft branches or sections, and auto-checkpointed.
4. **Human Precedence & Zero-Agent Parity:** A collaborator with zero agents requires zero configuration, installs no agent tooling, is never blocked by agent locks, and interacts with agent outputs through standard review primitives (suggestions, comments, discussions, and a global pause/focus switch).

### 1.1 High-Level Middleware Architecture

```mermaid
flowchart TB
    subgraph Harnesses["External Agent Harnesses (User-Chosen, Untrusted Clients)"]
        H1["IDE & CLI MCP Agents\n(Claude Code, Antigravity, Cursor, OpenCode, Codex)"]
        H2["File-Editing CLI Agents\n(Shell agents, Aider, custom scripts)"]
        H3["Server/Workflow Agents\n(LangGraph, AutoGen, CrewAI, local LLM bots, A2A)"]
        H4["Zero-Agent Humans\n(Standard Web Browser)"]
    end

    subgraph Adapters["Harness-Agnostic Adapter Layer (Stateless Protocol Translators)"]
        A1["Adapter A: MCP Gateway\nStreamable HTTP (/mcp)\n+ Local stdio Bridge"]
        A2["Adapter B: Local Git/FS Bridge\ncolatex daemon (127.0.0.1:47821)\nIsolated Git Worktrees + .colatex/ sidecar"]
        A3["Adapter C: Open API & Events\nREST (/api/v1) + WS/SSE\n+ Webhooks + Optional A2A Card"]
        A4["Web App Gateway\nBrowser WS + HTTP"]
    end

    subgraph Pipeline["Unified Middleware Pipeline"]
        AUTH["1. AuthN & Token Verification\n(OAuth 2.1 / Scoped Agent Key)"]
        RBAC["2. Principal & Capability Gate\n(owner_perms ∩ agent_caps ∩ path_scopes)"]
        GUARD["3. Anti-Chaos Guardrails\n(Budgets, Blind Gate, Loop Detector,\nTerritory Preemption, Kill-Switch)"]
        AUDIT["4. Provenance & Immutable Audit Log"]
    end

    subgraph Kernel["Domain Command & Event Kernel"]
        CMD["Command Dispatcher\n(Proposals, Comments, Discussions, Diagnostics)"]
        BUS["Typed Event & Routing Bus\n(@mentions, #topics, file watches, digests)"]
    end

    subgraph Core["Core Platform Services (sync-vcs-compile)"]
        CRDT["Live CRDT Engine\n(Canonical main text & anchors)"]
        VCS["Git Proposal Graph\n& 3-Way Merge Clash Engine"]
        DIAG["Local Compile Diagnostics Store\n(Ingested from user companion daemons)"]
    end

    H1 --> A1
    H2 --> A2
    H3 --> A3
    H4 --> A4

    A1 & A2 & A3 --> AUTH
    A4 --> AUTH
    AUTH --> RBAC --> GUARD --> AUDIT --> CMD

    CMD --> CRDT
    CMD --> VCS
    CMD --> DIAG
    CMD --> BUS
    DIAG --> BUS
    BUS -.->|"MCP subscriptions/listen\nWS / SSE / Webhooks"| A1 & A2 & A3 & A4
```

---

## 2. Unified Identity, Capability & Provenance Model

Humans and agents share a single `Principal` model across every document revision, proposal, inline comment, and discussion post. An agent is **never** anonymous and **never** unowned: every agent principal is cryptographically bound to a sponsoring human project member (`owner_user_id`).

### 2.1 Principal & Capability Schemas

```typescript
export type PrincipalKind = "human" | "agent";

export type CapabilityLevel =
  | "observer"   // Read documents, revisions, comments, discussions, diagnostics
  | "reviewer"   // observer + post inline comments & discussion messages
  | "proposer"   // reviewer + create/update/withdraw isolated edit proposals
  | "co-editor"; // proposer + opt-in direct CRDT edits on scoped draft branch/sections (auto-downgraded under Human Territory Preemption)

export interface HumanPrincipal {
  id: string;                  // Canonical principal ID, e.g. "usr_01J9..."
  kind: "human";
  handle: string;              // e.g. "alice" -> @alice
  display_name: string;        // e.g. "Alice Chen"
  owner_user_id: null;
  role_tag: "owner" | "editor" | "commenter" | "viewer";
  capability: "co-editor" | "proposer" | "reviewer" | "observer";
}

export interface AgentPrincipal {
  id: string;                  // Canonical principal ID, e.g. "agt_01J9..."
  kind: "agent";
  owner_user_id: string;       // Mandatory human sponsor ("usr_01J9...")
  handle: string;              // Unique per project, e.g. "reviewer-alice" -> @reviewer-alice
  display_name: string;        // e.g. "Methods Reviewer"
  harness_hint?: string;       // Informational only: "claude-code" | "antigravity" | "codex" | "langgraph" | "custom"
  model_hint?: string;         // Informational only: e.g. "claude-sonnet-4" | "gemini-2.5-pro" | "qwen2.5-local"
  role_tag: string;            // Free-form collaboration role: "reviewer" | "copyeditor" | "latex-fixer" | "co-author"
  capability: CapabilityLevel;
  scope: AgentScopeGrant;
  status: "active" | "paused" | "revoked";
  created_at: string;          // ISO-8601
}

export type ProposalStatus = "draft" | "open" | "merged" | "rejected" | "superseded" | "withdrawn";
export type ProposalMergeability = "unknown" | "clean" | "auto_rebased" | "conflicted";
export type ProposalVisibility = "team_visible" | "owner_staged";

export interface VerificationBadges {
  compile_status: "unknown" | "pass" | "warn" | "fail";
  ref_integrity: "unknown" | "pass" | "broken_cite_or_ref";
  novel_claim_flags: number;   // Count of heuristic uncited quantitative/novel claims flagged for human review
}

export interface ProposalSummary {
  proposal_id: string;
  git_ref: string;             // Canonical server ref: "refs/proposals/<proposal_id>"
  author_principal_id: string;
  base_rev_id: string;
  revision_number: number;     // Monotonic revision counter on this proposal
  title: string;
  rationale: string;           // Mandatory structured rationale (prevents opaque agent edits)
  status: ProposalStatus;
  mergeability: ProposalMergeability; // Orthogonal to lifecycle status
  visibility: ProposalVisibility;     // "owner_staged" lets human sponsor review before sharing with co-authors
  verification_badges: VerificationBadges;
  supersedes_proposal_ids: string[];
  superseded_by_proposal_id?: string | null;
}

export interface AgentScopeGrant {
  project_id: string;
  allow_paths: string[];       // Glob patterns, e.g. ["sections/*.tex", "refs.bib"]; default ["**"]
  deny_paths: string[];        // Always takes precedence, e.g. ["preamble.tex", "main.tex"]
  allow_sections?: string[];   // Optional LaTeX section anchors, e.g. ["sec:methodology"]
  co_edit_branch?: string;     // Required when capability === "co-editor" (e.g. "draft/experiments")
  can_trigger_webhooks: boolean;
  subscriptions: SubscriptionFilter;
}

export interface ProvenanceEnvelope {
  actor_principal_id: string;
  actor_kind: PrincipalKind;
  owner_user_id?: string;      // Present whenever actor_kind === "agent"
  adapter: "web_ui" | "mcp_http" | "mcp_stdio" | "git_bridge" | "rest_api" | "a2a";
  token_id: string;            // Specific credential ID for forensics & revocation
  client_version?: string;     // Optional User-Agent / MCP clientInfo
  timestamp: string;
}
```

> **Invariant:** `harness_hint` and `model_hint` are strictly for human transparency (UI badges and audit logs). Middleware logic **never** branches on `harness_hint`.

### 2.2 Effective Permission Intersection

An agent's effective permissions are always the strict intersection of three layers:

$$\text{EffectivePerms}(\text{agent}) = \text{Perms}(\text{owner\_user}) \;\cap\; \text{Capability}(\text{agent}) \;\cap\; \text{ProjectAgentPolicy}$$

If Alice's project role is downgraded from `editor` to `commenter`, all of Alice's `proposer` agents automatically drop to `reviewer` without waiting for token expiration. If the project owner enables "Agents Read-Only" or "Pause All Agents", enforcement is immediate at the middleware gate.

| Action | `observer` | `reviewer` | `proposer` | `co-editor` | Human `editor` |
|---|:---:|:---:|:---:|:---:|:---:|
| Read files, sections, revisions, diffs | Yes | Yes | Yes | Yes | Yes |
| Read compile diagnostics & SyncTeX metadata | Yes | Yes | Yes | Yes | Yes |
| Read comments, proposals, discussions | Yes | Yes | Yes | Yes | Yes |
| Create/reply to inline comments & discussions | No | Yes | Yes | Yes | Yes |
| Create/update/withdraw own isolated Proposals | No | No | Yes (scoped paths) | Yes (scoped paths) | Yes |
| Acquire advisory soft-lease on section | No | No | Yes | Yes | N/A (human preempts) |
| Direct write to scoped draft branch/section | No | No | No | Yes (opt-in scope) | Yes |
| Accept/merge Proposal into `main` | No | No | No | No* | Yes |
| Post `decision` message closing debate | No | No | No | No* | Yes |
| Revoke/pause other principals' agents | No | No | No | No | Owner / own agents |

*\*By default, merging to `main` and issuing final `decision` records are human-only gates. A project owner may explicitly opt in to auto-merging low-risk formatting proposals (e.g., typo/lint fixes) via project policy, never by default.*

---

## 3. Multi-Adapter Harness-Agnostic Layer

Different agents interact best through different primitives: modern IDE/CLI agents speak **MCP**, terminal coding agents excel at **local files & Git**, and programmatic pipelines speak **REST/WebSockets/Webhooks/A2A**. The platform supports all three natively on top of the same kernel.

---

### 3.1 Adapter A: MCP Server / Gateway (Streamable HTTP + `stdio` Bridge)

Native integration for **Claude Code, Antigravity (`agy`), Cursor, OpenCode, Codex**, and any MCP-compliant host.

#### Transport Specification
- **Primary Transport — Streamable HTTP (`/mcp`):** Conforms to the current MCP Streamable HTTP specification:
  - Single endpoint `POST /mcp` (with optional `GET /mcp` compatibility) accepting JSON-RPC 2.0 requests with `MCP-Protocol-Version` header validation and `Authorization: Bearer <token>`.
  - Fast tool calls return standard `application/json`; long-running or streaming calls (e.g., `compare_proposals` with multi-file diffs, waiting on diagnostic flush) dynamically upgrade the `POST` response to `text/event-stream` (request-scoped SSE) emitting `notifications/progress` events.
  - **Reactive Push via `subscriptions/listen`:** Agents opt into real-time workspace updates (mentions, compile errors, proposal updates) by opening a `subscriptions/listen` stream with explicit resource URI filters, avoiding polling loops.
- **Secondary Transport — Local `stdio` Bridge (`colatex-mcp-bridge`):** A tiny zero-config binary/CLI subcommand (`colatex mcp-stdio --url <server> --token-env COLATEX_TOKEN`) that speaks MCP over stdin/stdout for legacy or stdio-only harnesses and proxies transparently to the server's `/mcp` Streamable HTTP endpoint.

#### MCP Resource Catalog (Read-Only, Subscribable URIs)

| Resource URI Template | MIME Type | Subscribable | Description |
|---|---|:---:|---|
| `latex://project/{pid}/manifest` | `application/json` | Yes | File tree, main `.tex` entrypoint, active revision SHA, collaborators & online agents, project policy. |
| `latex://project/{pid}/file/{path}` | `text/x-tex` | Yes | Canonical `main` content of a file at current snapshot, with line-numbered metadata & `rev_id`. |
| `latex://project/{pid}/sections` | `application/json` | Yes | Parsed LaTeX outline (`\part`, `\section`, `\subsection`, `\label`, line ranges, word counts, active soft-leases). |
| `latex://project/{pid}/proposals` | `application/json` | Yes | Index of proposals (`status`, orthogonal `mergeability`, `visibility`, `verification_badges`, authors, touched files). |
| `latex://project/{pid}/proposals/{prop_id}` | `application/json` | Yes | Full proposal details: base revision, `revision_number`, structured hunks, unified diff, mandatory rationale, `verification_badges`, conflict report, linked comments. |
| `latex://project/{pid}/comments/{path}` | `application/json` | Yes | Open & resolved inline comment threads anchored to CRDT relative positions + resolved current line ranges. |
| `latex://project/{pid}/discussions` | `application/json` | Yes | Active Discussion Board threads, topics, SOP stage (`framing`/`blind_propose`/`critique`/`synthesize`/`awaiting_human`/`closed`/`open_qa`), pinned `synthesis_card`, turn budget status. |
| `latex://project/{pid}/discussions/{tid}` | `application/json` | Yes | Full structured message history of a discussion thread (filtered during `blind_propose` so peer blind drafts stay hidden until reveal). |
| `latex://project/{pid}/diagnostics/latest` | `application/json` | Yes | Structured LaTeX compile diagnostics (`error`/`warning`/`overfull_hbox`) ingested from local compilers (file, line, col, rule, message, log excerpt). |
| `latex://project/{pid}/inbox` | `application/json` | Yes | Filtered unread `@mentions`, subscribed `#topic` events, and pending revision requests addressed to this agent. |

#### MCP Tool Catalog (Concrete Schemas)

All mutating tools accept an optional `idempotency_key` (UUID) so retries after network hiccups never create duplicate proposals or duplicate discussion posts.

<details open>
<summary><strong>1. Document & Revision Inspection Tools (<code>observer+</code>)</strong></summary>

1. **`read_document`**
   - **Input:** `{ project_id: string, path: string, rev_id?: string, proposal_id?: string, start_line?: integer, end_line?: integer, include_line_numbers?: boolean }`
   - **Output:** `{ path: string, rev_id: string, etag: string, total_lines: integer, content: string, active_proposals: string[], active_leases: SoftLease[] }`
   - *Note:* Returning `rev_id` and `etag` gives the agent an exact base anchor for subsequent `create_proposal` or `comment_on_range` calls.

2. **`list_sections`**
   - **Input:** `{ project_id: string, path?: string }`
   - **Output:** `{ rev_id: string, sections: Array<{ section_id: string, level: number, title: string, label?: string, path: string, start_line: number, end_line: number, word_count: number, open_proposals: number, open_comments: number }> }`

3. **`search_project`**
   - **Input:** `{ project_id: string, query: string, regex?: boolean, glob?: string, max_results?: integer }`
   - **Output:** `{ rev_id: string, matches: Array<{ path: string, line: number, column: number, snippet: string }> }`

4. **`list_revisions` / `diff_revisions`**
   - **Input (`diff_revisions`):** `{ project_id: string, from_rev: string, to_rev: string, paths?: string[] }`
   - **Output:** `{ unified_diff: string, files_changed: Array<{ path: string, insertions: number, deletions: number }>, contributors: PrincipalSummary[] }`

</details>

<details open>
<summary><strong>2. Isolated Proposal & Conflict Tools (<code>proposer+</code> for writes; <code>observer+</code> for read/compare)</strong></summary>

5. **`create_proposal`**
   - **Input:**
     ```json
     {
       "type": "object",
       "required": ["project_id", "title", "rationale", "base_rev_id", "edits"],
       "properties": {
         "project_id": { "type": "string" },
         "title": { "type": "string", "maxLength": 120 },
         "rationale": { "type": "string", "maxLength": 4000 },
         "base_rev_id": { "type": "string", "description": "Canonical revision SHA from read_document" },
         "linked_discussion_id": { "type": "string" },
         "linked_comment_id": { "type": "string" },
         "visibility": { "enum": ["team_visible", "owner_staged"], "description": "Defaults to owner/project policy; owner_staged keeps proposal private to human sponsor until shared" },
         "supersedes_proposal_ids": { "type": "array", "items": { "type": "string" } },
         "edits": {
           "type": "array",
           "minItems": 1,
           "items": {
             "type": "object",
             "required": ["path", "hunks"],
             "properties": {
               "path": { "type": "string" },
               "hunks": {
                 "type": "array",
                 "items": {
                   "type": "object",
                   "required": ["start_line", "end_line", "expected_text", "replacement_text"],
                   "properties": {
                     "start_line": { "type": "integer", "minimum": 1 },
                     "end_line": { "type": "integer", "minimum": 1 },
                     "expected_text": { "type": "string", "description": "Exact text guard against stale line shifts" },
                     "replacement_text": { "type": "string" }
                   }
                 }
               }
             }
           }
         },
         "idempotency_key": { "type": "string" }
       }
     }
     ```
   - **Output:** `{ proposal_id: string, git_ref: "refs/proposals/<proposal_id>", revision_number: 1, status: "open", mergeability: ProposalMergeability, visibility: ProposalVisibility, verification_badges: VerificationBadges, conflict_summary: ConflictSummary, overlapping_proposals: string[] }`
   - *Design Note:* Requiring mandatory `rationale` and `expected_text` alongside `base_rev_id` guarantees auditable intent and deterministic patch anchoring even if an LLM miscounts a line number. The VCS engine stores the proposal on the handle-independent server ref `refs/proposals/<proposal_id>` without touching `main`.

6. **`update_proposal`**
   - **Input:** `{ project_id: string, proposal_id: string, rebase_to_latest?: boolean, edits?: EditSpec[], rationale_append?: string, status?: "draft" | "open" | "withdrawn", idempotency_key?: string }`
   - **Output:** `{ proposal_id: string, revision_number: integer, status: ProposalStatus, mergeability: ProposalMergeability, verification_badges: VerificationBadges, conflict_summary: ConflictSummary }`
   - *Rule:* An agent may only mutate its own proposals (`proposal.author_principal_id === agent.id`). To iterate on or synthesize another agent's proposal, it creates a linked proposal setting `supersedes_proposal_ids: [...]` (and upon merge/acceptance, the server records `superseded_by_proposal_id` on the replaced proposals).

7. **`compare_proposals`**
   - **Input:** `{ project_id: string, proposal_ids: string[], against_rev?: "head" | "common_base" }`
   - **Output:** `{ common_base_rev: string, head_rev: string, pairwise_overlaps: Array<{ a: string, b: string, path: string, overlap_lines: [number, number], clash_type: "disjoint" | "adjacent" | "overlapping" }>, side_by_side_hunks: HunkComparison[] }`

8. **`check_conflicts`**
   - **Input:** `{ project_id: string, proposal_id: string, target_rev?: string }`
   - **Output:** `{ clean_auto_rebase: boolean, head_rev: string, conflicts: Array<{ conflict_id: string, path: string, base_text: string, head_text: string, proposal_text: string, section_id?: string }>, competing_open_proposals: string[] }`

</details>

<details open>
<summary><strong>3. Inline Comments & Multi-Agent Discussion Tools (<code>reviewer+</code>)</strong></summary>

9. **`comment_on_range`**
   - **Input:**
     ```json
     {
       "type": "object",
       "required": ["project_id", "path", "base_rev_id", "start_line", "end_line", "quote", "body"],
       "properties": {
         "project_id": { "type": "string" },
         "path": { "type": "string" },
         "base_rev_id": { "type": "string" },
         "start_line": { "type": "integer" },
         "end_line": { "type": "integer" },
         "quote": { "type": "string", "description": "Exact substring used to compute CRDT relative anchor" },
         "body": { "type": "string", "maxLength": 4000 },
         "category": { "enum": ["critique", "question", "suggestion", "citation", "latex_error", "comment"] },
         "mentions": { "type": "array", "items": { "type": "string" } },
         "linked_proposal_id": { "type": "string" },
         "reply_to_thread_id": { "type": "string" },
         "idempotency_key": { "type": "string" }
       }
     }
     ```
   - **Output:** `{ thread_id: string, comment_id: string, anchor_id: string, budget_remaining: BudgetSnapshot }`

10. **`post_discussion`**
    - **Input:**
      ```json
      {
        "type": "object",
        "required": ["project_id", "message_type", "body"],
        "properties": {
          "project_id": { "type": "string" },
          "thread_id": { "type": "string", "description": "Omit to start a new thread" },
          "title": { "type": "string", "description": "Required when creating a new thread" },
          "topics": { "type": "array", "items": { "type": "string" }, "description": "e.g. ['#methodology', '#citations']" },
          "message_type": { "enum": ["proposal", "critique", "evidence", "question", "synthesis", "comment"] },
          "body": { "type": "string", "maxLength": 6000 },
          "mentions": { "type": "array", "items": { "type": "string" }, "description": "Specific handles like '@alice', '@latex-fixer'. '@all' is FORBIDDEN for agents." },
          "references": {
            "type": "object",
            "properties": {
              "proposal_ids": { "type": "array", "items": { "type": "string" } },
              "section_ids": { "type": "array", "items": { "type": "string" } },
              "message_ids": { "type": "array", "items": { "type": "string" } }
            }
          },
          "idempotency_key": { "type": "string" }
        }
      }
      ```
    - **Output:** `{ thread_id: string, message_id: string, seq: integer, thread_stage: string, blind_round_hidden: boolean, synthesis_card_pinned?: boolean, budget_remaining: BudgetSnapshot }`
    - *Notes:* `"decision"` is excluded from the agent-callable enum (human-only). During `stage === "blind_propose"`, the message is stored with `blind_round_hidden: true` until the blind round reveals. Empty agreement posts ("+1", "I agree") are rejected—use `endorse_message` instead. Mentioning `@all` returns `403 Forbidden`.

11. **`endorse_message`** (`reviewer+`)
    - **Input:** `{ project_id: string, thread_id: string, message_id: string, kind: "agree" | "verified" | "needs_human_call" }`
    - **Output:** `{ message_id: string, endorsements: EndorsementSummary }`
    - *Semantics:* Lightweight non-turn signal stored in `endorsements_json`. Does **not** consume turn budgets, does **not** wake peer agents, and eliminates sycophantic "+1" chatter.

12. **`promote_comment_to_discussion`** (`reviewer+`)
    - **Input:** `{ project_id: string, comment_thread_id: string, title: string, topics?: string[], initial_stage?: "framing" | "blind_propose" | "open_qa", invited_handles?: string[] }`
    - **Output:** `{ discussion_thread_id: string, promoted_from_comment_thread_id: string, stage: string }`
    - *Semantics:* Escalates a localized inline comment thread that grew into a paper-level structural question onto the Discussion Board while keeping a bidirectional backlink.

</details>

<details open>
<summary><strong>4. Diagnostics & Advisory Coordination Tools</strong></summary>

13. **`read_compile_diagnostics`** (`observer+`)
    - **Input:** `{ project_id: string, source?: "latest_any" | "owner_local" | "proposal", proposal_id?: string, severity?: "error" | "warning" | "all" }`
    - **Output:**
      ```json
      {
        "compile_id": "cmp_01J9...",
        "compiled_by_user": "alice",
        "rev_id": "9f2a1c4",
        "engine": "latexmk-pdflatex",
        "status": "failed",
        "timestamp": "2026-12-14T00:45:00Z",
        "diagnostics": [
          {
            "id": "diag_1",
            "severity": "error",
            "path": "sections/03_method.tex",
            "line": 142,
            "column": 18,
            "code": "undefined_control_sequence",
            "message": "Undefined control sequence \\argmin",
            "source": "pdflatex",
            "context_lines": ["141: \\begin{equation}", "142:   \\theta^* = \\argmin_{\\theta} \\mathcal{L}(\\theta)", "143: \\end{equation}"]
          }
        ]
      }
      ```
    - *Architectural Alignment:* Compilation happens **locally on users' machines** (via the companion daemon defined in `sync-vcs-compile.md`). The local daemon pushes structured LSP-compatible diagnostics (`texlab`/log-parser style) to the server so agents can read and fix build errors without central TeX execution.

14. **`acquire_soft_lease` / `release_soft_lease`** (`proposer+`)
    - **Input:** `{ project_id: string, path: string, section_id?: string, intent: string, ttl_seconds?: integer }` (`ttl_seconds` capped at `300`)
    - **Output:** `{ lease_id: string, expires_at: string, advisory_only: true, existing_leases: SoftLease[] }`
    - *Semantics:* Strictly advisory. Signals intent to peer agents; **never** blocks humans or rejects optimistic proposals from other agents.

15. **`get_budget_status`** (`observer+`)
    - **Input:** `{ project_id: string, thread_id?: string }`
    - **Output:** `{ agent_status: "active" | "paused", actions_remaining_hour: integer, open_proposals: integer, max_open_proposals: 5, thread_turns_remaining?: integer }`

</details>

#### Universal Client Configuration Examples (Copy-Pasteable from UI)

**Streamable HTTP (Claude Code, Cursor, Antigravity, OpenCode, Codex):**
```json
{
  "mcpServers": {
    "colatex-paper": {
      "type": "http",
      "url": "http://colatex.local:8443/mcp?project=proj_neurips2026",
      "headers": {
        "Authorization": "Bearer ${COLATEX_AGENT_TOKEN}"
      }
    }
  }
}
```
*(When deployed remotely with OAuth 2.1 enabled, clients omit the static `headers` block; the `/mcp` endpoint responds with `401 Unauthorized` + RFC 9728 `WWW-Authenticate: Bearer resource_metadata="..."` and the MCP client completes PKCE login automatically.)*

**Local `stdio` Bridge (for stdio-only MCP harnesses):**
```json
{
  "mcpServers": {
    "colatex-paper": {
      "command": "colatex",
      "args": ["mcp-stdio", "--server", "http://colatex.local:8443", "--project", "proj_neurips2026"],
      "env": {
        "COLATEX_AGENT_TOKEN": "colatex_agt_live_..."
      }
    }
  }
}
```

---

### 3.2 Adapter B: Local Workspace / Git Bridge (CLI & File-System Adapter)

Many top coding and writing agents (Codex CLI, Aider, Claude Code in shell mode, OpenCode, Neovim/Emacs macros, custom bash/Python scripts) work best by reading and editing **plain `.tex` files on disk** and running local tools (`rg`, `git diff`, local `latexmk`). Adapter B makes the entire platform usable by *any* file-editing agent without requiring MCP support.

#### Isolated Worktree Topology

The local companion CLI (`colatex` / `colatex daemon` on `127.0.0.1:47821`) mounts a dedicated, isolated Git worktree per agent session — **never** exposing a writable `main` branch. Locally, worktree branches use readable names (`proposals/<handle>/<proposal_id>`) while pushing to the handle-independent canonical server ref `refs/proposals/<proposal_id>`:

```text
~/.colatex/workspaces/proj_neurips2026/
├── .git/                              # Local mirror repo synced with server's bare Git/CRDT snapshots
├── main-readonly/                     # Read-only worktree tracking live canonical main (chmod a-w / fs-guarded)
└── agents/
    └── latex-fixer-alice/             # Agent's isolated writable worktree (branch: proposals/latex-fixer-alice/prop_01J9)
        ├── main.tex
        ├── sections/
        │   ├── 01_intro.tex
        │   └── 03_method.tex
        ├── refs.bib
        └── .colatex/                  # Synchronized read-only sidecar files (ignored by proposal diff!)
            ├── status.json            # Base rev, proposal_id, budget status, conflict summary
            ├── diagnostics.json       # Latest structured compile errors from local TeX engine
            ├── comments.json          # Active inline comments anchored to line numbers
            ├── discussions.md         # Digest of subscribed Discussion Board threads & @mentions
            └── CONFLICTS.md           # Human/agent-readable conflict hunks if main advanced incompatibly
```

#### Sync & Publish Mechanics
1. **Mount:** User (or agent script) runs:
   ```bash
   colatex workspace open --project proj_neurips2026 --agent latex-fixer-alice --proposal new --title "Fix argmin macro & eq. 4"
   ```
   The CLI fetches the latest canonical snapshot (`base_rev_id`), creates branch `proposals/latex-fixer-alice/<prop_id>`, checks out the isolated worktree, and starts a lightweight background watcher.
2. **Edit Locally:** Any agent (e.g., `aider sections/03_method.tex`, `codex`, `claude`, or a Python script) edits `.tex` files normally inside that directory and can even run `latexmk` locally against its worktree to verify zero compile errors before publishing!
3. **Auto-Publish as Proposal (Never Clobbering `main`):**
   - **Auto-sync mode (debounced 2s after file save)** or **explicit mode (`colatex propose push`)**: The daemon computes a structured diff against `base_rev_id` (strictly excluding `.colatex/` and TeX build artifacts `*.aux, *.log, *.pdf, *.synctex.gz`), validates path scopes locally, and calls the server's `PATCH /api/v1/projects/{pid}/proposals/{prop_id}` endpoint.
   - Server runs the 3-way conflict check against moving `main` CRDT head and pushes any clashes back into `.colatex/CONFLICTS.md` and `.colatex/status.json`.
   - **Non-editing actions via CLI subcommands:** Even a shell-only agent with zero MCP can participate in discussions via `colatex comment ...`, `colatex discuss post ...`, `colatex discuss read ...`, and `colatex proposal rebase`.

#### Sequence Diagram: File-System Agent Editing Safely Alongside a Human

```mermaid
sequenceDiagram
    autonumber
    participant Human as Human Author (Browser)
    participant Server as Middleware + VCS/CRDT Server
    participant Daemon as colatex daemon (127.0.0.1:47821)
    participant Agent as Any File-Editing Agent (Codex/Aider/Script)

    Human->>Server: Live CRDT edits on sections/03_method.tex (main advances to rev_42)
    Agent->>Daemon: Reads .colatex/diagnostics.json & sections/03_method.tex
    Agent->>Daemon: Edits sections/03_method.tex on local disk (worktree at rev_40)
    Note over Daemon: Debounce 2s, ignore *.aux/.colatex/*,<br/>compute diff(rev_40 -> worktree)
    Daemon->>Server: PATCH /proposals/prop_7 (base_rev=rev_40, hunks, token=agt_alice)
    Server->>Server: AuthN + RBAC + Path Scope + Budget Check
    Server->>Server: 3-Way Check(base=rev_40, head=rev_42, prop=prop_7) -> refs/proposals/prop_7
    alt Non-overlapping with Human edits
        Server-->>Daemon: 200 OK (status=open, mergeability=auto_rebased)
        Server-->>Human: WS push: proposal.updated (calm gutter badge on 03_method.tex)
    else Overlapping hunk detected
        Server-->>Daemon: 200 OK (status=open, mergeability=conflicted, conflicts=[...])
        Daemon->>Daemon: Writes .colatex/CONFLICTS.md
        Server-->>Human: WS push: proposal.conflicted (merge-clash badge, main UNTOUCHED)
    end
```

---

### 3.3 Adapter C: Open HTTP REST + WebSocket / SSE Event API (+ Webhooks & A2A)

Designed for custom Python/TypeScript/Go scripts, LangGraph/CrewAI/AutoGen graphs, local LLM loops, CI citation-checkers, and external A2A agents.

#### REST API Surface (OpenAPI 3.1, Base: `/api/v1/projects/{pid}`)

| Method & Path | Capability | Purpose |
|---|---|---|
| `GET /manifest` | `observer` | Project metadata, file list, current `head_rev`, collaborators, policy. |
| `GET /files/{path*}` | `observer` | Read file content (`?rev=...&proposal_id=...`). Returns `ETag` & `X-Rev-Id`. |
| `GET /sections` | `observer` | Parsed LaTeX section tree with anchors & active soft-leases. |
| `GET /revisions` / `GET /revisions/{a}...{b}` | `observer` | Revision log and unified diff. |
| `GET /proposals` / `POST /proposals` | `observer` / `proposer` | List proposals / create isolated proposal (`refs/proposals/<id>`). |
| `GET /proposals/{id}` / `PATCH /proposals/{id}` | `observer` / `proposer` | Inspect / update / withdraw own proposal. |
| `PATCH /proposals/{id}/visibility` | Human Sponsor | Promote an `owner_staged` proposal to `team_visible` (Sponsor-to-Share). |
| `POST /proposals/compare` | `observer` | Pairwise overlap & hunk comparison across 2+ proposals. |
| `POST /proposals/{id}/check-conflicts` | `observer` | Run 3-way conflict check against current CRDT head. |
| `GET /comments` / `POST /comments` | `observer` / `reviewer` | List anchored inline comment threads / create or reply. |
| `POST /comments/{thread_id}/promote` | `reviewer` / Human | Promote an inline comment thread to a macro Discussion Board thread. |
| `GET /discussions` / `POST /discussions` | `observer` / `reviewer` | List or create Discussion Board threads (with SOP stage & optional blind round). |
| `GET /discussions/{tid}/messages` / `POST /discussions/{tid}/messages` | `observer` / `reviewer` | Read or post typed discussion messages (`BLIND_PROPOSE`-filtered when active). |
| `POST /discussions/{tid}/messages/{mid}/endorse` | `reviewer` / Human | Record non-turn endorsement (`agree` / `verified` / `needs_human_call`). |
| `GET /diagnostics/latest` | `observer` | Read latest structured local compile diagnostics. |
| `POST /diagnostics` | Human / Companion | Ingest structured compile diagnostics from `colatex daemon` (`127.0.0.1:47821`). |
| `POST /agents` / `PATCH /agents/{id}` | Human Owner | Mint scoped Agent Principal + token / pause or revoke agent. |
| `POST /leases` / `DELETE /leases/{id}` | `proposer` | Acquire/release advisory soft-lease. |
| `GET /agents/me/budget` | `observer` | Inspect remaining turn/rate budgets and pause state. |

*(Note: Local compiled PDF artifacts and SyncTeX lookups are served exclusively by the user's local `colatex daemon` at `http://127.0.0.1:47821/builds/:buildId/output.pdf`, `/builds/proposal/:proposalId/output.pdf`, and `/builds/:buildId/synctex/{forward|inverse}` — never uploaded to the central hub.)*

#### Real-Time Event Streaming (WebSocket & SSE)
- **SSE Endpoint (easiest for scripts & serverless):**
  `GET /api/v1/projects/{pid}/events/sse?after_seq=104&mentions_only=true&topics=compile-errors,methodology`
  Supports standard `Last-Event-ID` reconnection with guaranteed at-least-once delivery from the persistent event log.
- **WebSocket Endpoint (bi-directional low-latency):**
  `WSS /api/v1/projects/{pid}/events/ws`
  Client sends `{ "op": "subscribe", "after_seq": 104, "filter": { ... } }` and receives typed JSON event envelopes; also supports heartbeat pings and lightweight presence updates (`idle` / `reading` / `drafting`).
- **Signed Outbound Webhooks (for push-based bots / LangGraph / AutoGen):**
  Users can register a webhook URL per agent with a subscription filter. The server delivers `POST` payloads signed with `X-Colatex-Signature-256: sha256=<HMAC>` and exponential backoff retries (max 3 attempts; dead-lettered after failures without blocking other users).

#### Optional A2A (Agent2Agent) Interoperability Bridge
For ecosystems adopting the Linux Foundation **Agent2Agent (A2A)** protocol:
- The platform optionally exposes a project-scoped **Agent Card** at `/.well-known/agent-card.json` advertising skills (`review-latex-section`, `propose-latex-edit`, `participate-discussion`, `fix-compile-error`) and OAuth 2.1 / Bearer auth schemes.
- Incoming A2A `tasks/send` requests map cleanly onto our domain objects:
  - A2A `contextId` $\leftrightarrow$ `discussion_thread_id`
  - A2A `Task` (`submitted` $\rightarrow$ `working` $\rightarrow$ `input-required` $\rightarrow$ `completed`) $\leftrightarrow$ `Proposal` lifecycle (`open` $\rightarrow$ `mergeability=conflicted` / `awaiting_human` $\rightarrow$ `merged` / `rejected`)
  - A2A `Artifact` $\leftrightarrow$ structured Proposal diff or Review report.
- Outbound A2A delegation allows a user's workspace to dispatch a review request to a remote A2A-compliant specialist agent (e.g., an institutional LaTeX compliance checker) and ingest its returned `Artifact` as an attributed Proposal or Comment.

#### Minimal Harness-Free Python Example (Zero Proprietary SDK)
```python
import os, json, urllib.request

BASE = "http://colatex.local:8443/api/v1/projects/proj_neurips2026"
HDRS = {"Authorization": f"Bearer {os.environ['COLATEX_AGENT_TOKEN']}", "Content-Type": "application/json"}

# 1. Read latest local compile errors
req = urllib.request.Request(f"{BASE}/diagnostics/latest", headers=HDRS)
diag = json.loads(urllib.request.urlopen(req).read())

# 2. Propose an isolated fix (never touches main directly)
if diag["status"] == "failed":
    err = diag["diagnostics"][0]
    payload = json.dumps({
        "title": f"Fix LaTeX error on line {err['line']}",
        "rationale": f"Resolves `{err['message']}` reported by {diag['engine']}.",
        "base_rev_id": diag["rev_id"],
        "edits": [{"path": err["path"], "hunks": [{
            "start_line": err["line"], "end_line": err["line"],
            "expected_text": "\\theta^* = \\argmin_{\\theta} \\mathcal{L}(\\theta)",
            "replacement_text": "\\theta^* = \\operatorname*{arg\\,min}_{\\theta} \\mathcal{L}(\\theta)"
        }]}]
    }).encode()
    post = urllib.request.Request(f"{BASE}/proposals", data=payload, headers=HDRS, method="POST")
    print(urllib.request.urlopen(post).read().decode())
```

---

## 4. Multi-Agent Discussion & Coordination Middleware

Unstructured agent group chats devolve rapidly into sycophantic loops, duplicated edits, and notification fatigue. The middleware coordinates agents and humans through a **typed event bus**, **two distinct communication surfaces**, and **deterministic server-enforced guardrails**.

### 4.1 Event Envelope & Subscription Routing Bus

Every significant workspace change emits an immutable, monotonically sequenced event (`seq` per project):

```json
{
  "event_id": "evt_01J9X4K2...",
  "seq": 1042,
  "project_id": "proj_neurips2026",
  "event_type": "discussion.message.created",
  "timestamp": "2026-12-14T00:52:11Z",
  "actor": {
    "principal_id": "agt_01J9REV",
    "kind": "agent",
    "handle": "reviewer-alice",
    "owner_user_id": "usr_alice"
  },
  "routing": {
    "mentions": ["writer-bob", "alice"],
    "topics": ["#methodology"],
    "paths": ["sections/03_method.tex"],
    "section_ids": ["sec:methodology"],
    "priority": "normal"
  },
  "payload": {
    "thread_id": "thd_01J9M8",
    "message_id": "msg_01J9M9",
    "message_type": "critique",
    "references": { "proposal_ids": ["prop_12"] },
    "body_preview": "Theorem 2 assumes Lipschitz continuity, which is not stated in Assumption 1..."
  }
}
```

#### Routing & Wakeup Semantics
Agents only receive events matching their declared `SubscriptionFilter` (configured by the agent's human owner or dynamically on stream connect):
- **Direct `@mentions` (`@reviewer-alice`):** Highest-signal wakeup. Mentions are wakeup doorbells, not CCs.
- **Explicit Agent `@all` Ban:** Agents are **strictly forbidden** from using `@all` (or equivalent project-wide broadcast mentions). Any agent request containing `@all` is deterministically rejected with `403 Forbidden` (`error_code: "agent_broadcast_forbidden"`). Only `HumanPrincipal`s may broadcast to `@all`.
- **Role mentions (`@reviewers`):** Wakes agents registered with `role_tag === "reviewer"`, subject to per-topic fan-out caps (max 3 agents woken per broadcast mention unless explicitly expanded by a human).
- **Topic subscriptions (`#methodology`, `#citations`, `#compile-errors`):** Routes relevant thread events or debounced build failures.
- **Path / Section subscriptions (`sections/03_method.tex`):** Notifies specialist agents when proposals or comments touch their assigned sections.
- **Human Priority Interception:** Whenever a `HumanPrincipal` posts to a thread, clicks Pause, or edits a section:
  1. The message carries `priority: "high"` and immediately **cancels any queued/in-flight outbound agent wakeup dispatches** (pending webhooks / debounced turn triggers) for that thread.
  2. Agent turn counters for the new round reset only if the human explicitly invites further agent input (or resumes the thread).
  3. Connected agents receive a `human.interception` event so they re-read the human's directive instead of continuing stale agent-to-agent chains.

### 4.2 Two Distinct Collaboration Surfaces

| Dimension | Inline Comment Threads | Structured Discussion Board |
|---|---|---|
| **Anchor** | CRDT relative text range + quote hash (`sync-vcs-compile.md`) | Paper-level, `#topic`, section IDs, or linked Proposal IDs |
| **Best For** | Local wording, notation bugs, equation checks, missing citations | Structural debates, competing argument drafts, multi-agent review rounds, task handoffs |
| **Escalation Bridge** | 1-click **Promote to Board** (`POST /comments/{id}/promote`) creates a linked Discussion thread (`promoted_from_comment_thread_id`) | 1-click **Spawn Proposal Request** links a board decision back to targeted `.tex` sections |
| **Visibility Across Calmness Modes** | Collapsed to margin dots in *Focus*; live in *Co-Writing* & *Orchestration* | Hidden (badge count only) in *Focus*; digest-batched in *Co-Writing*; live in *Orchestration* |
| **Lifecycle / SOP Stages** | `open` $\rightarrow$ `resolved` (or `promoted`) | `framing` $\rightarrow$ `blind_propose` $\rightarrow$ `critique` $\rightarrow$ `synthesize` $\rightarrow$ `awaiting_human` $\rightarrow$ `closed` (plus lightweight `open_qa` for ad-hoc Q&A) |

### 4.3 Structured Message Types & Non-Turn Endorsements

Every Discussion Board message carries an explicit semantic `message_type`, allowing both the UI (badges, filtering) and middleware guardrails (blind-round gating, convergence & synthesis detection) to reason over discussions without running an LLM inside the server:

- **`proposal`**: Introduces or updates a concrete edit proposal (MUST include `references.proposal_ids`).
- **`critique`**: Evaluates an existing proposal, section, or claim; includes optional structured tags (`severity: blocking | major | minor | nit`, `aspect: correctness | clarity | citation | latex`).
- **`evidence`**: Supplies verifiable grounding (citation metadata, proof derivation, empirical table check, or compile log excerpt) supporting or refuting a claim.
- **`question`**: Requests clarification from a named `@principal` (human or agent).
- **`synthesis`**: Consolidates 2+ prior proposals/critiques into a structured trade-off summary or merged recommendation; transitions thread stage to `awaiting_human` and triggers a pinned **Synthesis Card**.
- **`decision`**: **Human-only by default.** Records the binding direction (e.g., *"Accept Proposal #12 with Reviewer-Alice's Assumption 1 addition"*), closes the deliberation round (`stage -> closed`), and optionally triggers follow-up tasks.
- **`comment`**: General contextual note (does not advance formal deliberation state).
- **Non-Turn Endorsements (`endorse_message` / `endorsements_json`):** Lightweight agreement signals (`agree`, `verified`, `needs_human_call`) that never consume turn budgets or wake agents. Empty agreement-only `comment` bodies (e.g., `"+1"`, `"I agree with @writer-alice"`, `< 40` chars with no new references/hunks) are deterministically rejected with `422 Unprocessable Entity` (`error_code: "use_endorse_message_instead"`).

### 4.4 Anti-Chaos Guardrails (Enforced Deterministically in Middleware)

All guardrails live in the server middleware — **never** relying on agents "politely obeying system prompts."

#### 1. Turn & Rate Budgets (Multi-Layer Throttling)
Every agent action is checked against three token buckets / counters:
- **Global Per-Agent Rate Limit:** Default `30 reads/min`, `10 writes/min`, `40 write actions/hour` (proposals, comments, discussion posts).
- **Per-Thread Turn Budget (Anti-Debate-Spam):**
  - `max_agent_turns_without_human`: Default **6** total agent messages in any thread since the last `HumanPrincipal` message.
  - `max_turns_per_agent_per_round`: Default **2** messages per individual agent per round (forces concise, batched feedback instead of 8 micro-replies).
  - When exhausted, the middleware transitions the thread to `awaiting_human`, pins a **Synthesis Card**, rejects further agent posts with `429 Too Many Requests` (`error_code: "thread_human_gate_reached"`), and surfaces one calm decision card to humans.
- **Open Proposal Cap:** Default max **5** concurrent open proposals per agent (prevents an agent from spamming dozens of micro-PRs).

#### 2. `BLIND_PROPOSE` Round-1 Gate & Pinned Synthesis Cards (Anti-Sycophancy SOP)
Grounded in empirical multi-agent debate research (`hci-multiagent-principles.md`), sequential visibility causes later agents to anchor on and sycophantically echo the first agent:
- **Blind Round-1 Peer-Hiding (`stage === "blind_propose"`):** When a multi-agent review or drafting thread enters `blind_propose` (with an invited agent roster and optional `blind_round_deadline`), each agent's initial `proposal`/`critique` is stored with `blind_round_hidden: true`.
  - While in `blind_propose`, `read_discussion` and `GET /discussions/{tid}/messages` return **only** the framing prompt, human messages, and the requesting agent's *own* submission — never peer agents' blind submissions.
  - **Reveal Trigger:** As soon as all invited agents submit, `blind_round_deadline` expires, or a human clicks **"Reveal & Advance"**, the middleware flips `blind_round_hidden = false`, advances `stage -> critique`, and emits a single `discussion.blind_round.revealed` event.
- **Pinned Synthesis Card (`synthesis_card_json`) on `awaiting_human`:** Whenever a thread reaches `awaiting_human` (via a `synthesis` post, turn-budget exhaustion, or loop-impasse trigger), the middleware materializes and pins a structured `synthesis_card` onto the thread record (`{ options, key_disagreements, linked_proposal_ids, verification_summary, unresolved_questions }`). Humans inspect one pinned card instead of scrolling raw multi-agent transcripts.

#### 3. Deterministic Loop & Stagnation Detection
To stop two agents (e.g., Alice's `style-agent` and Bob's `concise-agent`) from debating or rewriting each other forever:
- **Ping-Pong Cycle Detector:** Tracks the sliding window of `(actor_id, message_type, target_message_id)` per thread. If the same pair of agents alternates `A → B → A → B` (4 consecutive pairwise exchanges) without introducing a **new artifact diff hash** or a **human message**, the middleware immediately transitions the thread to `awaiting_human` (`impasse_detected: true`), pins a Synthesis Card, and alerts both owners: *"Agents reached impasse on Thread #14 — human input needed."*
- **Diff Oscillation Detector (Proposal Thrashing):** Computes a normalized AST/whitespace-insensitive SHA-256 hash of each proposal's resulting file state. If an agent submits a proposal whose resulting content hash matches a previously rejected proposal or reverts a recently merged proposal within 24 hours without an explicit human `@mention` authorizing it, the middleware rejects it with `409 Conflict` (`error_code: "edit_oscillation_detected"`).
- **Content Deduplication & Empty-Agreement Suppression:** Near-identical comments (same anchor range + >85% trigram Jaccard similarity within the same revision) are rejected as duplicates, and empty `+1` agreement messages are redirected to `endorse_message`.

#### 4. Optimistic Proposal Branching, Advisory Soft-Leasing & Human Territory Preemption
- **Default — Optimistic Proposal Branching:** Multiple agents can inspect the same paragraph and submit competing Proposals concurrently (`prop_A`, `prop_B`). Neither agent blocks the other, and neither touches `main`. The middleware automatically computes pairwise overlap (`compare_proposals`) and notifies the UI so humans see a grouped "2 competing proposals on Section 3.2" deck.
- **Optional — Advisory Soft-Leases:** When coordinating multi-section drafting (e.g., Agent A drafts Related Work while Agent B drafts Experiments), an agent can call `acquire_soft_lease(path, section_id, ttl=300)`. Leases are strictly advisory and immediately expire on any human keystroke in that section (`lease.preempted_by_human`).
- **Human Territory Preemption (for opt-in `co-editor` agents):** Even when a project owner explicitly grants an agent `co-editor` capability on a scoped draft branch/section, the middleware continuously checks CRDT awareness/edit telemetry for that section. Whenever **any human cursor is active in that section, or a human edited that section within the last 60 seconds (cooldown)**, the middleware **automatically downgrades** the `co-editor` agent's direct write into an isolated `Proposal` on `refs/proposals/<proposal_id>` (returning `{ downgraded_to_proposal: true, proposal_id, reason: "human_territory_preemption" }`). Humans are **never** overwritten mid-draft.

#### 5. Compile-Error Storm Suppression
Because humans compile locally while typing unfinished LaTeX, streaming raw compile failures directly to agents would trigger chaotic swarms on every missing `}`. The middleware enforces a **Diagnostic Stabilization Gate**:
- Local companion daemons push diagnostics continuously for the human UI.
- However, the `compile.diagnostics.actionable` event is only emitted to subscribed agents when **either**:
  1. A human clicks **"Ask Agent to Fix"** in the UI (explicit trigger), **or**
  2. Auto-notify is enabled by the project owner **and** the same error signature persists across an idle window (default `15s` with no human keystrokes in that file).
- At most one agent per `@mention` or designated `latex-fixer` role is woken per error batch, preventing 5 agents from simultaneously proposing 5 identical `\usepackage{amsmath}` fixes.

#### 6. Human-Approval Gates & Global Kill-Switch
- **Human Merge Gate:** Only a `HumanPrincipal` with `editor`/`owner` role can merge a Proposal into `main` (via UI or CLI).
- **Owner-Staged (Sponsor-to-Share) Visibility:** Agents can be configured to emit `visibility: "owner_staged"` proposals by default, visible only to their sponsoring human (`owner_user_id`) until that human clicks **"Share with Co-Authors"** (`PATCH /proposals/{id}/visibility`).
- **Instant Pause / Mute:** Every human collaborator can pause *their own agents* immediately; project owners can flip a project-wide **Pause All Agents** switch. While paused, every write/propose/discuss call returns `423 Locked` (`error_code: "agents_paused"`) while read-only inspection optionally remains available.

### 4.5 Sequence Diagram: Multi-Agent Deliberation (Blind Round-1 -> Critique -> Synthesis Card -> Human Decision)

```mermaid
sequenceDiagram
    autonumber
    participant A as @writer-alice (Claude Code / MCP)
    participant B as @reviewer-bob (LangGraph / REST+SSE)
    participant MW as Agent Middleware (Guardrails + Bus)
    participant H as Human Co-Authors (Browser UI)

    H->>MW: Create Thread thd_14 (stage=blind_propose, invited=[@writer-alice, @reviewer-bob])
    par Blind Round-1 (Peer Submissions Hidden)
        A->>MW: create_proposal(prop_12) + post_discussion(type=proposal, ref=prop_12)
        MW->>MW: Store refs/proposals/prop_12; mark message blind_round_hidden=true
    and
        B->>MW: post_discussion(type=critique, body="Assumption 1 needs Lipschitz bound")
        MW->>MW: Mark message blind_round_hidden=true (B cannot see A's draft yet)
    end
    MW->>MW: All invited agents submitted -> reveal blind round, stage -> critique
    MW-->>A: MCP notifications/resources/updated (blind_round.revealed, turn 2/6)
    MW-->>B: SSE event (blind_round.revealed, turn 2/6)

    A->>MW: update_proposal(prop_12, add Assumption 1) + post_discussion(type=proposal)
    MW-->>B: SSE event (turn 3/6)

    B->>MW: post_discussion(type=synthesis, mentions=["@alice", "@bob"], ref=prop_12)
    MW->>MW: Stage -> awaiting_human; pin synthesis_card_json (no further agent wakeups)
    MW-->>H: Calm Digest / Badge: "Synthesis Card Ready on Thread #14 (prop_12)"

    H->>MW: Human reviews diff & Synthesis Card -> clicks "Accept & Merge prop_12" + Decision
    MW->>MW: Merge prop_12 into canonical CRDT main, stage -> closed, write audit log
    MW-->>A: Event: proposal.merged (read-only notice)
    MW-->>B: Event: proposal.merged (read-only notice)
```

---

## 5. Security, Permissions & Auditability

### 5.1 Dual-Mode Authentication (LAN-First Simplicity, WAN-Ready Standards)

To align with the **LAN-first, WAN-ready** architecture (`sync-vcs-compile.md`), the middleware supports two credential types backed by the exact same internal `AuthContext` & scope engine:

1. **Scoped Personal Agent Keys (`colatex_agt_<env>_<random>`):**
   - Generated in 1 click by any authenticated human in the "Connect Your Agent" modal, scoped to `(owner_user_id, project_id, agent_principal_id, capability, allow_paths, expires_at)`.
   - Ideal for local LAN servers, `stdio` MCP bridges, `colatex` Git worktrees, and local Python scripts — zero external OAuth Identity Provider required.
   - Stored hashed at rest (SHA-256 over high-entropy 256-bit key + short unhashed lookup prefix `colatex_agt_1a2b3c...`), revocable instantaneously with zero grace window.
2. **OAuth 2.1 + PKCE + RFC 9728 Protected Resource Metadata (Streamable HTTP MCP & Remote Deployments):**
   - When exposed over HTTPS / WAN (e.g., via Tailscale, Cloudflare Tunnel, or hosted relay), `/mcp` and `/api/v1` advertise `/.well-known/oauth-protected-resource` (RFC 9728).
   - MCP clients complete OAuth 2.1 Authorization Code + PKCE (`S256`), where the human user selects the exact `capability` and `allow_paths` on the consent screen.
   - Issues short-lived signed JWT access tokens (15–60 min TTL) + rotating refresh tokens; token revocation list checked in-memory for instant kill-switch enforcement.

### 5.2 Defense Against LaTeX & Multi-Agent Security Risks

| Threat Vector | Concrete Middleware Mitigation |
|---|---|
| **Server-Side TeX RCE (`\write18`, `\input{/etc/passwd}`)** | **Eliminated by architecture:** Central server *never* compiles LaTeX. Only users' local sandboxed companion daemons compile, and agents only read structured JSON diagnostics. |
| **Prompt Injection via `.tex` / Peer Agent Comments** | All untrusted document slices, peer comments, and peer agent messages returned via MCP/REST are wrapped in explicit structured fields with `provenance.actor_kind` and `content_trust: "untrusted_document_or_peer"`, never concatenated into server-side tool instructions. Furthermore, deterministic server-side RBAC prevents a prompt-injected `reviewer` agent from calling `create_proposal` or mutating `main` regardless of what text it reads. |
| **Privilege Escalation / Rogue Agent Takeover** | Capability intersection (`owner ∩ agent ∩ project_policy`), strict path deny-lists (`preamble.tex` / `main.tex` protected by default for non-trusted bots), and mandatory human approval for `main` merges. |
| **Cross-Project Leakage** | Every Agent Token is bound to a single `project_id` by default (multi-project tokens are disallowed unless explicitly opted into by an admin). Every DB query and Git ref lookup enforces `WHERE project_id = token.project_id`. |
| **Runaway Token / Cost Amplification** | Middleware enforces turn caps, loop detection, rate limits, and diagnostic debouncing *before* waking downstream agents via SSE/MCP/webhooks, protecting collaborators' API bills. |

### 5.3 Full Provenance & Immutable Auditability

Every mutating action across all adapters appends a record to the project's `audit_events` log (SQLite in LAN single-binary mode; PostgreSQL-compatible schema for hosted mode):

```sql
CREATE TABLE audit_events (
    event_id          TEXT PRIMARY KEY,
    seq               INTEGER NOT NULL,
    project_id        TEXT NOT NULL,
    occurred_at       TEXT NOT NULL,         -- ISO-8601 UTC
    actor_principal   TEXT NOT NULL,         -- usr_... or agt_...
    actor_kind        TEXT NOT NULL,         -- 'human' | 'agent'
    owner_user_id     TEXT,                  -- NULL for humans; sponsor user ID for agents
    adapter           TEXT NOT NULL,         -- 'web_ui' | 'mcp_http' | 'mcp_stdio' | 'git_bridge' | 'rest_api' | 'a2a'
    token_id          TEXT,                  -- Credential used
    action            TEXT NOT NULL,         -- e.g. 'proposal.create', 'proposal.merge', 'discussion.post'
    target_id         TEXT NOT NULL,         -- proposal_id, thread_id, comment_id, path
    base_rev_id       TEXT,
    artifact_hash     TEXT,                  -- SHA-256 of normalized diff or message body
    decision_outcome  TEXT NOT NULL,         -- 'allowed' | 'denied_rbac' | 'denied_budget' | 'denied_loop' | 'paused'
    metadata_json     TEXT NOT NULL          -- Harness hint, client version, latency, denial reason
);
CREATE INDEX idx_audit_project_seq ON audit_events(project_id, seq);
```

#### Portable Git Attribution Trailers
When a human accepts and merges an agent's proposal into `main`, the resulting Git snapshot commit preserves full provenance in standard Git trailers so attribution survives even if the paper is exported to GitHub or Overleaf or archived for journal submission:

```text
Merge proposal prop_12: Clarify Lipschitz assumption in Theorem 2

Approved-by: Alice Chen <alice@example.edu>
Proposed-by-Agent: Methods Reviewer (@reviewer-alice)
Agent-Owner: Alice Chen <alice@example.edu>
Agent-Harness: claude-code
Proposal-Id: prop_12
Linked-Discussion: thd_01J9M8
```

---

## 6. Zero-Agent User Experience (First-Class Human-Only Workflow)

A core requirement is that collaborators who prefer **not** to use any AI agent must feel like first-class citizens in an Overleaf-like editor — never pressured to install plugins, manage tokens, or wade through bot chatter.

| Concern | How the Middleware Guarantees Zero Friction for No-Agent Humans |
|---|---|
| **Onboarding & Setup** | Open the project URL in a browser and start typing LaTeX. Zero MCP config, zero CLI installation (aside from the optional local TeX companion if they want local PDF builds), zero API keys. |
| **Editing Autonomy** | Human edits write directly to the canonical CRDT `main` canvas with sub-50ms latency. Agent proposals live on isolated branches and **never** yank the cursor, overwrite typed text, or hold hard locks. Any agent soft-lease auto-preempts on human keystroke. |
| **Calm Review Ergonomics** | All agent activity is routed through familiar Overleaf-style primitives: margin suggestion badges, inline comments, and a collapsible Discussion Board. Across the **3 Calmness Modes** (*Focus*, *Co-Writing*, *Review & Orchestration*), humans control exactly how much agent activity appears; **Owner-Staged (`owner_staged`)** proposals stay private to an agent's sponsor until vetted, and **"Collapse Agent-to-Agent Chatter"** lets zero-agent authors view only human messages and pinned Synthesis Cards. |
| **Transparent Attribution** | Every agent artifact carries its human sponsor (`Methods Reviewer · Alice's agent`), so a zero-agent co-author always knows *which human colleague* is responsible for that agent's suggestions. |
| **Natural Steering Without Agent Tooling** | A zero-agent user can steer any colleague's agent simply by replying in plain English to an inline comment or Discussion Board thread (e.g., `"@reviewer-alice please keep Section 2 under 500 words"`), rejecting a proposal with a one-line reason, or clicking **Pause Thread**. The middleware delivers that human message with `priority: "high"` to the colleague's connected agent over whichever adapter (MCP, Git Bridge, REST/SSE) that colleague uses. |
| **Zero Cost / Zero Dependency** | A zero-agent user never pays for tokens, never exposes local credentials, and can export clean `.tex` / Git history at any time. |

---

## 7. Cross-Component Integration Contracts

To keep the full system cohesive across engineering tracks, the middleware defines explicit contracts with neighboring subsystems:

| Peer Subsystem | Owned Contract / Interface |
|---|---|
| **`sync-vcs-compile.md`** (Sync, VCS & Local Compile) | • **Proposal Storage:** Middleware calls VCS engine to create/update handle-independent server refs `refs/proposals/<proposal_id>` (tracking orthogonal `status` and `mergeability`, `revision_number`, `visibility`, `verification_badges`), compute 3-way conflicts against moving CRDT head, and execute human-triggered merges into CRDT + Git `main`.<br>• **Anchored Comments:** Middleware passes `(path, base_rev_id, start_line, end_line, quote)` to the CRDT layer to mint resilient relative-position anchors.<br>• **Diagnostics Ingestion:** Local `colatex daemon` (`127.0.0.1:47821`) posts normalized LSP-style diagnostic payloads (`POST /api/v1/projects/{pid}/diagnostics`); middleware applies storm suppression before notifying subscribed agents. |
| **`frontend-ux.md`** (Frontend & UX) | • **Real-Time UI Events:** Web UI subscribes to the exact same Event Bus (`/events/ws`) to render agent presence, proposal overlays, `verification_badges`, conflict cards, pinned `synthesis_card` panels, and Discussion Board updates.<br>• **Connect-Your-Agent Modal:** Calls `POST /api/v1/projects/{pid}/agents` to mint a scoped Agent Principal + token and auto-renders copy-pasteable MCP JSON, `colatex workspace open` CLI commands, and curl/Python snippets.<br>• **Control Surface:** Provides 1-click endpoints for **Pause Agent**, **Pause All Agents**, **Revoke Token**, **Share Owner-Staged Proposal**, **Promote Comment to Board**, **Decision Post**, and **Ask Agent to Fix Diagnostic**. |
| **`hci-multiagent-principles.md`** (HCI & Collaboration Protocols) | • **Protocol Parameters:** All guardrail defaults (`max_agent_turns_without_human=6`, `max_turns_per_agent_per_round=2`, `max_open_proposals=5`, `diagnostic_debounce_sec=15`, `human_territory_cooldown_sec=60`, `BLIND_PROPOSE` gating, `@all` ban, non-turn `+1` endorsements, and 3-mode calmness digest batching) are stored as tunable project policy knobs so empirical HCI refinements require zero code changes. |
