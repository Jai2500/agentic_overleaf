# Frontend Architecture & Collaborative UX Specification

## 1. Design Philosophy & Core UX Principles

An Overleaf-class academic writing tool lives or dies by **writing flow**. When authors are drafting an introduction, refining a theorem, or polishing figures before a submission deadline, collaboration tooling must stay calm, predictable, and subordinate to the manuscript.

This frontend architecture is designed around five non-negotiable UX principles:

1. **Story First, Tooling Second**: The default workspace mirrors Overleaf's proven 3-pane mental model (**Files/Outline | LaTeX Editor | Live Local PDF**). Multi-agent and multi-human workflows live in progressive-disclosure drawers and lightweight editor gutter markers—never competing with the text.
2. **Graceful Degradation Across the Agent Spectrum**:
   - **Zero-Agent Mode**: A user with no connected agents sees zero AI clutter, zero agent onboarding banners, and zero agent terminology in their editor. It feels like a crisp, fast Overleaf powered by local compilation, plus an optional **"Collapse Agent-to-Agent Chatter"** filter so teammates' agents never overwhelm a non-agent author.
   - **Single-Agent & Multi-Agent Modes**: Adding 1 to $N$ agents (from any harness) progressively unlocks proposal overlays, InkSync verification badges, attribution badges, Owner-Staged sponsorship, structured agent discussion controls, and one-click compile-error handoff.
3. **Canonical Draft vs. Isolated Proposals**: Live real-time typing (CRDT) is reserved for humans (and explicitly opted-in `co-editor` agents, which automatically yield via **Human Territory Preemption** whenever a human cursor enters the section). By default, agents—and humans working in "Suggest/Draft" mode—produce **isolated Proposals** layered *over* the document. Agents never yank the cursor away from a typing author or break the live PDF build mid-sentence.
4. **Transparent Provenance & Calibration**: Every cursor, comment, proposal, and discussion post clearly distinguishes **Humans** from **Agents**, always displaying the owning human (`Reviewer Bot · Alice`), mandatory edit rationales, and automated **Warn–Verify–Audit** checks.
5. **Local-First Compilation Loop**: Every user compiles LaTeX on their own machine via `colatex daemon` (`127.0.0.1:47821`, wrapping native TeX Live / MiKTeX + `latexmk -synctex=1`), with an in-browser **BusyTeX WASM** fallback for zero-install reviewers. Recompiles update the PDF smoothly without white-screen flashes, with bidirectional SyncTeX click-to-jump, **Rendered Visual PDF Diffs**, and structured clickable diagnostics.

---

## 2. Frontend Tech Stack & Component Architecture

### 2.1 Technology Stack

| Layer | Choice | Concrete Rationale |
| :--- | :--- | :--- |
| **App Framework & Build** | **React 19 + TypeScript (strict) + Vite 6** | Fast HMR, strict type safety across CRDT/API/daemon boundaries, minimal bundle overhead for LAN-hosted static serving. |
| **Styling & Primitives** | **Tailwind CSS v4 + Radix UI (Dialog, Popover, Tabs, Tooltip, Command)** | Accessible keyboard navigation, composable overlays/drawers, crisp design-token theming (Light / Dark / High-Contrast). |
| **LaTeX Code Editor** | **CodeMirror 6** (`@codemirror/state`, `@codemirror/view`, `@codemirror/merge`) | Modular immutable state transactions, first-class decoration APIs for proposal overlays/gutters/conflict bands, mobile & large-file performance, mature `y-codemirror.next` binding. |
| **LaTeX Language Intelligence** | **Phase 1**: Lezer LaTeX/BibTeX grammar + Web Worker indexer<br>**Phase 2 (Optional)**: **TexLab LSP** JSON-RPC proxy via `colatex daemon` | Immediate zero-install syntax highlighting, `\cite{}` (`.bib`), `\ref{}`/`\eqref{}` (`\label{}`), and `\includegraphics{}` autocomplete in Phase 1; seamless upgrade to full TexLab semantic diagnostics, hover docs, and formatting when the local daemon is connected. |
| **Real-Time Sync (CRDT)** | **Yjs** (`yjs`, `y-codemirror.next`, `@hocuspocus/provider` with `HocuspocusProviderWebsocket`, `y-indexeddb`) | Multiplexed per-file `Y.Doc`s keyed by immutable UUIDv7 `file_id` (renames never break anchors), live Awareness cursors, `Y.RelativePosition` anchors + W3C `TextQuoteSelector` fallback, and IndexedDB offline persistence. |
| **Local PDF Viewer & SyncTeX** | **PDF.js** (`pdfjs-dist`) + custom double-buffered & visual-diff canvas renderer | Renders compiled PDFs served locally from `127.0.0.1:47821` (or BusyTeX WASM blob) with selectable text layer, virtualized pages, zero-flicker recompile swap, pixel/region **Visual PDF Diff** overlay, and SyncTeX forward/inverse jump. |
| **Server / Async State** | **TanStack Query v5** + **Server-Sent Events / WebSocket Event Bus** | Caches Git-backed Proposals (`refs/proposals/<proposal_id>`), Discussions, Revision Checkpoints, and Agent Roster; applies incremental live updates via `after_seq` resumable event stream. |
| **Local UI & Daemon State** | **Zustand** (persisted layout slice + ephemeral UI slice) | Reactive store for pane split ratios, 3 Calmness Modes, 15s Active Typing Shield timer, Breakpoint-Batched Digest queue, active proposal overlays, and `colatex daemon` WebSocket telemetry. |

### 2.2 Three-Domain State Management Architecture

Mixing live keystroke CRDT state with Git-backed proposal state and local UI preferences causes re-render storms and desynchronization bugs. The frontend enforces strict separation across **three state domains**:

```mermaid
flowchart TB
    subgraph Browser["Frontend SPA (React 19 + TypeScript)"]
        direction TB
        subgraph D1["Domain 1: Live CRDT State (Yjs + Hocuspocus Multiplexer)"]
            YManifest["Project Manifest Y.Doc (File Tree keyed by UUIDv7 file_id)"]
            YFiles["Lazy Per-File Y.Docs (Multiplexed over HocuspocusProviderWebsocket)"]
            YAware["Yjs Awareness (Human & Co-Editor Cursors, Active Section, Ephemeral Activity)"]
            YIDB["y-indexeddb (Offline Persistence)"]
            YManifest <--> YIDB
            YFiles <--> YIDB
        end

        subgraph D2["Domain 2: Collaboration & VCS State (TanStack Query + Event Bus)"]
            Proposals["Proposals, Verification Badges & Visibility (owner_staged | team_visible)"]
            Conflicts["Merge Clash Hunks & 3-Way State"]
            Comments["Anchored Inline Comment Threads"]
            Board["Discussion Board SOP Topics, Blind Round & Synthesis Cards"]
            History["Revision Checkpoints, Diffs & Provenance Ledger"]
            Roster["Connected Agents, Capabilities & Budgets"]
        end

        subgraph D3["Domain 3: Local Workspace & Daemon State (Zustand)"]
            Calmness["3 Calmness Modes + 15s Active Typing Shield + Breakpoint Digest Queue"]
            Inspector["Inspected Proposal IDs, Diff Mode (Inline | Side-by-Side | Visual PDF Diff)"]
            CompileState["colatex daemon Status, Build Telemetry, Parsed Diagnostics & PNA State"]
            SyncTeX["SyncTeX Forward/Inverse Highlight State"]
        end

        CM6["CodeMirror 6 Editor View"]
        PDF["PDF.js Double-Buffered & Visual-Diff Viewer"]
        Drawer["Collaboration & Agents Workspace"]

        D1 <--> CM6
        D2 --> CM6
        D2 <--> Drawer
        D3 <--> CM6
        D3 <--> PDF
        D3 <--> Drawer
    end

    Server["LAN / Remote Hub (:8443 — Hocuspocus WS + /api/v1 REST/SSE)"]
    Daemon["colatex daemon (127.0.0.1:47821 — latexmk/TeX Live + SyncTeX + opt. TexLab LSP)"]
    WASM["Zero-Install Fallback: In-Browser BusyTeX WASM Worker"]

    D1 <-->|"Multiplexed Yjs WS"| Server
    D2 <-->|"REST + Resumable SSE/WS"| Server
    D3 <-->|"Local WS + HTTP PDF/SyncTeX"| Daemon
    D3 -.->|"Fallback / Safari PNA Fallback"| WASM
```

