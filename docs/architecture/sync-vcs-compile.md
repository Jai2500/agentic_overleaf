# Synchronization, Version Control, Merge-Clash Engine, Local Compilation & Network Topology

> **Scope:** Core data architecture, real-time CRDT + Git two-tier state model, LaTeX-aware merge-clash engine, local-first compilation & SyncTeX pipeline, and LAN-first / WAN-ready backend topology for the collaborative agentic LaTeX platform.
>
> **Companion Specs:** [`agent-middleware.md`](./agent-middleware.md) (MCP/CLI/REST adapters & multi-agent coordination) and [`frontend-ux.md`](./frontend-ux.md) (CodeMirror 6, PDF.js, proposal/clash UI).

---

## 1. Architectural Overview & Core Invariants

Academic LaTeX collaboration with multiple humans and heterogeneous AI agents introduces two conflicting requirements:
1. **Low-latency, lock-free co-editing** for humans typing together in real time (cursors, selections, instant character sync, offline resilience).
2. **Strict isolation and reviewable multi-edition branching** so multiple AI agents (and humans in draft mode) can concurrently rewrite the *exact same section* without clobbering live edits or each other.

To satisfy both cleanly without server-side LaTeX execution, the platform is built on four load-bearing pillars:

1. **Two-Tier State Model:** Real-time canonical text lives in per-file **Yjs CRDT** documents (`Tier 1`); version history and isolated concurrent editions live in a server-managed **bare Git repository** + SQLite metadata graph (`Tier 2`).
2. **Semantic LaTeX 3-Way Merge Engine:** Fast bare-repo `git merge-tree --write-tree` checks paired with a LaTeX-aware sentence/block/BibTeX 3-way resolver that eliminates false-positive whole-paragraph conflicts and injects accepted merges into the live CRDT via minimal deltas (preserving cursors and anchored comments).
3. **Zero-Server Local Compilation:** All LaTeX builds run locally on each user's device via a lightweight **Local Companion Daemon** (`latexmk` / TeX Live / MiKTeX / `tectonic` + SyncTeX), with an optional zero-install **Browser WASM** fallback (BusyTeX) in a Web Worker. Structured diagnostics are shared back to the server so both humans and agents can read and fix build errors.
4. **LAN-First, WAN-Ready Single-Node Core:** Starts as one self-contained local server (HTTP + WebSocket + SQLite + bare Git + content-addressed blobs), with Day-1 auth, relative transport, PNA/HTTPS loopback handling, and clean storage interfaces so Tailscale, Cloudflare Tunnel, or multi-node cloud hosting require zero re-architecture.

```mermaid
flowchart LR
    subgraph Clients["User Devices (LAN or WAN)"]
        UI["Web App (React + CM6 + PDF.js)"]
        WASM["Optional WASM TeX Fallback (Web Worker)"]
        Daemon["Local Companion Daemon (127.0.0.1:47821)"]
        TeX["Local TeX Engine (latexmk / tectonic + SyncTeX)"]
        Agents["User Agents (MCP / CLI Worktree / REST)"]
        UI <-->|"WS/HTTP Loopback (PDF, SyncTeX, Diagnostics)"| Daemon
        UI -.->|"Zero-Install Fallback"| WASM
        Daemon --> TeX
        Daemon <-->|"Isolated Proposal Worktrees"| Agents
    end

    subgraph Server["Single-Binary Hub Server (LAN Host / Cloud)"]
        WS["Yjs WebSocket Gateway (Hocuspocus)"]
        API["REST / SSE / MCP API + Merge Engine"]
        DB["SQLite WAL (Metadata, Proposals, Comments, Yjs Updates)"]
        Git["Bare Git Repos (main + refs/proposals/*)"]
        Blobs["Content-Addressed Blob Store (SHA-256)"]
        WS <--> DB
        API <--> DB
        API <--> Git
        API <--> Blobs
        WS <-->|"Minimal CRDT Delta / Snapshot Bridge"| API
    end

    UI <-->|"WSS Yjs + Awareness"| WS
    UI <-->|"HTTPS REST + SSE"| API
    Daemon <-->|"WSS File Sync + Blob Fetch + Diagnostics"| WS
    Daemon <-->|"HTTPS Blobs + Diagnostics + Git HTTP"| API
    Agents <-->|"MCP / REST / SSE"| API
```

---

## 2. Two-Tier State Model (Real-Time CRDT + Versioned Proposals)

### 2.1 Why Yjs (Tier 1) + Bare Git (Tier 2)?

| Design Axis | Recommendation | Rationale & Tradeoffs |
| :--- | :--- | :--- |
| **Live Text CRDT** | **Yjs** (`Y.Doc` + `Y.Text` + `Awareness` + `Y.RelativePosition`) | Battle-tested `y-codemirror.next` bindings, `y-indexeddb` offline persistence, Hocuspocus server ecosystem (auth hooks, SQLite persistence, Redis scale-out), and identical `lib0` wire format in JS and Rust (`yrs`). **Tradeoff vs. Loro:** Loro offers Fugue anti-interleaving and native DAG time-travel, but Git already provides first-class branching, merge-base ancestry, and CLI agent interoperability, making Yjs's mature CM6/Hocuspocus ecosystem the stronger v1 choice. We isolate Yjs behind a `CrdtAdapter` interface so Loro remains a future option. |
| **Document Granularity** | **1 Manifest `Y.Doc` per project + 1 `Y.Doc` per text file** | Avoids loading a massive monolithic CRDT for projects with large `.bib` files or 20+ `.tex` chapters. The small `project:<id>:manifest` `Y.Doc` holds the file tree keyed by immutable `file_id` (UUIDv7), so renaming `intro.tex` → `sections/01-intro.tex` preserves CRDT history, anchored comments, and open proposals automatically. |
| **Binary Assets** | **Content-Addressed Blobs (SHA-256)** | Images (`.png`, `.pdf`, `.eps`, `.svg`) and data tables are never stored inside Yjs. They are uploaded once to `/api/v1/projects/:projectId/blobs`, stored by `sha256`, and referenced by hash in both the manifest `Y.Doc` and Git trees (or Git LFS / blob pointer for files >5 MB). |
| **Multi-Edition / VCS** | **Bare Git Repo per project** (`refs/heads/main`, `refs/proposals/<proposal_id>`) | Real Git commits give immutable snapshots, cheap branching for unlimited simultaneous agent/human proposals (handle-independent server refs `refs/proposals/<proposal_id>`, while local CLI worktree branches may use `proposals/<handle>/<proposal_id>`), native `git merge-tree --write-tree` 3-way merging without touching any working directory, and direct compatibility with local CLI coding agents via Git worktrees. |

### 2.2 The CRDT ↔ Git Synchronization Bridge

The hardest invariant in a two-tier editor is preventing Tier 1 (live CRDT) and Tier 2 (Git) from drifting or clobbering each other. The server enforces a strict **three-operation bridge**:

```mermaid
sequenceDiagram
    participant H as Human (CM6 + Yjs)
    participant S as Hub Server (Yjs + Git Bridge)
    participant A1 as Agent 1 (MCP/CLI)
    participant A2 as Agent 2 (MCP/CLI)

    H->>S: Live keystrokes (Yjs CRDT updates on main)
    Note over S: Auto-snapshot on idle (3m) or on-demand<br/>git mktree + commit-tree -> refs/heads/main (R10)

    par Concurrent Isolated Editions
        A1->>S: create_proposal(base=R10, edits to sec 2)
        S->>S: Write commit to refs/proposals/p_101 (parent R10)
        A2->>S: create_proposal(base=R10, competing edits to sec 2)
        S->>S: Write commit to refs/proposals/p_102 (parent R10)
    end

    H->>S: Continues editing sec 2 live (CRDT advances past R10)
    S->>S: Background conflict monitor runs merge-tree(R10, live_head, p_101/p_102)
    S-->>H: SSE: p_101 (auto-rebased), p_102 (1 conflict hunk in sec 2)

    H->>S: Accept p_101 (with resolved hunks)
    S->>S: 1. Materialize live CRDT -> ephemeral commit R11<br/>2. Compute minimal diff(R11 -> merged_tree)<br/>3. Apply targeted Y.Text ops to live Y.Doc<br/>4. Write 2-parent merge commit R12 on refs/heads/main
    S-->>H: Live Yjs delta updates editor (cursors & comments intact)
    S-->>A2: Event: main moved to R12 -> re-evaluate p_102 conflicts
```

#### Bridge Rules
1. **Materialization (`CRDT → Git`):**
   - Triggered automatically after 3 minutes of edit quiescence (configurable), on explicit human "Save Checkpoint", or **on-demand immediately before** creating a proposal or merging a proposal when the live CRDT has unpersisted changes since `HEAD`.
   - Uses pure Git plumbing (`git hash-object -w`, `git mktree`, `git commit-tree`, `git update-ref`) directly against the bare repository—no filesystem checkout, atomic ref updates, ~5–15 ms per commit.
   - Records `(git_commit_oid, yjs_state_vectors_json)` in the `revisions` table so every Git commit maps back to an exact CRDT logical clock.
2. **Proposal Isolation (`Git Branch + CRDT Anchor`):**
   - Every agent edit (unless explicitly granted `co-editor` direct-edit rights on a dedicated section/branch) and every human "Suggestion / Draft Edition" targets `refs/proposals/<proposal_id>`, branched off a concrete `base_commit_oid`.
   - Proposals **never** mutate the live canonical `Y.Doc`. Agents can push multiple revisions to their own proposal ref (`update_proposal`) freely without disrupting humans or competing agents.
   - When a proposal is created, the server captures `Y.RelativePosition` start/end anchors for each hunk against the base CRDT state so the frontend can paint live proposal gutter markers that track text movement as humans keep typing.
3. **Minimal-Delta Merge Injection (`Git → CRDT`):**
   - Accepting a proposal **never** replaces an entire `Y.Text` blob (`ytext.delete(0, len); ytext.insert(0, merged)` would destroy every human cursor, remote selection, and anchored comment in the file!).
   - Instead, the server computes a minimal diff (Myers diff refined to word/character granularity) between the current live `Y.Text` string and the resolved merged string, and applies **only the changed spans** inside a single atomic `ydoc.transact(..., origin)` transaction.
   - `origin` carries `{ kind: 'proposal_merge', proposalId, authorPrincipalId, approvedByPrincipalId }`, allowing the UI to render a transient attribution highlight and allowing undo managers to treat the accepted proposal as a clean undoable unit.
   - Immediately after the CRDT transaction commits, the server writes a 2-parent Git merge commit (`parents: [pre_merge_oid, proposal_head_oid]`) to `refs/heads/main`.

### 2.3 Exact Data Schemas

#### Unified Principal Identity (Canonical Contract)
```ts
export type PrincipalKind = 'human' | 'agent';
export type AgentCapability = 'observer' | 'reviewer' | 'proposer' | 'co-editor';

export interface Principal {
  id: string;                     // UUIDv7, e.g. "usr_019..." or "agt_019..."
  kind: PrincipalKind;
  handle: string;                 // Unique project-scoped @handle, e.g. "alice", "method-reviewer"
  display_name: string;           // e.g. "Alice" or "Methodology Reviewer"
  owner_user_id: string | null;   // Non-null for agents; identifies responsible human
  role_tag: string | null;        // e.g. "reviewer", "copyeditor", "citation-checker"
  capability: AgentCapability;    // Effective role ceiling ('co-editor' for humans)
  harness_hint?: string | null;   // e.g. "claude-code", "agy", "codex", "langgraph"
  model_hint?: string | null;     // e.g. "claude-sonnet-4", "gemini-2.5-pro", "local-qwen"
  avatar_color: string;           // Deterministic cursor/badge color
  created_at: string;             // ISO-8601 UTC
}

export interface VerificationBadges {
  compile_status: 'unchecked' | 'passing' | 'warnings' | 'failing';
  ref_integrity: 'unchecked' | 'valid' | 'broken_refs' | 'missing_citations';
  novel_claim_flags: Array<{
    hunk_id: string;
    severity: 'info' | 'warning';
    reason: string;               // e.g. "Uncited numerical claim introduced"
  }>;
}
```