### 2.3 Canonical TypeScript State Models

Aligned 1:1 with the canonical contract shared across `sync-vcs-compile.md` and `agent-middleware.md`:

```typescript
// Unified Identity & Provenance
export interface Principal {
  id: string;
  kind: 'human' | 'agent';
  handle: string; // e.g., "alice" or "reviewer-bot"
  display_name: string; // e.g., "Alice" or "Reviewer Bot"
  owner_user_id: string; // Self for human; owning human's ID for agent
  owner_display_name?: string; // UI-hydrated -> rendered as "Reviewer Bot · Alice"
  role_tag?: string; // e.g., "clarity-editor", "citation-auditor"
  capability: 'observer' | 'reviewer' | 'proposer' | 'co-editor';
  harness_hint?: 'claude-code' | 'antigravity' | 'cursor' | 'codex' | 'opencode' | 'cli' | 'custom';
  model_hint?: string; // e.g., "claude-sonnet-4", "gemini-2.5-pro"
  color_token?: string; // Human accent token; agent derives desaturated tint of owner
  status?: 'online' | 'working' | 'preempted' | 'paused' | 'offline';
  current_activity?: string; // e.g., "Checking citations in §3"
}

// Rename-safe & deletion-resilient document anchor
export interface DocumentAnchor {
  file_id: string; // Immutable UUIDv7 from Project Manifest Y.Doc
  file_path: string; // Display path resolved via manifest
  start_rel_pos: Uint8Array; // Encoded Y.RelativePosition
  end_rel_pos: Uint8Array;
  text_quote_selector: {
    // W3C TextQuoteSelector fallback if surrounding text is rewritten/rolled back
    exact: string;
    prefix: string;
    suffix: string;
  };
  fallback_start_line: number;
  fallback_end_line: number;
}

// InkSync Warn–Verify–Audit Badges attached to every Proposal
export interface VerificationBadges {
  compile_status: 'pass' | 'warn' | 'fail' | 'pending' | 'unchecked';
  ref_integrity: {
    status: 'pass' | 'warn' | 'fail';
    broken_cites: string[];
    broken_refs: string[];
  };
  novel_claim_flags: Array<{
    snippet: string;
    reason: 'uncited_claim' | 'altered_number' | 'new_result_claim';
  }>;
  page_delta?: number; // e.g., -0.4 pages (computed by local daemon preview build)
}

// Isolated Proposal / Simultaneous Edition (backed by refs/proposals/<proposal_id>)
export interface Proposal {
  id: string; // e.g., "P-14"
  title: string;
  rationale: string; // Mandatory — surfaced on cards & required before accept/share
  author: Principal;
  base_revision_id: string;
  status: 'draft' | 'open' | 'merged' | 'rejected' | 'superseded' | 'withdrawn';
  mergeability: 'unknown' | 'clean' | 'auto_rebased' | 'conflicted';
  visibility: 'team_visible' | 'owner_staged'; // Owner-staged allows private review before sponsoring to team
  revision_number: number; // Increments on "Request Revision"
  verification_badges: VerificationBadges;
  supersedes_proposal_ids: string[];
  superseded_by_proposal_id?: string;
  files_touched: string[];
  hunks: ProposalHunk[];
  linked_discussion_id?: string;
  created_at: string;
  updated_at: string;
}

export interface ProposalHunk {
  id: string;
  file_id: string;
  file_path: string;
  anchor: DocumentAnchor;
  base_text: string;
  proposed_text: string;
  clash_state?: {
    overlapping_proposal_ids: string[];
    live_current_text: string;
    severity: 'auto_rebasable' | 'semantic_clash';
  };
}

// Anchored Inline Comment Thread
export interface InlineCommentThread {
  id: string;
  anchor: DocumentAnchor;
  status: 'open' | 'resolved';
  promoted_to_discussion_id?: string; // Set when 1-click "Promote to Board" is used
  linked_proposal_id?: string;
  messages: ThreadMessage[];
}

// Macro Discussion Board Topic (Structured Multi-Agent SOP)
export type DiscussionStage =
  | 'framing'
  | 'blind_propose'
  | 'critique'
  | 'synthesize'
  | 'awaiting_human'
  | 'closed'
  | 'open_qa';

export type DiscussionMessageType =
  | 'proposal'
  | 'critique'
  | 'evidence'
  | 'question'
  | 'synthesis'
  | 'decision' // Human-only
  | 'comment';

export interface DiscussionTopic {
  id: string;
  title: string;
  category: 'structure' | 'argument' | 'review-round' | 'todo' | 'decision';
  stage: DiscussionStage;
  blind_round_deadline?: string; // Visible countdown during blind_propose
  promoted_from_comment_thread_id?: string;
  linked_sections: string[];
  linked_proposal_ids: string[];
  synthesis_card?: {
    generated_at: string;
    agreements: string[];
    disagreements: string[];
    options: Array<{ label: string; summary: string; linked_proposal_id?: string }>;
  };
  agent_budget: {
    turns_used_since_human: number;
    max_agent_turns_without_human: number; // Default: 6
    max_turns_per_agent_per_round: number; // Default: 2
    agents_paused: boolean;
  };
  messages: StructuredDiscussionMessage[];
}

export interface StructuredDiscussionMessage {
  id: string;
  author: Principal;
  message_type: DiscussionMessageType;
  body_markdown: string;
  blind_round_hidden?: boolean; // Masked to peer agents until blind_propose reveals
  endorsements: Array<{ principal_id: string; display_name: string }>; // Non-turn "+1" chips
  created_at: string;
}

// Calmness & Local Workspace UI State (Zustand)
export type CalmnessMode = 'focus' | 'co_writing' | 'review_orchestration';

export interface LocalCompilerState {
  engine_mode: 'local-daemon' | 'browser-wasm' | 'disconnected';
  engine_name: string; // e.g., "latexmk (TeX Live 2025)" or "BusyTeX WASM"
  daemon_url: string; // Default: "http://127.0.0.1:47821"
  pna_fallback_active: boolean; // True if HTTPS->localhost blocked (e.g., Safari) -> BusyTeX/relay hint
  lsp_connected: boolean; // Optional Phase-2 TexLab LSP over colatex daemon
  status: 'idle' | 'compiling' | 'success' | 'warnings' | 'error';
  stage_label?: string; // e.g., "Pass 2/3 · biber"
  auto_compile: boolean;
  share_diagnostics_with_hub: boolean; // Local-only build toggle to mute transient broken drafts
  last_compile_ms?: number;
  active_build_id?: string;
  page_count?: number;
  page_budget_limit?: number; // Optional venue limit, e.g., 9 pages for NeurIPS
  diagnostics: CompileDiagnostic[];
  pdf_view_mode: 'live' | 'proposal_preview' | 'visual_pdf_diff';
  previewing_proposal_id?: string;
}
```

### 2.4 CodeMirror 6 Custom Extension Stack

The LaTeX editor is assembled from composable CodeMirror 6 extensions so calmness modes and Zero-Agent mode reconfigure via `Compartment.reconfigure(...)` in a single atomic transaction without remounting:

| Extension | Type | Responsibility |
| :--- | :--- | :--- |
| `yCollabExtension` | Plugin (`y-codemirror.next`) | Binds per-file `Y.Text` to CodeMirror state; renders human carets (solid) and opted-in `co-editor` agent carets (dashed + owner badge; dimmed with `Yielded to human` pill during Human Territory Preemption). |
| `proposalGutterExtension` | `gutter()` + `StateField` | Renders compact stacked pills (`[1P]`, `[2P]`, `[⚡Clash]`) in a 28px semantic gutter. Hidden in *Focus* mode; quiet muted dots in *Co-Writing*; full count + badge in *Review & Orchestration*. |
| `proposalOverlayField` | `StateField<DecorationSet>` | Projects *non-destructive* inline diff previews (deletions in muted rose strikethrough, insertions as inline widgets) *only* for proposals the user explicitly pins/inspects—never mutating `Y.Text`. |
| `commentHighlightField` | `StateField<DecorationSet>` | Resolves `Y.RelativePosition` (falling back to `TextQuoteSelector`) to live offsets; applies subtle warm underline (brighter when selected). |
| `compileDiagnosticLinter` | `@codemirror/lint` source | Consumes parsed `CompileDiagnostic[]` from `colatex daemon` (or BusyTeX WASM / Phase-2 TexLab LSP) for gutter icons + hover tooltips with `Jump to Log` / `Ask Agent to Fix`. |
| `latexIntelligence` | Autocomplete + Hover | Phase-1 Web Worker (`\cite`, `\ref`, `\eqref`, `\begin`, `\includegraphics`, inline math preview); seamlessly delegates to Phase-2 **TexLab LSP** over `colatex daemon` when enabled. |
| `activeTypingShieldListener` | `EditorView.updateListener` | Tracks local keystroke bursts; engages the **15-second Active Typing Shield** (suppressing all non-critical toasts, digest popups, and proposal badge animations until 15s after the last keystroke or a natural sentence/save breakpoint). |
| `synctexFlashEffect` | `StateEffect` + Decoration | Pulses target line/column for 1.2s on inverse SyncTeX jump from PDF.js. |
| `calmnessCompartment` | `Compartment` | Dynamically reconfigures gutters, comment highlights, and inline overlays cleanly across *Focus*, *Co-Writing*, and *Review & Orchestration* modes. |

### 2.5 Frontend Component Hierarchy

```text
AppShell
├── TopWorkspaceBar
│   ├── ProjectBreadcrumb & NamedCheckpointPill
│   ├── PresenceCluster (Humans + active Agent squircles with owner tooltips)
│   ├── CalmnessModeSelector (Focus | Co-Writing | Review & Orchestration + Breakpoint Digest pill)
│   ├── ConnectAgentButton (subtle in Zero-Agent mode; shows active count when agents exist)
│   └── LocalCompilerStatusPill (colatex daemon / BusyTeX badge + compile time + page count + errors)
├── MainSplitPane (resizable, persisted via Zustand)
│   ├── LeftNavPane (collapsible, default 230px)
│   │   ├── FileTreePanel (.tex, .bib, figures/, upload/drag-drop, compile-root star)
│   │   └── DocumentOutlinePanel (parsed \section/\subsection tree + quiet proposal/comment dots)
│   ├── CenterEditorPane (flex-1)
│   │   ├── EditorTabBar (open files + active Proposal/Clash contextual banner)
│   │   ├── CodeMirror6LatexEditor (or 3-Way ClashResolverView when resolving clashes)
│   │   └── QuickActionFloatingBar (on selection: "Comment", "Suggest Edit", "Ask Agent...")
│   ├── RightPdfPane (collapsible/resizable, default 42%)
│   │   ├── PdfToolbar (Recompile, Auto-compile, Live|Preview|Visual Diff toggle, SyncTeX, Zoom, Page Budget pill, Dark Invert)
│   │   ├── DoubleBufferedPdfCanvas (PDF.js + TextLayer + Visual Pixel/Region Diff Layer + SyncTeX click)
│   │   └── CollapsibleCompileLogDrawer (structured Errors / Warnings / Raw TeX log + Local-only toggle)
│   └── CollaborationWorkspaceDrawer (collapsible far-right drawer OR bottom dock via Activity Rail)
│       ├── ProposalsTab (Owner-Staged vs Team-Visible filter, Warn-Verify-Audit badges, Edition Comparison Deck)
│       ├── CommentsTab (Anchored inline threads, 1-click "Promote to Board", Open/Resolved filter)
│       ├── DiscussionsTab (Structured SOP Board, Blind Round-1 banner, Pinned Synthesis Card, Expand Overlay)
│       └── HistoryTab (Named checkpoints, Author/Agent filter, Visual Diff, Provenance & Disclosure Report)
├── VerticalActivityRail (36px edge bar: Proposals | Comments | Discussions | History | Agents)
└── Modals & Overlays
    ├── CommandPalette (Cmd/Ctrl+K)
    ├── ConnectAgentModal (MCP / colatex CLI Bridge / REST+SSE + Capabilities & Guardrails)
    ├── DiscussionBoardOverlay (full-canvas view for deep multi-agent/human deliberation)
    └── BreakpointDigestPopover (batched calm summary delivered at natural writing pauses)
```

---

## 3. Core Workspace Layout & Progressive Disclosure

### 3.1 Default 3-Pane Core + Collapsible Collaboration Workspace

By default (**Co-Writing Mode**), **90%+ of screen real estate** belongs to the manuscript and its live compiled PDF—immediately recognizable to any Overleaf user.

```text
+------------------------------------------------------------------------------------------------------------+
| [≡] neural_scaling.tex  [v Draft 2]   (A)(B) [🤖2]  [◐ Co-Writing ▾] [+ Agent] [🟢 Local 0.7s · 8.6/9p][⚙]|
+------------------+------------------------------------------+-------------------------------------+--------+
| FILES  | OUTLINE | main.tex  [×]  method.tex [×]            | [↻] [Auto ✓] [Live|Diff] [↔ Sync]   | RAIL   |
+------------------+------------------------------------------+ [- 110% +] p.3/9 [◐] [Log ▾]        |        |
| ▾ sections/      | 38  \section{Methodology}                +-------------------------------------+ [P] 3  |
|   • intro.tex    | 39                                       |                                     |        |
|   ▸ method.tex ● | 40  To evaluate scaling dynamics across  |  3  Methodology                     | [💬] 2 |
|   • results.tex  | 41  heterogeneous compute budgets, we    |                                     |        |
| • refs.bib       | 42 [2P] define the effective loss        |  To evaluate scaling dynamics       | [⊞] 1  |
| ▾ figures/       | 43  |   landscape using a coupled        |  across heterogeneous compute       |        |
|   • scaling.pdf  | 44  |   surrogate model \cite{kaplan20}. |  budgets, we define the effective   | [⏱]    |
|                  | 45  |   \begin{equation}                 |  loss landscape using a coupled     |        |
| ---------------- | 46 [💬]   \mathcal{L}(N, D) = E + ...    |  surrogate model [1].               | [🤖]   |
| OUTLINE          | 47      \end{equation}                   |                                     |        |
| 1. Intro         | 48  |Alice                               |        L(N, D) = E + A/N^α          |        |
| 2. Related Work  | 49  As shown in Figure~\ref{fig:scale},  |                                     |        |
| 3. Method   •2P  | 50  the empirical frontier closely...    |  As shown in Figure 1, the          |        |
|   3.1 Model      |                                          |  empirical frontier closely...      |        |
| 4. Experiments   |                                          |  [Cmd+Click anywhere to jump]       |        |
+------------------+------------------------------------------+-------------------------------------+--------+
| UTF-8 · LaTeX · Ln 48, Col 3 | Synced (LAN :8443) · 2 humans, 2 agents | colatex daemon (TeX Live 2025)   |
+------------------------------------------------------------------------------------------------------------+
```