#### Core Relational Schema (SQLite WAL / PostgreSQL-Compatible DDL)
```sql
-- 1. Projects & Files (canonical manifest mirrored in project:<id>:manifest Y.Doc)
CREATE TABLE projects (
  id TEXT PRIMARY KEY,                      -- prj_<uuidv7>
  name TEXT NOT NULL,
  root_tex_file_id TEXT,                    -- default entrypoint e.g. main.tex
  default_engine TEXT NOT NULL DEFAULT 'pdflatex', -- pdflatex | xelatex | lualatex | tectonic
  git_repo_path TEXT NOT NULL,              -- relative to DATA_DIR/repos/
  head_revision_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE document_files (
  id TEXT PRIMARY KEY,                      -- fil_<uuidv7>, immutable across renames
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,                       -- POSIX relative path e.g. "sections/intro.tex"
  kind TEXT NOT NULL CHECK (kind IN ('text', 'binary')),
  mime_type TEXT NOT NULL,
  yjs_doc_key TEXT,                         -- "prj_<id>:file:<file_id>" for text files
  blob_sha256 TEXT,                         -- SHA-256 content hash for binary files
  size_bytes INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,                          -- Soft delete preserves comment/proposal refs
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, path) WHERE deleted_at IS NULL
);

-- 2. Yjs Persistence (append-only update log + compacted snapshots)
CREATE TABLE yjs_snapshots (
  doc_key TEXT PRIMARY KEY,
  state_blob BLOB NOT NULL,                 -- Y.encodeStateAsUpdate(doc)
  state_vector BLOB NOT NULL,               -- Y.encodeStateVector(doc)
  compacted_seq INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE yjs_updates (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_key TEXT NOT NULL,
  update_blob BLOB NOT NULL,
  principal_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_yjs_updates_doc ON yjs_updates(doc_key, seq);

-- 3. Revisions / Snapshots (Tier 2 Git Anchors)
CREATE TABLE revisions (
  id TEXT PRIMARY KEY,                      -- rev_<uuidv7>
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  git_commit_oid TEXT NOT NULL,             -- 40-char SHA-1 / 64-char SHA-256
  parent_commit_oids_json TEXT NOT NULL,    -- JSON array of parent OIDs
  yjs_state_vectors_json TEXT NOT NULL,     -- Map<file_id, base64(stateVector)>
  kind TEXT NOT NULL CHECK (kind IN ('auto', 'manual', 'proposal_merge', 'rollback', 'import')),
  label TEXT,                               -- Optional human checkpoint name, e.g. "NeurIPS Abstract Freeze"
  summary TEXT,
  created_by_principal_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_revisions_project ON revisions(project_id, created_at DESC);

-- 4. Proposals / Simultaneous Editions (default cap: max_open_proposals = 5 per agent)
CREATE TABLE proposals (
  id TEXT PRIMARY KEY,                      -- prp_<uuidv7>
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  rationale TEXT NOT NULL,                  -- Mandatory structured rationale (Park & Lee CHI '23)
  description_md TEXT NOT NULL DEFAULT '',
  git_ref TEXT NOT NULL,                    -- Canonical handle-independent ref: "refs/proposals/prp_019..."
  revision_number INTEGER NOT NULL DEFAULT 1, -- Increments on update_proposal / Request Revision
  base_revision_id TEXT NOT NULL REFERENCES revisions(id),
  base_commit_oid TEXT NOT NULL,
  head_commit_oid TEXT NOT NULL,
  author_principal_id TEXT NOT NULL,        -- Human or Agent
  owner_user_id TEXT NOT NULL,              -- Accountable human owner
  visibility TEXT NOT NULL CHECK (visibility IN (
    'team_visible', 'owner_staged'
  )) DEFAULT 'team_visible',                -- Supports Owner-Staged / Sponsor-to-Share
  status TEXT NOT NULL CHECK (status IN (
    'draft', 'open', 'merged', 'rejected', 'superseded', 'withdrawn'
  )),
  mergeability TEXT NOT NULL CHECK (mergeability IN (
    'unknown', 'clean', 'auto_rebased', 'conflicted'
  )) DEFAULT 'unknown',
  verification_badges_json TEXT NOT NULL DEFAULT '{"compile_status":"unchecked","ref_integrity":"unchecked","novel_claim_flags":[]}',
  evaluated_against_head_oid TEXT,          -- Last live/main OID checked
  supersedes_proposal_ids_json TEXT NOT NULL DEFAULT '[]', -- For agent synthesis proposals
  superseded_by_proposal_id TEXT REFERENCES proposals(id),
  merged_revision_id TEXT REFERENCES revisions(id),
  merged_by_principal_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_proposals_project_status ON proposals(project_id, status, visibility);

-- Materialized Hunk & Clash Index (recomputed lazily when main moves or proposal updates)
CREATE TABLE proposal_hunks (
  id TEXT PRIMARY KEY,                      -- hnk_<uuidv7>
  proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL REFERENCES document_files(id),
  section_path TEXT,                        -- e.g. "3. Experiments > 3.2 Ablations"
  unit_kind TEXT NOT NULL,                  -- sentence | paragraph | math_env | latex_block | bib_entry | binary
  base_start_relpos TEXT,                   -- base64(Y.RelativePosition) anchored to live Y.Doc
  base_end_relpos TEXT,
  base_text TEXT NOT NULL,
  proposed_text TEXT NOT NULL,
  canonical_text_at_eval TEXT,              -- Populated if live head diverged from base
  status TEXT NOT NULL CHECK (status IN ('clean', 'auto_rebased', 'conflicted')),
  syntax_risk TEXT NOT NULL DEFAULT 'none'  -- none | unbalanced_env | citation_changed
);
CREATE INDEX idx_hunks_proposal ON proposal_hunks(proposal_id);
CREATE INDEX idx_hunks_file ON proposal_hunks(file_id);

-- 5. Anchored Inline Comments (Surviving Live Edits)
CREATE TABLE anchored_comments (
  id TEXT PRIMARY KEY,                      -- cmt_<uuidv7>
  thread_id TEXT NOT NULL,                  -- Groups replies on the same anchor
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL REFERENCES document_files(id),
  proposal_id TEXT REFERENCES proposals(id) ON DELETE CASCADE, -- NULL = canonical doc
  anchor_start_relpos TEXT NOT NULL,        -- base64(Y.encodeRelativePosition(...))
  anchor_end_relpos TEXT NOT NULL,
  fallback_quote_exact TEXT NOT NULL,       -- W3C Web Annotation TextQuoteSelector fallback
  fallback_quote_prefix TEXT NOT NULL,      -- 32 chars before
  fallback_quote_suffix TEXT NOT NULL,      -- 32 chars after
  base_revision_id TEXT NOT NULL REFERENCES revisions(id),
  author_principal_id TEXT NOT NULL,
  body_md TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'orphaned')) DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_comments_file ON anchored_comments(project_id, file_id, status);

-- 6. Structured Discussion Threads (Big-Picture Debates & Multi-Agent SOP Rounds)
CREATE TABLE discussion_threads (
  id TEXT PRIMARY KEY,                      -- dsc_<uuidv7>
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL CHECK (scope_type IN (
    'project', 'file', 'section', 'proposal', 'diagnostic'
  )),
  scope_ref TEXT,                           -- file_id, section slug, proposal_id, or diagnostic hash
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'locked')) DEFAULT 'open',
  stage TEXT NOT NULL CHECK (stage IN (
    'framing', 'blind_propose', 'critique', 'synthesize', 'awaiting_human', 'closed', 'open_qa'
  )) DEFAULT 'open_qa',
  blind_round_deadline TEXT,                -- ISO-8601 UTC; hides peer Round-1 agent posts until reveal
  synthesis_card_json TEXT,                 -- Pinned Co-STORM Synthesis Card populated on awaiting_human
  promoted_from_comment_thread_id TEXT,     -- Set when promoted 1-click from an inline comment thread
  max_agent_turns_without_human INTEGER NOT NULL DEFAULT 6,
  max_turns_per_agent_per_round INTEGER NOT NULL DEFAULT 2,
  linked_proposal_ids_json TEXT NOT NULL DEFAULT '[]',
  created_by_principal_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE discussion_messages (
  id TEXT PRIMARY KEY,                      -- msg_<uuidv7>
  thread_id TEXT NOT NULL REFERENCES discussion_threads(id) ON DELETE CASCADE,
  in_reply_to_id TEXT REFERENCES discussion_messages(id),
  author_principal_id TEXT NOT NULL,
  message_type TEXT NOT NULL CHECK (message_type IN (
    'proposal', 'critique', 'evidence', 'question', 'synthesis', 'decision', 'comment'
  )) DEFAULT 'comment',                     -- 'decision' is strictly human-only; agents banned from '@all'
  body_md TEXT NOT NULL,
  blind_round_hidden INTEGER NOT NULL DEFAULT 0, -- 1 during active blind_propose until reveal
  endorsements_json TEXT NOT NULL DEFAULT '[]',  -- Non-turn "+1" / agreement principal IDs (anti-spam)
  mentions_json TEXT NOT NULL DEFAULT '[]', -- Array of principal handles / topic tags (no @all for agents)
  referenced_hunk_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_disc_messages_thread ON discussion_messages(thread_id, created_at ASC);
```