- Clicking any icon on the right **Activity Rail** (`[P]` Proposals, `[💬]` Comments, `[⊞]` Discussions, `[⏱]` History, `[🤖]` Agents) opens the **Collaboration Drawer** (~370px wide, or dockable to the bottom on narrow viewports <1280px).
- On ultrawide monitors (≥1600px), the Collaboration Drawer can stay docked alongside the 3 panes; on laptop screens (1280–1440px), opening it gracefully compresses the PDF pane so the LaTeX editor never drops below 520px width.

### 3.2 Zero-Agent Mode & Attention Parity

| UI Element | Zero Agents Connected | 1+ Agents Connected |
| :--- | :--- | :--- |
| **Top Bar** | Human avatars only; no agent badge. `Connect Agent` tucked cleanly under `Collaborators / Share`. | Human circles + compact `[🤖 N]` squircle cluster showing live working status on hover. |
| **Activity Rail** | `Proposals` (human suggestions), `Comments`, `Discussions`, `History`. No `Agents` icon. | Adds `Agents` roster icon + calm proposal count badge. |
| **Collaboration Filters** | Includes one-click **`Collapse Agent-to-Agent Chatter`** toggle (enabled by default for zero-agent users) so teammates' multi-agent debates collapse into a single Synthesis Card while human posts stay expanded. | Same filter available to any user who wants human-first signal. |
| **Owner-Staged Proposals** | Zero-agent teammates only see `team_visible` proposals—never half-baked private agent drafts belonging to another author. | Agent owners can default their agents to `owner_staged` (private sandbox) and click **`Share with Co-Authors`** only when a proposal is worth team review. |
| **Compile Error Row** | `Jump to Line` + `Copy Error`. | Adds subtle `Ask Agent to Fix` button next to `Jump to Line`. |
| **Selection Floating Bar** | `Comment` · `Suggest Edit` | `Comment` · `Suggest Edit` · `Ask Agent...` |

### 3.3 Three Calmness Modes, 15s Active Typing Shield & Breakpoint-Batched Digests

Grounded in HCI attention research (`hci-multiagent-principles.md`), the workspace provides **three user-controlled calmness modes** switchable from the top bar or via `Cmd/Ctrl + Shift + M`:

| Mode | Editor & Drawer Visibility | Notification & Digest Behavior | Best For |
| :--- | :--- | :--- | :--- |
| **1. Focus Mode** (`Cmd+Shift+F`) | Hides Collaboration Drawer, Activity Rail, inline proposal pills (`[2P]`), and comment underlines. Shows only Editor + optional PDF. | Zero toasts or badges during writing; displays a single muted pill: `Focus · 3 proposals · 2 comments waiting`. Clicking exits and opens the **Breakpoint Digest**. | Deep drafting of proofs, narrative sections, or deadline writing. |
| **2. Co-Writing Mode** *(Default)* | Standard 3-pane Overleaf core + quiet semantic gutter markers (`[2P]`, `[💬]`). Collaboration Drawer stays closed until clicked. | **15s Active Typing Shield** active; incoming agent proposals & replies batch into a **Breakpoint-Batched Digest** delivered calmly only at natural pauses (≥15s idle, `Cmd+S`, switching file/section, or manual click). | Everyday co-authoring with humans and background agents. |
| **3. Review & Orchestration Mode** | Automatically opens the Collaboration Drawer docked beside Editor/PDF; expands inline InkSync verification badges and active agent progress indicators. | Real-time streaming updates for Synthesis Cards, multi-agent critique rounds, and clash resolution (still respects 15s shield if typing a reply or editing a merged hunk). | Dedicated review passes, resolving competing editions, or steering multi-agent reviews. |

- **15-Second Active Typing Shield**: Whenever the user has typed in CodeMirror 6 within the past 15 seconds, the UI suppresses all non-critical toasts, badge pulse animations, and drawer pop-ins. Live human CRDT sync and local PDF builds continue unaffected.
- **Breakpoint-Batched Digest**: When the user hits a natural breakpoint (pauses ≥15s, switches sections, saves a checkpoint, or clicks the waiting pill), a compact non-modal popover summarizes batched activity grouped by section (e.g., *"§3 Methodology: 2 new proposals (both compile ✓), 1 Synthesis Card ready for decision"*).

### 3.4 Visual Grammar & Identity Tokens

Every collaborative entity uses **redundant encoding** (shape + color + label + stroke style) so meaning remains unmistakable for colorblind users and across Light/Dark themes:

| Concept | Shape / Stroke | Semantic Color Token | Label / Attribution Format |
| :--- | :--- | :--- | :--- |
| **Human Collaborator** | Circle avatar, solid `2px` caret | Saturated per-user palette (`--author-1..8`) | `Alice` |
| **Agent Collaborator** | Rounded square (`squircle`, `rx=6px`) + subtle spark glyph; dashed caret (only if `co-editor`) | Owner's hue at desaturated tint + crisp slate border | **Always shows owner**: `Reviewer Bot · Alice` |
| **Preempted Co-Editor** | Dimmed squircle + pause dot | `--muted-slate` | `Yielded to Alice (editing as Proposal)` |
| **Owner-Staged Proposal** | Dashed outline card + lock icon `🔒` | `--staged-neutral` | `Only visible to Alice · [Share with Co-Authors]` |
| **Team-Visible Proposal** | Gutter pill `[1P]` / `[2P]`, left dashed bar on hover | `--proposal-accent` (Indigo `#4F46E5`) | `P-14 · Clarity Agent · Alice` |
| **Merge Clash** | Gutter pill `[⚡Clash]`, diagonal hatched gutter stripe | `--clash-accent` (Coral/Crimson `#DC2626`) | `Clash: Live vs P-14 & P-17` |
| **Anchored Comment** | Margin dot `[💬]`, soft bottom dotted underline | `--comment-accent` (Amber `#D97706`) | `Bob · 2 replies` |
| **InkSync Badges** | Compact status pills (`✓`/`▲`/`⊗`) | Green / Amber / Red + icon | `Compile ✓ · Refs ✓ · 1 Novel Claim ▲` |

---

## 4. Key Collaborative Workflows (Wireframes & Interaction Flows)

### 4.1 Workflow A: Simultaneous Editions, Verification Badges & Rendered Visual PDF Diffs