#### How Anchored Comments Survive Text Edits
1. **Primary Anchor (`Y.RelativePosition`):** When a user or agent comments on range `[startIdx, endIdx]` in `Y.Text`, we store `startRel = Y.createRelativePositionFromTypeIndex(ytext, startIdx, 0)` (sticks to the right of insertions before the range) and `endRel = Y.createRelativePositionFromTypeIndex(ytext, endIdx, -1)` (sticks to the left of insertions after the range). As humans type anywhere before, inside, or after the commented passage, `Y.createAbsolutePositionFromRelativePosition()` resolves the exact updated character offsets in $O(1)$–$O(\log n)$ time.
2. **Deletion & Rollback Fallback (`TextQuoteSelector`):** If the entire anchored span is deleted (start and end collapse to the same index) or the document is rolled back to a pre-anchor revision, the client runs a bounded fuzzy search using `(fallback_quote_prefix, fallback_quote_exact, fallback_quote_suffix)`. If found (e.g., cut-and-pasted to another paragraph), it offers a one-click re-anchor; if truly deleted, the comment transitions to `status = 'orphaned'` and remains readable in the thread drawer with its original quoted excerpt intact.

---

## 3. Merge Clash Detection & Resolution Engine

### 3.1 Why Raw Git Line-Diff Fails for Academic LaTeX
Standard `git merge` / `diff3` operates on newline-delimited lines. In academic LaTeX:
- **False-positive clashes:** Overleaf users routinely write an entire 8-sentence paragraph on a single line. If Human Alice fixes a typo in sentence 1 while Agent Bob refines equation references in sentence 6, line-based `diff3` flags the entire paragraph as a hard conflict.
- **Unsafe character merges:** Conversely, pure character-level diffing can silently interleave two valid edits into broken LaTeX (e.g., merging `\cite{smith2024}` and `\cite{jones2025}` into `\cite{smitjones2025}`).
- **`.bib` churn:** Multiple agents adding citations at the end of `references.bib` constantly collide on the trailing line in line-based Git.

### 3.2 Two-Stage Hybrid Merge Pipeline

```mermaid
flowchart TD
    Trigger["Trigger: Proposal Created / Updated OR Live Y.Doc Settled"]
    S1["Stage 1: Bare Git In-Memory 3-Way Check<br/>(git merge-tree --write-tree --merge-base=base live_head prop_head)"]
    Check1{"Exit Code == 0?"}
    FastClean["Status: clean / auto_rebased<br/>(No overlapping file hunks)"]
    Classify{"Conflicted File Kind?"}
    Binary["Binary / Rename / Delete Clash<br/>(File-level Keep Canonical vs Keep Proposal)"]
    S2["Stage 2: LaTeX-Aware Semantic 3-Way Merge<br/>(Segment into Sentences, Macros, Math Envs, BibTeX Entries)"]
    Check2{"Semantic Overlap?"}
    ProseRebase["Status: auto_rebased<br/>(Disjoint sentences/bib entries merged cleanly;<br/>flagged for optional human glance)"]
    ConflictHunks["Emit Structured ConflictHunk[]<br/>(Anchored via Y.RelativePosition; zero conflict markers in live doc)"]
    Matrix["Update Pairwise Proposal Clash Matrix<br/>(Detect Proposal A vs Proposal B overlaps)"]

    Trigger --> S1 --> Check1
    Check1 -->|Yes| FastClean --> Matrix
    Check1 -->|No| Classify
    Classify -->|"Binary / Tree"| Binary --> Matrix
    Classify -->|".tex / .bib"| S2 --> Check2
    Check2 -->|No| ProseRebase --> Matrix
    Check2 -->|Yes| ConflictHunks --> Matrix
```

#### Stage 1: Zero-Checkout Bare-Repo Check (`git merge-tree`)
- Execute `git merge-tree --write-tree --merge-base=<base_commit_oid> <live_snapshot_oid> <proposal_head_oid>` directly on the bare repository with `-z` output parsing.
- Because `git merge-tree` never touches a working tree or index, dozens of open proposals can be evaluated concurrently in parallel worker threads without locks.
- Exit code `0` gives the exact merged tree OID immediately. Exit code `1` returns exact `(stage1_base_blob, stage2_canonical_blob, stage3_incoming_blob, path)` tuples for only the conflicted files.

#### Stage 2: LaTeX-Aware Semantic Segmentation & 3-Way Merge
For each conflicted `.tex` or `.bib` file, fetch the 3 blobs (`Base`, `Canonical`, `Incoming`) and tokenize into **semantic merge units** before running Patience/Myers `diff3`:
1. **`.tex` Structural Lexer** (lightweight recursive-descent scanner, not a full TeX macro expander):
   - **Protected Atomic Blocks:** Inline math (`$...$`, `\(...\)`), display math (`\[...\]`, `\begin{equation}...\end{equation}`, `align`, `gather`), citations/refs (`\cite[...]{...}`, `\ref{...}`, `\label{...}`), and table rows (`\\` inside `tabular`). Edits inside the same atomic block never split mid-macro.
   - **Structural Boundaries:** `\section`, `\subsection`, `\paragraph`, `\begin{...}`, `\end{...}`, blank-line paragraph breaks, and `%` comment lines.
   - **Prose Sentence Splitter:** Inside normal text paragraphs, split on sentence terminators (`[.!?]\s+`) while ignoring academic abbreviations (`Fig.`, `Eq.`, `Sec.`, `Tab.`, `et al.`, `e.g.`, `i.e.`, `cf.`, `vs.`, `Dr.`, `Prof.`, single-letter initials, and `\~` non-breaking spaces).
2. **`.bib` Entry-Level Merger:**
   - Parse into `Map<citation_key, raw_entry_text>` + preamble/comments.
   - Additions of distinct citation keys (`@inproceedings{foo2025,...}` vs `@article{bar2025,...}`) **always auto-merge cleanly**, even if both were appended to the end of `references.bib`.
   - Only edits to the **same citation key** produce a structured `ConflictHunk` (`unit_kind: 'bib_entry'`).
3. **Post-Resolution Syntax Guard (<5 ms):**
   - Validates balanced `{` / `}`, balanced `\begin{X}` / `\end{X}` stacks, and unclosed math delimiters on the merged file. Any imbalance attaches `syntax_risk: 'unbalanced_env'` so the UI warns the user before committing to `main`.

### 3.3 Pairwise Multi-Proposal Clash Detection
When 3 agents propose competing rewrites of `\section{Method}`, all 3 might initially be `clean` against `main`—until the first one is accepted. To surface competition *before* merge time:
- Maintain an interval index over `(file_id, resolved_start_offset, resolved_end_offset)` for all `open` proposals.
- Compute overlapping clusters (`ClashGroup`): e.g., *"Proposals `#101 (Clarity Bot)`, `#102 (Reviewer Bot)`, and `#105 (Bob's Draft)` all modify `sections/method.tex` lines 40–78"*.
- Expose this cluster via `GET /api/v1/projects/:projectId/proposals/conflicts` and the MCP `check_conflicts` / `compare_proposals` tools so both humans (side-by-side comparison UI) and agents (pre-submission overlap checks) can coordinate early.

### 3.4 Exact Conflict Resolution Workflow
Raw Git markers (`<<<<<<<`, `=======`, `>>>>>>>`) are **never** injected into the canonical `Y.Doc`. Every overlapping clash is resolved through structured `ConflictResolution` operations:

```ts
export type HunkResolutionAction =
  | { kind: 'accept_canonical' }
  | { kind: 'accept_incoming' }
  | { kind: 'accept_both'; order: 'canonical_first' | 'incoming_first'; separator?: string }
  | { kind: 'manual_edit'; resolvedText: string }
  | { kind: 'delegate_agent_synthesis'; targetAgentId: string; instruction?: string };

export interface MergeProposalRequest {
  proposalId: string;
  expectedLiveHeadVector: Record<string, string>; // Optimistic concurrency guard
  hunkResolutions: Record<string, HunkResolutionAction>;
  commitMessage?: string;
}
```

#### Resolution Paths
1. **Direct Human Resolution (`accept_canonical` / `accept_incoming` / `accept_both` / `manual_edit`):**
   - Server acquires a short per-project merge lock (<50 ms).
   - Verifies that no human edited inside the exact byte span of any conflicted hunk since the user opened the resolver (using `expectedLiveHeadVector`). If an untouched section of the file changed live, the merge still succeeds cleanly; if the exact conflicted hunk changed live, server returns `409 Conflict` with only that refreshed hunk.
   - Applies minimal diff transactions to live `Y.Text`, writes the 2-parent Git merge commit to `refs/heads/main`, marks the proposal `merged`, and asynchronously re-evaluates remaining open proposals.
2. **Agent-Assisted Synthesis (`delegate_agent_synthesis`):**
   - Clicking "Ask Agent to Synthesize" does **not** directly mutate `main`.
   - Server emits a `synthesis_requested` event (via SSE/MCP notification) containing `{ baseText, canonicalText, incomingTexts[], surroundingSectionContext, userInstruction, competingProposalIds }` to the chosen agent.
   - The agent responds by creating a **new child Proposal** branched from the latest `main` head with `supersedes_proposal_ids: [p_101, p_102]`.
   - The human reviews and accepts that synthesized proposal like any other—keeping humans firmly in control and automatically marking superseded proposals `superseded` on merge.

---

## 4. Local Compilation Architecture

### 4.1 Design Philosophy: Zero Central Compile Server
Running TeX Live centrally is the #1 operational, security, and scaling headache of Overleaf CE (Docker sandboxes, timeouts, package version drift, high CPU bills). Instead, **every user compiles locally on their own machine**, enjoying native CPU speed, full local TeX Live/MiKTeX packages, offline builds, and zero server compute cost.

### 4.2 Primary Tier: Local Companion Daemon (`colatex daemon`)

A lightweight local CLI/daemon (`colatex`, started via `colatex daemon`) installed once per workstation (distributed as a single executable built with Bun/Node TypeScript—sharing exact Yjs, SyncTeX, and log-parser modules with the server—with a documented wire protocol so a native Rust `yrs` binary can drop in later).

```mermaid
sequenceDiagram
    participant UI as Browser Web App (CM6 + PDF.js)
    participant Hub as Hub Server (LAN/WAN :8443)
    participant D as Local Companion Daemon (colatex daemon 127.0.0.1:47821)
    participant TeX as Local TeX Engine (latexmk / tectonic)

    UI->>D: Pairing handshake (nonce + project_id + scoped_token)
    D->>Hub: Connect Yjs WS + fetch missing SHA-256 blobs
    Hub-->>D: Live Yjs deltas (incremental text updates)
    D->>D: Write changed .tex/.bib to local workspace<br/>(atomic rename, debounce 600ms)
    D->>TeX: Spawn latexmk -pdf -synctex=1 -file-line-error -outdir=build/
    TeX-->>D: Exit code + output.pdf + output.synctex.gz + .log + .fls
    D->>D: Parse .log/.blg into Structured Diagnostics<br/>+ Index SyncTeX coordinates
    D-->>UI: Localhost WS: build_complete (pdfUrl, diagnostics[], pageCountDelta)
    UI->>D: GET /builds/:buildId/output.pdf (zero network hop!)
    D->>Hub: POST /api/v1/projects/:projectId/diagnostics (metadata JSON ONLY, no PDF)
    Hub-->>UI: Broadcast diagnostic badges to collaborators & MCP agents
```