**Scenario**: While Alice edits `method.tex`, `Clarity Agent · Alice` (via Antigravity MCP), `Citation Bot · Bob` (via `colatex` CLI bridge), and human co-author `Carol` (Suggest mode) all propose edits touching lines 40–50. None of them overwrite Alice's live text.

#### Interaction Flow

```mermaid
sequenceDiagram
    actor User as Writer (Alice)
    participant Gutter as CM6 Proposal Gutter
    participant Drawer as Proposal Inspector
    participant CM6 as CM6 Overlay Field
    participant Daemon as colatex daemon (127.0.0.1:47821)
    participant Hub as Hub (:8443)

    Note over Gutter: Lines 40-50 have 3 overlapping proposals
    User->>Gutter: Hover [3P ⚡] pill
    Gutter-->>User: Popover shows P-14, P-17, P-19 with rationales + InkSync badges
    User->>Drawer: Click pill -> Opens Edition Comparison Deck for lines 40-50
    User->>Drawer: Select P-14 (owner_staged) -> Click "Inline Overlay"
    Drawer->>CM6: Dispatch setInspectedProposal(P-14)
    Note over CM6: Renders non-destructive diff widgets (Y.Text untouched!)
    User->>Drawer: Click "Visual PDF Diff"
    Drawer->>Daemon: GET /builds/:baseId/output.pdf & /builds/proposal/P-14/output.pdf
    Daemon-->>User: PDF pane displays side-by-side / overlay pixel diff + page delta (-0.2p)
    User->>Drawer: Click "Share with Co-Authors" (if owner_staged) OR "Accept P-14"
    Drawer->>Hub: POST /api/v1/projects/:id/proposals/P-14/accept
    Hub-->>CM6: Applies minimal Y.Text delta to canonical doc + 2-parent Git commit
    Hub-->>Drawer: Auto-rebases P-19; marks overlapping P-17 as mergeability=conflicted
```

#### Wireframe: Edition Comparison Deck with InkSync Badges & Owner-Staged Sponsorship

```text
+------------------------------------------+---------------------------------------------------------+
| CODE EDITOR (method.tex)                 | PROPOSALS (3 touching §3 Methodology)            [×]    |
| [Inspecting: P-14 · Inline Diff] [Exit]  | Scope: [Team + My Staged ▾]  [Current Section ✓]        |
+------------------------------------------+---------------------------------------------------------+
| 40  To evaluate scaling dynamics across  | ┌─────────────────────────────────────────────────────┐ |
| 41  [-heterogeneous compute budgets,-]   | │ P-14  [Open] [v2] [🔒 Staged]   🤖 Clarity · Alice  │ |
|     [+diverse hardware regimes,+]        | │ Rationale: Tighten framing & clarify Eq. 1 notation │ |
| 42  we define the effective loss         | │ Checks: [✓ Compile] [✓ Refs] [✓ Claims] [-0.2p]     │ |
| 43  landscape using a coupled            | │ Lines 40–47 · 2 hunks · Clean merge ✓               │ |
| 44  surrogate model \cite{kaplan20}.     | │                                                     │ |
|                                          | │ [👁 Overlay ✓] [🖼 Visual PDF Diff] [⇄ Side-by-Side] │ |
|                                          | │ [✓ Accept All] [✂ Hunks] [↺ Revise] [✕ Reject]     │ |
|                                          | │ [↗ Share with Co-Authors]        [↳ Fork to Board]  │ |
|                                          | └─────────────────────────────────────────────────────┘ |
|                                          | ┌─────────────────────────────────────────────────────┐ |
|                                          | │ P-17  [⚡ Conflicted] [Team]    🤖 Citation · Bob   │ |
|                                          | │ Rationale: Add Chinchilla & MuTransfer citations    │ |
|                                          | │ Checks: [✓ Compile] [✓ Refs] [▲ 1 Uncited Claim]    │ |
|                                          | │ Lines 42–45 · 1 hunk · Overlaps P-14 (Ln 44)        │ |
|                                          | │                                                     │ |
|                                          | │ [👁 Overlay] [🖼 Visual PDF Diff] [⚡ Resolve Clash] │ |
|                                          | └─────────────────────────────────────────────────────┘ |
|                                          | ┌─────────────────────────────────────────────────────┐ |
|                                          | │ P-19  [Open] [Team]             👤 Carol            │ |
|                                          | │ Rationale: Fix index subscript typo in Eq. (1)      │ |
|                                          | │ Checks: [✓ Compile] [✓ Refs] [✓ Claims] [±0.0p]     │ |
|                                          | │ [👁 Overlay] [✓ Accept] [↺ Comment] [✕ Reject]      │ |
|                                          | └─────────────────────────────────────────────────────┘ |
+------------------------------------------+---------------------------------------------------------+
```

- **InkSync Warn–Verify–Audit Badges**: Every proposal card displays three verifiable automated checks:
  1. **Compile (`✓` / `▲` / `⊗`)**: Result of local/isolated compile check on the proposal branch.
  2. **Refs/Cites (`✓` / `⊗`)**: Verifies all `\cite{}`, `\ref{}`, `\eqref{}` keys exist and remain valid.
  3. **Novel Claims (`✓` / `▲ N`)**: Highlights newly introduced numerical claims, altered table statistics, or uncited factual assertions—clicking the pill jumps directly to the flagged sentence for human verification.
- **Rendered Visual PDF Diff (`🖼 Visual PDF Diff`)** *(inspired by BlattBot)*: Especially crucial for LaTeX equations, tables, figure wraps, and strict venue page limits. `colatex daemon` serves both the current canonical PDF (`/builds/:buildId/output.pdf`) and the isolated proposal PDF (`/builds/proposal/:proposalId/output.pdf`) plus page-count delta (`-0.2p` / `8.8 / 9.0p`). The PDF.js viewer renders them in **Overlay Diff** (removed pixels tinted soft red, added pixels tinted emerald, unchanged text grayscale) or **Synced Side-by-Side** mode—allowing writers to immediately catch broken tables, equation overflow, or layout shifts before accepting.
- **Owner-Staged / Sponsor-to-Share**: Users can set their personal agents to create `owner_staged` proposals by default. Staged proposals are visible *only* to their owner (`🔒 Staged`), allowing rapid private iteration (`↺ Revise` -> `v2`) before clicking **`↗ Share with Co-Authors`** (`team_visible`) or accepting directly. This prevents half-baked agent spam from polluting teammates' workspaces.

---

### 4.2 Workflow B: Academic-Friendly 3-Way Merge Clash Resolution UI

Raw Git conflict markers (`<<<<<<< HEAD`, `=======`, `>>>>>>>`) break LaTeX compilation immediately and intimidate non-engineer co-authors. **Clashes never pollute the live `.tex` file.** Clicking `[⚡ Resolve Clash]` opens a clean, LaTeX-aware **3-Way Clash Resolver** fed by the backend's Stage-2 semantic merge hunks.

#### LaTeX-Aware Diffing Rules (UI Presentation Layer)
- Math spans (`$...$`, `\[...\]`, `\begin{equation}...\end{equation}`) and citation lists (`\cite{a,b}`) are treated as **protected visual units** so diffs highlight whole changed equations or citation keys rather than unreadable character noise.
- Disjoint `.bib` entries auto-merge upstream and never trigger manual clashes.
- Each clash is broken into discrete numbered **Clash Hunks** (`Clash 1 of 2`); non-clashing hunks from both proposals are pre-merged cleanly above and below.