#### Key Subsystems of the Local Companion Daemon

1. **Workspace Layout, Visual PDF Diffs & Multi-Target Preview:**
   ```text
   ~/.cache/colatex/
     blobs/<sha256>                             # Immutable global figure/asset cache (hardlinked)
     projects/<project_id>/
       canonical/                               # Live Yjs mirror (auto-compiled)
         main.tex
         sections/intro.tex
         figures/arch.pdf -> ../../../../blobs/<sha256>
       build/canonical/                         # Isolated aux/bbl/fls/log/synctex.gz/pdf
       previews/<proposal_id>/                  # On-demand Git checkout for pre-merge PDF preview!
       build/previews/<proposal_id>/
       agent-worktrees/<handle>/<proposal_id>/  # Local CLI agent worktree (proposals/<handle>/<id>)
   ```
   - **Pre-Merge Proposal PDF Preview & Visual PDF Diffs (BlattBot Pattern):** Because the daemon mirrors content-addressed blobs via hardlinks, previewing an agent's unmerged proposal takes only milliseconds to materialize `refs/proposals/<proposal_id>` into `previews/<proposal_id>/` and run local `latexmk`. The daemon serves paired PDF endpoints:
     - `GET http://127.0.0.1:47821/builds/:buildId/output.pdf` (canonical/base build)
     - `GET http://127.0.0.1:47821/builds/proposal/:proposalId/output.pdf` (isolated proposal build)
     - Plus `baseBuildId` and `pageCountDelta` in `CompileReport`, enabling client-side **Rendered Visual PDF Diffs** (PDF.js pixel/canvas overlay + venue page-budget delta badge) before accepting any proposal.
   - **Shared Local Agent Bridge:** The exact same `colatex` daemon powers the CLI/File-System Adapter in `agent-middleware.md` by checking out an agent's isolated `refs/proposals/<proposal_id>` worktree (local branch `proposals/<handle>/<proposal_id>`) and watching it with `chokidar`/`notify` to auto-commit edits back to the server's proposal ref.
   - **Optional Phase-2 TexLab LSP Proxy:** When `texlab` is installed locally, `colatex daemon` exposes a localhost WebSocket JSON-RPC proxy (`ws://127.0.0.1:47821/lsp/texlab`) pointed at `canonical/`, giving CodeMirror 6 full semantic `\ref`/`\cite` completion, cross-file go-to-definition, and BibTeX hover previews with zero server overhead.

2. **Pluggable TeX Engine Profiles:**
   Auto-detected on daemon startup, selectable per project (with user local override):
   - **`latexmk` + TeX Live / MiKTeX (Default for full academic compatibility):**
     ```bash
     latexmk -pdf -synctex=1 -interaction=nonstopmode \
       -file-line-error -recorder -outdir=build/canonical main.tex
     ```
     (Switches `-pdf` → `-xelatex` or `-lualatex` per project config; handles `bibtex`, `biber`, `glossaries`, `makeindex`, and multi-pass cross-references automatically. Persistent `build/` dir yields ~0.4–1.5s incremental rebuilds.)
   - **`tectonic` (Fast zero-config modern XeTeX engine):**
     ```bash
     tectonic -X compile main.tex --synctex --keep-logs --outdir build/canonical
     ```
     Automatically fetches missing CTAN packages into a local cache without a 5 GB TeX Live install.

3. **Smart Build Orchestration & Security:**
   - **Debounce & Cancellation:** Debounces incoming Yjs file writes (default `600 ms`, or manual-only mode). If edits arrive mid-compile, sends `SIGTERM` to the active child process group and restarts cleanly.
   - **Dependency Graph via `.fls` (`-recorder`):** Parses `INPUT` lines in `main.fls` so edits to unreferenced draft files or notes do not trigger unnecessary rebuilds.
   - **Strict Localhost Security:**
     - Binds **exclusively** to `127.0.0.1:47821` (never `0.0.0.0`).
     - Requires a per-installation pairing secret (`Authorization: Bearer <local_daemon_secret>`) + explicit Origin allowlist so untrusted browser tabs cannot drive local compilation.
     - **`-no-shell-escape` enforced by default.** Packages requiring `\write18` (`minted`, `svg`, `gnuplot`) require an explicit per-project user confirmation toggle in the local daemon config (`~/.config/colatex/trusted-projects.json`).

4. **Structured LaTeX Error & Warning Parser (Shared with UI & Agents):**
   Raw TeX logs wrap at 79 columns and interleave file stack parentheses `(./sec1.tex ...)`. The daemon runs a 3-stage parser over `.log` + `.blg` (BibTeX/Biber) + `stderr`:
   - **Line Unwrapping & File Stack Tracker:** Rejoins 79-char wrapped paths and tracks active `(file ...)` scopes.
   - **Diagnostic Extraction:** Parses `-file-line-error` entries (`path:line: message`), legacy `! Error` + `l.<line>` fallbacks, `LaTeX Warning: Citation '...' undefined`, `Reference '...' on page N undefined`, `Overfull \hbox`, and Biber/BibTeX missing-key errors.
   - **Path Normalization & CRDT Pinning:** Maps local workspace path back to `(file_id, relative_path)` and attaches a `Y.RelativePosition` at `(line, col)` so error squiggles stay accurate while the user fixes earlier lines.
   - **Diagnostic Schema (published to UI locally + metadata-only to Hub Server for agents):**
     ```ts
     export interface CompileReport {
       buildId: string;
       projectId: string;
       target: { kind: 'canonical'; revisionOid?: string } | { kind: 'proposal'; proposalId: string };
       engine: 'pdflatex' | 'xelatex' | 'lualatex' | 'tectonic' | 'wasm-busytex';
       status: 'success' | 'warnings' | 'failed';
       durationMs: number;
       pageCount: number | null;
       baseBuildId?: string | null;    // Paired canonical build for Visual PDF Diffs
       pageCountDelta?: number | null; // e.g. +1 or -1 page vs base canonical build
       pdfUrl: string;                 // Localhost URL (/builds/:buildId/output.pdf or /builds/proposal/:proposalId/output.pdf)
       diagnostics: CompileDiagnostic[];
       compiledByPrincipalId: string;
       createdAt: string;
     }

     export interface CompileDiagnostic {
       id: string;                 // Deterministic hash of (fileId, line, rule, message)
       severity: 'error' | 'warning' | 'info';
       source: 'tex' | 'bibtex' | 'biber' | 'latexmk';
       fileId: string | null;
       path: string;               // Relative POSIX path
       line: number | null;        // 1-indexed
       column: number | null;
       anchorRelPos: string | null;// Live CRDT anchor
       message: string;            // Concise summary
       rawExcerpt: string;         // 3-5 surrounding log lines for agent context
       hint?: string;              // e.g. "Undefined control sequence \\citep -> missing natbib?"
     }
     ```

5. **SyncTeX Forward & Inverse Search:**
   - Daemon decompresses `build/<target>/<main>.synctex.gz` (via `pako` + `synctex-js`, or native `synctex` binary if present in `PATH`) and caches the spatial index in memory per `buildId`.
   - Applies exact TeX-to-PDF unit conversion: $1\text{ pt}_{\text{TeX}} = 65536\text{ sp}$, $1\text{ in} = 72.27\text{ pt}_{\text{TeX}} = 72\text{ pt}_{\text{PDF}}$ ($\text{scale} = 72 / (72.27 \times 65536)$).
   - **Forward Search (Editor → PDF):** `GET http://127.0.0.1:47821/builds/:buildId/synctex/forward?file=sections/intro.tex&line=42&col=1` → returns `{ page, rects: [{ x, y, width, height }] }` in PDF points; PDF.js scrolls and flashes a highlight box.
   - **Inverse Search (PDF Click → Editor):** `GET http://127.0.0.1:47821/builds/:buildId/synctex/inverse?page=4&x=180.5&y=312.0` → returns `{ fileId, path, line, col }`; CodeMirror 6 focuses that file and line.

### 4.3 Fallback Tier: Zero-Install Browser WASM Engine (BusyTeX)
When a collaborator joins a project from a machine without TeX Live or the local companion daemon (e.g., quick review on a tablet or guest laptop), the web app automatically offers **In-Browser WASM Preview**:
- Runs **BusyTeX** (WASM-compiled `pdftex`/`xetex` + `bibtex`/`biber`) inside a dedicated **Web Worker** so the UI never freezes.
- Mounts active `Y.Doc` text files and fetched SHA-256 binary blobs into the Worker's virtual filesystem; caches TeX Live core bundles (~35–80 MB) in browser `Cache API` / `IndexedDB`.
- Generates `.synctex.gz` in virtual FS and parses it in-browser with `pako` + `synctex-js` for full forward/inverse search.

| Capability | Local Daemon (`latexmk` / TeX Live) | Local Daemon (`tectonic`) | Browser WASM (`BusyTeX`) |
| :--- | :--- | :--- | :--- |
| **Install Friction** | TeX Live/MiKTeX + 1 CLI command | 1 CLI command (auto-fetches packages) | **Zero install** (runs in browser tab) |
| **Incremental Speed (20-page paper)** | **0.4–1.5 s** (cached `.aux`/`.bbl`) | **0.8–2.5 s** | 3–12 s (first boot 10–25 s bundle fetch) |
| **`biblatex` / `biber` / IEEE / NeurIPS** | Full 100% compatibility | High (XeTeX-based; occasional pdfTeX pkg quirk) | Good (WASM Biber + standard TeX Live pkgs) |
| **SyncTeX Forward/Inverse** | Full native | Full native | Full (via in-browser `synctex-js`) |
| **Heavy TikZ / Custom Fonts / `shell-escape`** | Full (opt-in `shell-escape`, OS fonts) | OS fonts; no `shell-escape` | Limited (no `shell-escape`, fonts must be in project) |
| **Proposal Pre-Merge Preview** | Instant via hardlinked worktree | Instant via hardlinked worktree | Supported (separate Worker pass) |

---

## 5. Backend & LAN-First / WAN-Ready Topology

### 5.1 Day-1 Minimal LAN Deployment
The simplest possible starting experience requires **zero cloud accounts, zero Docker Compose stacks, and zero external databases**:

```bash
# Single command on any lab workstation, Mac, or Linux server
colatex serve --port 8443 --data ./colatex-data --mdns
```

Inside this single process:
- **HTTP + SSE + MCP Server** (Fastify/Hono on `:8443`): Serves the Vite-built SPA, REST API (`/api/v1/projects/:projectId/...`, including agent minting at `POST /api/v1/projects/:projectId/agents`), SSE event bus, MCP Streamable HTTP endpoint (`/mcp?project=:projectId`), and Git Smart HTTP endpoint (`/git/:projectId.git` for authenticated local daemon/agent worktrees).
- **Real-Time CRDT Server** (`@hocuspocus/server` attached to the same HTTP upgrade handler at `/ws/yjs`): Manages in-memory `Y.Doc`s, `Awareness`, auth hooks, and debounced persistence.
- **SQLite (WAL mode, `busy_timeout = 5000`)**: Single file `colatex-data/state.sqlite` holding all metadata, proposals, comments, discussions, diagnostics, and Yjs snapshots/updates.
- **Bare Git + Content-Addressed Blobs**: `colatex-data/repos/<project_id>.git` and `colatex-data/blobs/<aa>/<bb>/<sha256>`.
- **Zero-Friction LAN Discovery**: Optional mDNS/Bonjour broadcast (`_colatex._tcp.local`, e.g., `http://lab-paper-hub.local:8443`) plus printed LAN URL and invite link in the terminal.

### 5.2 Evolution Path: LAN → Remote Collaborators → Hosted Cloud

```mermaid
flowchart LR
    P1["Phase 1: Same-Network LAN<br/>Single Binary + SQLite + mDNS<br/>(http://192.168.x.x:8443)"]
    P2["Phase 2: Private WAN / Remote Lab<br/>Same Single Binary behind<br/>Tailscale Serve or Cloudflare Tunnel<br/>(Automatic HTTPS + WSS)"]
    P3["Phase 3: Multi-Team Hosted Cloud<br/>Stateless App Nodes + Hocuspocus Redis<br/>+ PostgreSQL + S3 Blobs + Git Mirror"]

    P1 -->|"Zero code changes"| P2
    P2 -->|"Swap 3 storage/bus adapters"| P3
```