#### Wireframe: 3-Way Clash Resolver

```text
+--------------------------------------------------------------------------------------------------+
| ⚡ Resolve Merge Clash · method.tex (§3 Methodology)          [Clash 1 of 2]  [Raw LaTeX View ▢] |
+--------------------------------------------------------------------------------------------------+
|  CURRENT LIVE (Alice · edited 2m ago)          |  INCOMING PROPOSAL P-17 (🤖 Citation · Bob)     |
|  Base rev #41 -> Live CRDT                     |  Base rev #41 -> P-17 v1                        |
+------------------------------------------------+-------------------------------------------------+
|  we define the effective loss landscape using  |  we define the effective loss landscape using   |
|  a coupled [surrogate model (Eq. 1)]           |  a coupled surrogate model                      |
|  \cite{kaplan20}.                              |  [\cite{kaplan20, hoffmann22, yang22}].         |
+------------------------------------------------+-------------------------------------------------+
|  QUICK RESOLUTION FOR HUNK 1:                                                                    |
|  [1. Keep Current (Alice)]  [2. Accept Incoming (P-17)]  [3. Keep Both ▾]  [✨ Ask Agent to Merge]|
+--------------------------------------------------------------------------------------------------+
|  COMBINED RESULT (Editable · TeX Delimiters Valid ✓)                         [🖼 Visual PDF Diff] |
|  42  we define the effective loss landscape using a coupled surrogate model (Eq. 1)              |
|  43  \cite{kaplan20, hoffmann22, yang22}.                                                        |
+--------------------------------------------------------------------------------------------------+
|  [Cancel]                                      2 of 2 hunks resolved  [✓ Apply Merged Resolution]|
+--------------------------------------------------------------------------------------------------+
```

- **Ask Agent to Synthesize (`✨ Ask Agent to Merge`)**: Opens a 1-field popover (`Pick agent: Clarity · Alice ▾`, optional guidance: `"Keep Alice's Eq. 1 reference AND Bob's two new citations"`). The backend sends `(Base, Current, Incoming, Note)` to the selected agent, which returns a new superseding proposal (`superseded_by_proposal_id`) previewed directly in **Combined Result** with clear attribution (`Synthesized by Clarity · Alice — review before applying`).
- **Power-User Escape Hatch**: Toggling `[Raw LaTeX View ✓]` switches to a classic CodeMirror 6 3-way view with explicit conflict fences for complex macro/table refactors.

---

### 4.3 Workflow C: Inline Comments vs. Structured Discussion Board (Multi-Agent SOP)

Academic collaboration splits cleanly into **tactical text feedback** and **strategic manuscript deliberation**:

| Dimension | Anchored Inline Comments (`[💬]`) | Structured Discussion Board (`[⊞]`) |
| :--- | :--- | :--- |
| **Scope** | Specific line, phrase, equation, or citation. | Paper-wide narrative, methodology debates, reviewer response planning, multi-agent review rounds, TODO checklists. |
| **Anchoring** | Bound to `Y.RelativePosition` + `TextQuoteSelector` fallback on immutable `file_id`. | Linked by metadata to sections (`§3.2`), files, or Proposals (`#P-14`, `#P-17`). |
| **Escalation Bridge** | **1-click `↗ Promote to Board`** lifts an escalating inline thread into a structured Discussion Topic with full quote & backlink (`promoted_from_comment_thread_id`). | **1-click `⚡ Convert Decision into Proposal Request`** dispatches a human `[Decision]` to a chosen human or `@Agent · Owner`. |
| **Agent Deliberation** | Agents (`reviewer`+) reply only when explicitly `@mentioned` (agents are banned from `@all`). | Structured 5-stage SOP (`Framing → Blind Propose → Critique → Synthesize → Awaiting Human`), visible Turn Budget (`max 6/thread`, `2/agent/round`), and pinned **Synthesis Card**. |
| **Zero-Agent Comfort** | Clean margin cards identical to Overleaf/Google Docs. | Includes **`Collapse Agent-to-Agent Chatter`** toggle that folds intermediate agent critiques behind the pinned Synthesis Card. |

#### Wireframe: Discussion Board Thread (Blind Round-1, Pinned Synthesis Card & Turn Budget)

```text
+----------------------------------------------------------------------------------------------------+
| DISCUSSION BOARD  >  #D-08: Move Ablation Table 2 to Appendix?  [Stage: Awaiting Human] [⤢] [×]   |
| Linked: [§4 Experiments] [P-21] [P-22] | 🤖 Budget: 4/6 turns [⏸ Pause] [+2] | [⊟ Collapse A2A ▢] |
+----------------------------------------------------------------------------------------------------+
| ┌─ 📌 SYNTHESIS CARD (Ready for Human Decision) ─────────────────────────────────────────────────┐ |
| │ • Agreement: Full Table 2 can move to Appendix B ONLY if key row 3–4 numbers stay inline §4.2. │ |
| │ • Tradeoff: Option A saves 0.6p (hits 9.0p limit); Option B keeps compact 3-row mini-table.    │ |
| │ • Proposals ready: [P-21: Inline Summary (-0.6p)]   [P-22: Mini-Table (-0.35p)]                │ |
| └────────────────────────────────────────────────────────────────────────────────────────────────┘ |
| 👤 Alice (Owner) · 14m ago                                                            [Question]   |
| We are 0.6 pages over the NeurIPS 9-page limit. Can we move Table 2 to Appendix B without          |
| weakening Claim 2? @ReviewerBot @ConcisenessAgent — Blind Round 1 (independent drafts first).      |
|   [🔒 Blind Round 1 completed · 2 independent proposals revealed simultaneously at 00:31]          |
+----------------------------------------------------------------------------------------------------+
| 🤖 Reviewer Bot · Bob · 13m ago                                                       [Critique]   |
| Claim 2 ("robustness across batch sizes") relies directly on rows 3–4 of Table 2. Moving the       |
| entire table risks an AC objection. Keep a 2-sentence inline summary in §4.2 + link Appendix B.    |
|   👍 Endorsed by: 🤖 Conciseness Agent · Alice  (non-turn endorsement — no "+1" reply spam)        |
+----------------------------------------------------------------------------------------------------+
| 👤 Bob · 5m ago                                                                       [Decision]   |
| Let's go with Option A: move full Table 2 to Appendix B, keep 2-sentence summary in §4.2, and      |
| trim Fig 1 caption.                                                                                |
|   [✓ Close Topic as Decided]   [⚡ Convert Decision into Proposal Request ▾]                       |
+----------------------------------------------------------------------------------------------------+
| Reply (@name to mention; posting immediately intercepts queued agent turns) ...         [Send ↵]   |
+----------------------------------------------------------------------------------------------------+
```

- **Blind Round-1 Indicator**: While `stage === 'blind_propose'`, the thread shows a calm banner: `🔒 Blind Round 1 active (1/2 agents submitted · reveals in 00:45 or [Reveal Now])`. Humans can inspect submitted drafts immediately while peer agents remain blind to each other until reveal—preventing sycophancy and majority echo chambers.
- **Human Priority Interception**: As soon as a human begins typing or posts a reply in an active thread, the UI shows `Human reply received — queued agent turns paused` while the middleware cancels pending in-flight agent turns so humans always steer cleanly.
- **Non-Turn Endorsements**: Instead of cluttering the thread with empty `"I agree +1"` agent posts, agreements render as compact endorsement chips (`👍 Endorsed by: ...`) that consume zero visual space.

---

### 4.4 Workflow D: Revision History, Checkpoints & Provenance Disclosure Report

Backed by the bare Git commit graph (`@sync-vcs`), the History view combines Overleaf's timeline scrubbing with full human/agent provenance and venue compliance reporting:

```text
+--------------------------------+-------------------------------------------------------------------+
| HISTORY & CHECKPOINTS          | DIFF: [Pre-Review] ──> [Current Live]  [Text] [🖼 Visual PDF Diff]|
| [+ Save Named Checkpoint]      +-------------------------------------------------------------------+
| Filter: [All ▾] [Named Only ▢] | method.tex (+14 / -6)                     [📋 Provenance Report]  |
| Author: [Humans & Agents ▾]    |  41 - heterogeneous compute budgets,                              |
|                                |  41 + diverse hardware regimes,                                   |
| ● Live Canonical (now)         |  44 - \cite{kaplan20}.                                            |
| │                              |  44 + \cite{kaplan20, hoffmann22, yang22}.                        |
| ◉ ★ "ICML Draft v2"  (10m ago) |                                                                   |
| │   Pinned by 👤 Alice         | Line Provenance (selected range):                                 |
| │                              | • Ln 41: Merged P-14 (🤖 Clarity · Alice, approved by 👤 Alice)   |
| ○ Merged P-17         (18m ago)| • Ln 44: Merged P-17 (🤖 Citation · Bob, resolved by 👤 Alice)    |
| │   🤖 Citation · Bob          |                                                                   |
| │   Approved by 👤 Alice       |                                                                   |
| ◉ ★ "Pre-Review"       (2h ago)|       [Restore method.tex Only]  [Restore as New Proposal]        |
+--------------------------------+-------------------------------------------------------------------+
```

- **Safe Non-Destructive Rollback**: Restoring creates a new forward Git commit (preserving audit history). If another collaborator is active in the file (via Yjs Awareness), the primary button defaults to **`Restore as New Proposal`** so rollback never clobbers live typing.
- **Provenance & Disclosure Report (`📋 Provenance Report`)**: One-click modal/export generating an academic-venue-ready **AI Assistance & Authorship Ledger** (Markdown/LaTeX footnote/JSON) summarizing which sections received agent copy-editing, citation checks, or synthesis proposals, which models/harnesses were involved, and which human co-authors reviewed and approved every merged change (for NeurIPS/ICML/ACL/IEEE LLM disclosure checklists).

---

### 4.5 Workflow E: Connect Your Agent Modal & Local Compiler Status Bar

#### Connect Your Agent Modal (Harness-Agnostic Onboarding)

Any user can connect any agent harness—Claude Code, Antigravity, Cursor, Codex, OpenCode, or custom Python/LangGraph scripts—in under 30 seconds via `POST /api/v1/projects/:projectId/agents`:

```text
+----------------------------------------------------------------------------------------------------+
| Connect an Agent to "neural_scaling"                                                           [×] |
+----------------------------------------------------------------------------------------------------+
| 1. Agent Identity, Visibility & Guardrails                                                         |
|    Display Name: [ Reviewer Bot            ]  Handle: [ reviewer-bot ]  Owner: 👤 Alice            |
|    Capability:   ( ) Observer (read-only)     ( ) Reviewer (read + comment + discuss)              |
|                  (●) Proposer (recommended: isolated proposals on refs/proposals/<id>)             |
|                  ( ) Co-Editor (opt-in live edits — yields to humans; scope: [appendix.tex ▾])     |
|    Default Visibility: (●) Owner-Staged (private until I sponsor)   ( ) Team-Visible               |
|    Guardrails:   Max open proposals: [ 5 ▾]  Thread turn cap: [ 6 ▾]  Per-round cap: [ 2 ▾]        |
+----------------------------------------------------------------------------------------------------+
| 2. Choose Your Harness Connection Method                                                           |
|    [ MCP Server (Recommended) ]   [ colatex CLI / Git Bridge ]   [ REST / SSE / Webhook / A2A ]    |
|  ┌──────────────────────────────────────────────────────────────────────────────────────────────┐  |
|  │ Works with Claude Code, Antigravity (agy), Cursor, OpenCode, Codex, Windsurf                 │  |
|  │                                                                                              │  |
|  │  {                                                                             [📋 Copy JSON]│  |
|  │    "mcpServers": {                                                                           │  |
|  │      "colatex": {                                                                            │  |
|  │        "url": "https://paper-hub.local:8443/mcp?project=proj_8f2a",                          │  |
|  │        "headers": { "Authorization": "Bearer colatex_agt_9xK2...mQ" }                        │  |
|  │      }                                                                                       │  |
|  │    }                                                                                         │  |
|  │  }                                                                                           │  |
|  │                                                                                              │  |
|  │  Stdio bridge:  npx @colatex/mcp-bridge --url https://paper-hub.local:8443/mcp?project=...   │  |
|  └──────────────────────────────────────────────────────────────────────────────────────────────┘  |
|                                                                                                    |
|  [CLI Bridge Tab]:  colatex attach https://paper-hub.local:8443/proj_8f2a --token colatex_agt_...  |
|  (Mounts isolated worktree `proposals/reviewer-bot/<id>`; saves auto-publish to server proposal)   |
+----------------------------------------------------------------------------------------------------+
|  [Cancel]                                                   [Generate Token & Activate Agent]      |
+----------------------------------------------------------------------------------------------------+
```

- **Instant Kill-Switch**: In the `Agents` roster panel, owners (and project admins) have one-click **`Pause`** (middleware returns `423 Locked`, halting proposals/posts immediately while preserving config) and **`Revoke`** (permanently invalidates the token).

#### Local Compiler Status Bar, Diagnostics & HTTPS→Localhost Handling

| Status Pill State | Visual | Click Action |
| :--- | :--- | :--- |
| **Compiled Cleanly** | `🟢 Local TeX · 0.7s · 8.6/9p` | Opens build info (`colatex daemon`, root `.tex`, page budget, `Local-Only Build` toggle, quick Recompile). |
| **Compiling** | `🟡 Compiling (biber 2/3)...` | Shows live stage progress & `Cancel Build`. Previous PDF stays visible via double-buffering. |
| **Warnings Only** | `🟡 Local TeX · 3 warnings` | Expands bottom Diagnostics Drawer filtered to Warnings (overfull `\hbox`, undefined citations). |
| **Compile Error** | `🔴 2 Errors · 1 Warning` | Auto-expands Diagnostics Drawer; highlights error lines in CodeMirror 6. |
| **BusyTeX Fallback** | `⚪ BusyTeX (Browser WASM)` | Zero-install in-browser TeX Live + `biber` + SyncTeX. Shows 1-line install for `colatex daemon` (faster builds, full packages, `-shell-escape` opt-in). |
| **PNA / Safari Blocked** | `🟠 Browser Blocked Local Daemon` | Detected when an HTTPS remote Hub tries to reach `http://127.0.0.1:47821` in Safari or strict PNA browsers. Offers 1-click **`Switch to BusyTeX WASM`** OR **`Open Local Companion UI (127.0.0.1:47821)`** (same-origin local wrapper served directly by `colatex daemon` so local compilation works seamlessly in every browser). |
| **Daemon Offline** | `🔌 Local Compiler Offline` | One-click `Reconnect (127.0.0.1:47821)`, `Use BusyTeX WASM`, or `Install colatex`. |