### 5.3 Critical Day-1 Invariants (Non-Negotiable for Clean WAN Expansion)

Getting these **seven invariants** right on Day 1 prevents painful re-architecture when remote collaborators join later:

1. **Real Authentication & Scoped Tokens from Day 1 (Even on LAN):**
   - Never build an "unauthenticated LAN mode" that hardcodes user identity in client headers.
   - Implement a pluggable `AuthProvider` interface on Day 1:
     - *LAN default:* Invite-link / local passphrase registration issuing signed HTTP-only session cookies (humans) and revocable scoped Bearer tokens (`pat_...` for local companion daemons, `agt_...` for agents with explicit capability lists).
     - *WAN upgrade:* Drop in OIDC / GitHub / Google / Tailscale-WhoIs identity headers without touching authorization logic.
   - Every WebSocket (`onAuthenticate`), REST call, Git HTTP fetch/push, and MCP request validates the token and binds a concrete `Principal`.

2. **Relative URLs, Protocol Auto-Upgrade & Reverse-Proxy Readiness:**
   - The frontend never hardcodes `http://localhost` or server IPs. All endpoints use relative paths (`/api/v1/projects/:projectId/...`, `/mcp?project=:projectId`, `/git/:projectId.git`), and WebSocket URLs derive dynamically from `window.location.protocol === 'https:' ? 'wss:' : 'ws:'`.
   - Server honors `X-Forwarded-Proto` / `X-Forwarded-For` behind trusted proxies and sends WebSocket keepalive pings every **25 seconds** so NAT routers, Cloudflare Tunnels, and enterprise proxies never drop idle Yjs or SSE connections.

3. **Solving the HTTPS ↔ Localhost Daemon Mixed-Content Trap Early:**
   - **Critical WAN Gotcha:** On LAN (`http://192.168.1.5:8443`), talking to `http://127.0.0.1:47821` works everywhere. The moment you put the server behind HTTPS (`https://papers.lab.org` via Tailscale/Cloudflare), two browser policies kick in:
     - **Private Network Access (PNA):** Chromium requires the local daemon to respond to CORS preflights with `Access-Control-Allow-Private-Network: true` and `Access-Control-Allow-Origin: <paired_origin>`.
     - **Safari Mixed-Content Block:** Safari blocks `ws://127.0.0.1` from `https://` origins (even though Chromium and Firefox treat `127.0.0.1` as potentially trustworthy).
   - **Day-1 Mitigation:** The local daemon MUST implement PNA preflight headers out of the box, support optional localhost HTTPS (`https://127.0.0.1:47821` via `mkcert` / self-signed cert prompt or `localhost` TLS), and fall back cleanly to HTTP long-polling / SSE if `ws://` is blocked—or automatically fall back to the in-browser WASM compiler when the daemon is unreachable.

4. **Offline-First CRDT Sync & Reconnection Idempotency:**
   - Browser clients persist every open `Y.Doc` to `y-indexeddb`. If a remote user's Wi-Fi drops or a laptop sleeps for 2 hours, local typing continues seamlessly and Yjs reconciles only the missing state-vector delta upon reconnect.
   - All mutation APIs (`create_proposal`, `post_message`, `merge_proposal`) accept an `Idempotency-Key` header so retries over flaky WAN links never create duplicate proposals or comments.

5. **Content-Addressed Immutable Binary Assets & Delta Sync:**
   - Figures and PDFs are served at `/api/v1/projects/:projectId/blobs/:sha256` with `Cache-Control: public, max-age=31536000, immutable` and `ETag`.
   - Remote WAN clients and local daemons download a 15 MB figure exactly once and verify integrity by SHA-256; edits to `.tex` files transfer only tiny Yjs binary deltas (tens of bytes).

6. **Strict Zero-Server-Compile Contract:**
   - The hub server never invokes TeX, never runs untrusted macros, and never stores compiled PDF outputs as primary state. Only tiny structured `CompileReport` JSON payloads flow back to the hub. This keeps server memory/CPU tiny (~100–250 MB RAM for dozens of active papers) and eliminates remote code execution (`\write18`) attack surfaces on a public WAN host.

7. **Clean Storage & Pub/Sub Adapter Interfaces:**
   Code the backend against four narrow interfaces so scaling from Phase 1 (SQLite single node) to Phase 3 (multi-node cloud) is a configuration swap, not a rewrite:

   | Interface | Phase 1–2 (LAN / Single WAN Node) | Phase 3 (Multi-Node Cloud) |
   | :--- | :--- | :--- |
   | `MetadataStore` | SQLite (WAL) via Drizzle/Kysely | PostgreSQL |
   | `BlobStore` | Local filesystem (`data/blobs/`) | S3 / Cloudflare R2 / MinIO |
   | `RealtimeBus` | In-process EventEmitter + Hocuspocus | Redis Pub/Sub (`@hocuspocus/extension-redis`) |
   | `GitStore` | Local bare Git repo (`data/repos/`) | Bare Git on shared NVMe/EFS + optional GitHub/GitLab remote mirror |

---

## 6. Key Tradeoffs & Open Decisions Flagged for Coordination

1. **Yjs + Bare Git vs. Pure Loro CRDT:** Choosing Yjs + Bare Git adds a small bridge layer (`CRDT ↔ Git`), but gives huge wins: native Git worktrees for CLI agents (`agent-middleware.md`), proven `y-codemirror.next` stability (`frontend-ux.md`), and standard Git export/backup (`git clone`).
2. **Per-File `Y.Doc` vs. Single-Project `Y.Doc`:** Per-file `Y.Doc` + manifest `Y.Doc` keeps large papers fast, at the cost of coordinating multi-file proposal merges sequentially inside a short per-project merge lock (a few milliseconds per merge—acceptable for paper writing).
3. **Diagnostic Privacy / Sharing Scope:** By default, local compilation diagnostics are published as structured JSON to the hub so collaborators and agents can help fix LaTeX errors (`read_compile_diagnostics`). Users working on a broken local draft should have a one-click **"Local-Only Build" toggle** to suppress publishing transient diagnostics until ready.
4. **Local Companion Runtime:** Building the v1 local companion in TypeScript (compiled to a single binary via Bun/Node SEA) lets us share exact Yjs, SyncTeX, and LaTeX log-parser code across frontend, server, and daemon; once the wire protocol stabilizes, a ~10 MB Rust (`yrs`) daemon can be swapped in transparently if startup memory footprint becomes a priority.