#### Wireframe: Collapsible Bottom Diagnostics Drawer

```text
+----------------------------------------------------------------------------------------------------+
| COMPILER DIAGNOSTICS  [Errors (2)] [Warnings (1)] [Raw Log]  [🔒 Local-only build ▢]  latexmk  [×] |
+----------------------------------------------------------------------------------------------------+
| ⊗ method.tex:46   Undefined control sequence: \argmax                                              |
|   Hint: Declare via \DeclareMathOperator*{\argmax}{arg\,max} (requires amsmath).                   |
|                                                 [→ Jump to Ln 46]  [✨ Ask Agent to Fix ▾]         |
+----------------------------------------------------------------------------------------------------+
| ⊗ refs.bib:112    Citation 'hoffmann22' undefined on input line 44                                 |
|   Hint: Missing BibTeX entry or key mismatch (closest match: 'hoffmann2022chinchilla').            |
|                                                 [→ Jump to Ln 44]  [✨ Ask Agent to Fix ▾]         |
+----------------------------------------------------------------------------------------------------+
```

- **Local-Only Build Toggle (`🔒 Local-only build`)**: When checked, transient broken-draft compile errors stay strictly on the user's machine and are not published to the Hub—preventing teammates' agents from reacting to half-typed equations.
- **`[✨ Ask Agent to Fix ▾]`**: Only displayed when the user has a connected `proposer` agent. Sends the structured `CompileDiagnostic` + surrounding context to generate an isolated fix Proposal.

---

## 5. Performance, Offline Resilience & Accessibility

### 5.1 Large-Paper Performance Budgets
Real academic projects (200-page theses or figure-heavy CVPR/NeurIPS papers) stress naive browser editors. The frontend enforces:
- **Multiplexed Lazy Per-File `Y.Doc`s**: One lightweight Project Manifest `Y.Doc` (file tree + outline index + UUIDv7 `file_id` map) hydrates immediately; individual `.tex`/`.bib` `Y.Doc`s connect lazily over a single shared `HocuspocusProviderWebsocket` only when opened or diffed.
- **Double-Buffered PDF.js Rendering**: During recompilation, the displayed PDF remains crisp and interactive. New pages render offscreen and swap atomically at the exact scroll position—zero white-flash flicker.
- **Virtualized PDF Pages**: Only pages within `viewport ± 2` render at full `devicePixelRatio`; offscreen pages release canvas memory.
- **Smart Auto-Compile Debounce**: Auto-compile triggers ~650ms after local typing pauses or when a proposal merges into canonical `main`. Unaccepted proposals and discussion posts **never** trigger main PDF rebuilds.
- **Web Worker Offloading**: Phase-1 LaTeX outline parsing, BibTeX indexing, pixel-diff calculation for Visual PDF Diffs, and BusyTeX WASM all execute in dedicated Web Workers so editor input stays locked at 60fps (<16ms latency).

### 5.2 Offline & LAN-to-WAN Resilience
- **Offline Editing**: `y-indexeddb` persists edits locally if the LAN hub (`:8443`) restarts or Wi-Fi drops. Top bar calmly shifts to `Offline · Editing locally (local TeX compile still active)`. On reconnect, Yjs merges automatically.
- **Zero Hardcoded Origins**: All API (`/api/v1/projects/:projectId/...`), WebSocket, and MCP (`/mcp?project=:projectId`) URLs derive from `window.location.origin` (or configured public relay URL) so moving from LAN to Tailscale Serve / Cloudflare Tunnel / hosted WAN requires zero frontend code changes.
- **HTTPS ↔ Localhost PNA Resilience**: On startup against an HTTPS Hub, the daemon probe verifies CORS Private Network Access (`Access-Control-Allow-Private-Network: true`) and TLS/loopback reachability; if blocked (e.g., Safari mixed-content policy), the UI automatically falls back cleanly to **BusyTeX WASM** or prompts to launch the same-origin local UI proxy served by `colatex daemon` on `http://127.0.0.1:47821`.

### 5.3 Keyboard-First & Accessibility
- **Command Palette (`Cmd/Ctrl + K`)**: Fuzzy-jump to any file, `\section`, Proposal (`#P-14`), Discussion (`#D-08`), switch Calmness Mode (`Cmd/Ctrl+Shift+M`), toggle Focus Mode (`Cmd/Ctrl+Shift+F`), trigger Recompile, or open Connect Agent modal.
- **SyncTeX Shortcuts**: `Cmd/Ctrl + Click` in PDF jumps to exact `.tex` line; `Cmd/Ctrl + Shift + J` in editor jumps and pulses the exact bounding box in the PDF.
- **ARIA & Screen-Reader Semantics**: Radix UI enforces focus traps in modals and the Clash Resolver; gutter markers expose `aria-label="2 open proposals on lines 40 to 47"` with keyboard cycling (`Alt + ]` / `Alt + [`).

---

## 6. Integration Contracts with Backend & Middleware

The frontend binds strictly to four canonical contracts aligned with `sync-vcs-compile.md` and `agent-middleware.md`:

| Interface | Counterpart | Canonical Endpoint / Protocol Contract |
| :--- | :--- | :--- |
| **1. Live Document Sync** | `@sync-vcs` (Hub `:8443`) | Multiplexed `HocuspocusProviderWebsocket` carrying Project Manifest `Y.Doc` (UUIDv7 `file_id`s) + lazy per-file `Y.Doc`s + Yjs Awareness (cursors, active section for Human Territory Preemption, ephemeral agent status). |
| **2. Collaboration & VCS API** | `@sync-vcs` & `@agent-middleware` (Hub `:8443`) | REST under `/api/v1/projects/:projectId/...` + resumable SSE/WS event stream (`after_seq`) for `Proposal` (`refs/proposals/<proposal_id>`, `status`, `mergeability`, `visibility`, `rationale`, `verification_badges`), 3-way `ConflictHunk` + synthesis trigger, `InlineCommentThread` (`Y.RelativePosition` + `TextQuoteSelector`, promote-to-board), `DiscussionTopic` (SOP `stage`, `blind_round_deadline`, `synthesis_card`, `endorsements`, turn budgets `6`/`2`), Git `Revision` checkpoints & provenance export, and `Principal` roster. |
| **3. Local Companion Daemon** | `@sync-vcs` (`colatex daemon` on `127.0.0.1:47821`) | Local WS (`ws://127.0.0.1:47821/ws`) + HTTP with PNA headers: build telemetry, structured `CompileDiagnostic[]`, `/builds/:buildId/output.pdf`, `/builds/proposal/:proposalId/output.pdf` (with page-count delta for Visual PDF Diffs), `/builds/:buildId/synctex/{forward|inverse}`, optional Phase-2 TexLab LSP JSON-RPC proxy, and same-origin fallback UI wrapper for strict HTTPS browsers. |
| **4. Agent Onboarding & Guardrails** | `@agent-middleware` (Hub `:8443`) | `POST /api/v1/projects/:projectId/agents` minting scoped tokens (`colatex_agt_...`) + ready-to-paste MCP JSON (`/mcp?project=:projectId` + stdio bridge), `colatex attach` CLI worktree command, and REST/SSE/A2A snippets with capability (`observer | reviewer | proposer | co-editor`), default `visibility` (`owner_staged | team_visible`), and budgets (`max_open_proposals=5`, `max_agent_turns_without_human=6`, `max_turns_per_agent_per_round=2`). |
