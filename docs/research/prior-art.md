# Prior Art & Ecosystem Analysis: Collaborative Agentic LaTeX Platform

This report evaluates existing tools, architectures, compilation engines, and open-source building blocks relevant to building a real-time collaborative, harness-agnostic, locally-compiled agentic LaTeX editor.

---

## Executive Summary & Core Recommendations

1. **Greenfield over Overleaf CE Fork (Strong Recommendation):** Do **not** fork `overleaf/overleaf`. Overleaf Community Edition (CE) omits the exact collaboration primitives we need (Track Changes, inline comments, Git bridge, sandboxed compiles) while forcing an Operational Transformation (`ShareJS`) + 10-microservice + Redis + MongoDB replica-set operational burden under AGPL-3.0. A greenfield **CRDT (`Yjs` or `Loro`) + Git + lightweight backend (SQLite) + local compile** stack is dramatically leaner, LAN-first, and naturally supports concurrent multi-agent proposal branches.
2. **Hybrid Local Compilation (Primary Native Daemon + Optional WASM Fallback):** Standardize on a lightweight **local companion daemon** invoking the user's native **TeX Live / MiKTeX + `latexmk -synctex=1`** for 100% parity with IEEE, ACM, NeurIPS, and arXiv (including `biber`, `-shell-escape`/`minted`, and SyncTeX). Offer **BusyTeX (`texlyre-busytex`) in a browser Web Worker** as a zero-install fallback for quick previews and non-technical reviewers. Do *not* make Tectonic the sole engine due to XeTeX/frozen-bundle incompatibilities with strict conference templates.
3. **Adopt Proven Agentic Patterns (BlattBot + Zed + Worktrees + Aldine):**
   - Steal **BlattBot's** signature UX win: **rendered visual PDF diffs** alongside text diffs for reviewing agent edits.
   - Steal **Git worktree orchestrators'** (Claude Code `--worktree`, Conductor, Vibe Kanban) isolation pattern: agents edit isolated branches/worktrees and publish reviewable proposals rather than mutating the live human canvas unguarded.
   - Follow **Aldine / Octree / Zed** by exposing both **MCP** and **Git/filesystem bridges** (plus REST/WS) so *any* agent harness plugs in with zero vendor lock-in.

---

## 1. Deep Dive: BlattBot (`LckyLke/blattbot`)

**Links:** [github.com/LckyLke/blattbot](https://github.com/LckyLke/blattbot) · [blattbot.com](https://blattbot.com) · **License:** PolyForm Noncommercial (source-available, not OSI open source).

### What It Actually Does & Tech Stack
BlattBot (created by Luke Friedrichs) is a **local-first, single-user agentic LaTeX workbench** ("Claude Code for LaTeX") that runs via `npx blattbot` on `localhost` and bridges a local AI editing loop directly to existing Overleaf projects.

- **Runtime & Storage:** Node.js local loopback server + web UI (`npx blattbot`), maintaining a **local Git mirror** of the project for the agent to edit and compile safely.
- **Overleaf Sync Without Paid Git Bridge:** Rather than relying on Overleaf's paid/Server Pro Git Bridge, BlattBot authenticates with the user's Overleaf browser session credentials, pulls projects via Overleaf's ZIP export endpoint, and pushes approved changes back **in place via Overleaf's internal WebSocket/OT protocol** (one update per changed passage). This works on free `overleaf.com` accounts and self-hosted Overleaf CE, while preserving Overleaf comment threads and history.
- **Compilation & Diff Review Loop:** The agent compiles LaTeX locally to verify its changes. Before anything is pushed to Overleaf, the human reviews **both source text diffs and rendered visual PDF diffs** highlighting exact page-level visual changes.
- **Academic Tooling & Model Support:** Includes `.bib` auditing against Crossref/OpenAlex, citation graph construction, full-text reference indexing with page labels, and claim verification against an attached code repository. Supports Claude (reusing local Claude Code credentials) and OpenAI-compatible endpoints (including local models via Ollama).

### What Works Well (Patterns Worth Adopting)
- **Visual PDF Diff + Source Diff Gate:** Reviewing LaTeX edits purely as `.tex` diffs hides layout breakage (overflowing tables, page-budget violations in NeurIPS/ACM, broken math rendering). Rendered PDF diffing is a major ergonomic breakthrough.
- **Local Compile-Before-Propose Loop:** Letting agents run the local compiler to self-heal syntax/reference errors before bothering humans dramatically reduces review noise.
- **Domain-Aware Academic Verification:** Automated Crossref/OpenAlex `.bib` auditing and code-repo fact checking address real researcher pain points beyond generic text editing.

### Where BlattBot Falls Short for Multi-Human + Multi-Agent Collaboration
| Dimension | BlattBot Limitation | What Our Platform Needs Instead |
| :--- | :--- | :--- |
| **Multi-Human Real-Time Workspace** | Loopback-only single-user proxy; relies on Overleaf as the actual multi-human editor. | Native real-time multi-human editor (CRDT) with shared awareness, comments, and discussions. |
| **Sync Fragility** | Reverse-engineered Overleaf session cookies + undocumented internal HTTP/WebSocket endpoints; brittle across upstream changes. | First-class, documented CRDT + Git + HTTP/WS/MCP sync protocol owned by the platform. |
| **Multi-Agent Coordination** | Single-author, single-agent loop. Multiple co-authors' agents cannot see each other's drafts, discuss tradeoffs, or coordinate on shared sections. | Shared Agent Middleware with unified principal identity (`Human \| Agent`), discussion board, `@mentions`, and anti-loop guardrails. |
| **Simultaneous Editions & Clash Resolution** | Fail-stop conflict handling: if a co-author edited overlapping lines on Overleaf, BlattBot refuses to push. | First-class **multi-edition proposal overlays** and a structured **3-way merge clash resolver** UI. |
| **Harness-Agnosticism** | Embeds its own LLM/agent execution loop (Claude Code / OpenAI API); external harnesses cannot easily join as first-class collaborative peers. | Multi-adapter architecture (MCP server + Git worktree CLI bridge + Open REST/WS API) supporting any harness—or zero agents. |
| **Licensing** | PolyForm Noncommercial restricts commercial/institutional adoption and derivative platforms. | Permissive open-source license (e.g., MIT / Apache-2.0) for unrestricted lab, academic, and commercial use. |

---

## 2. Deep Dive: Overleaf Community Edition (`overleaf/overleaf`)

**Links:** [github.com/overleaf/overleaf](https://github.com/overleaf/overleaf) · [Overleaf Architecture Docs](https://docs.overleaf.com) · **License:** AGPL-3.0 (CE core) + Proprietary modules (Server Pro).

### Real-Time & Compilation Architecture
Evolved from ShareLaTeX into a Node.js monorepo (`services/`), Overleaf couples Operational Transformation (OT) with a multi-service persistence and compilation pipeline:

```text
Browser (CodeMirror 6 + Socket.IO)
   │
   ▼
[real-time] ──► ShareJS / OT ──► [document-updater] ──► Redis (in-flight docs, AOF)
                                        │
                      (flush every 5 min or 100 ops / session close)
                                        ▼
                                   [docstore] ──► MongoDB (mandatory Replica Set)
                                        │
                 ┌──────────────────────┼──────────────────────┐
                 ▼                      ▼                      ▼
        [project-history]           [filestore]             [clsi]
        & [history-v1]            (images/binaries)   (server-side TeX Live)
        (chunked blobs)
```

- **Microservice Footprint (`services/`):** `web` (Express UI/auth/projects), `real-time` (WebSockets/presence), `document-updater` (OT sequencing + Redis caching + flush batching), `docstore` (MongoDB text CRUD), `filestore` (binary assets), `clsi` (Common LaTeX Service Interface), `chat`, `contacts`, `notifications`, `spelling`, `project-history`, and `history-v1`.
- **Real-Time Engine:** Uses **ShareJS (OT)** over Socket.IO with **CodeMirror 6** on the frontend (migrated from ACE/CM5). All live edits mutate in-memory Redis state first and are throttled/batched to MongoDB (which must run as a **replica set** even on single-node installs).
- **Compilation (`clsi`):** Forces a Redis-to-MongoDB flush, bundles text + `filestore` binaries, and compiles server-side via TeX Live.

### Critical Gaps in Overleaf Community Edition vs. Server Pro
Overleaf intentionally gates key collaboration, VCS, and security features in proprietary Server Pro (`quay.io/sharelatex/sharelatex-pro`):
1. **No Track Changes or Inline Comments in CE** — the core review primitives required for human + agent collaboration are absent.
2. **No Git Bridge (`git-bridge`) in CE** — no native Git clone/push/pull interface.
3. **No Sandboxed Compiles in CE** — LaTeX runs with full container privileges (access to filesystem, env vars, network); Overleaf explicitly warns CE is unsafe outside fully trusted single-user/tiny-team environments.
4. **No SSO (SAML/LDAP) or Institutional Template Management.**

### Evaluation: Fork Overleaf CE vs. Greenfield Architecture

| Criterion | Fork / Build on Overleaf CE | Greenfield (CRDT + Git + Lightweight Backend) |
| :--- | :--- | :--- |
| **Missing Core Features** | Must rebuild Track Changes, Comments, Git Bridge, Proposal Branching, and Agent Middleware from scratch inside an unfamiliar legacy codebase. | Built natively from day 1 around first-class Proposals, Anchored Comments, and Agent Principals. |
| **Sync Model Fit (OT vs. CRDT)** | **ShareJS OT** requires a centralized authoritative sequencer; notoriously painful for offline edits, concurrent agent branches, and 3-way proposal rebasing. | **CRDT (Yjs/Loro)** supports offline-resilient live co-editing, stable relative anchors for comments, and clean pairing with Git for branched multi-editions. |
| **Local Compilation Fit** | Architecture assumes server-side `clsi` + `filestore` + Redis flush; ripping out `clsi` for per-device local compilation fights the codebase. | Server stores zero TeX Live binaries; tiny local daemon syncs workspace files and compiles on each user's machine. |
| **Operational Footprint (LAN-First)** | Heavy: Docker stack with 10+ Node services, Redis (AOF), MongoDB Replica Set, multi-GB TeX Live image. | Minimal: Single binary or lightweight Node/Rust/Go server + **SQLite** + bare Git repo (LAN launch in seconds; WAN-ready via Tailscale/tunnel/relay). |
| **Upstream & Licensing Risk** | AGPL-3.0 copyleft; painful rebases against Overleaf monorepo migrations (`history-v1`, etc.). | Full ownership, clean modular boundaries, permissive OSS licensing option. |
| **Time to Overleaf-Class UX** | Immediate familiar UI chrome, *minus* review UI—coupled to legacy Express/React/Webpack plumbing. | Fast with **CodeMirror 6 + PDF.js + SyncTeX + React/Vite**; modern OSS editors (Aldine, TeXlyre, Octree) prove parity is very achievable. |

### Evidence-Based Recommendation
**Build Greenfield (CRDT + Git + Lightweight Backend + Local Compile), borrowing Overleaf's battle-tested 3-pane UX.**
Forking Overleaf CE is a false shortcut: because CE strips out Track Changes, Comments, and Git—and because our two defining differentiators (local per-device compilation + multi-agent simultaneous editions) directly contradict Overleaf's `clsi` + linear `ShareJS` OT design—we would spend more effort fighting Overleaf's 10-service architecture than building a clean, purpose-built system. Recent open-source projects like **Aldine** (Yjs + Git + SQLite + MCP) validate that this greenfield architecture is both practical and dramatically easier to operate.

---

## 3. Local LaTeX Compilation Technologies

Compiling locally on each user's device eliminates central server compute/sandboxing costs and lets researchers use their exact local TeX environment, custom `.cls` files, and offline access. Below is a comparison of the two architectural families: **Native Local Companion Daemon** vs. **Browser WASM Engines**.

### Comprehensive Comparison Matrix

| Dimension | TeX Live + `latexmk` (Native Daemon) | MiKTeX + `latexmk` (Native Daemon) | Tectonic (Native Rust Engine) | BusyTeX / `texlyre-busytex` (Browser WASM) | SwiftLaTeX (Browser WASM) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Underlying Engines** | `pdfTeX`, `XeTeX`, `LuaHBTeX` | `pdfTeX`, `XeTeX`, `LuaHBTeX` | Forked `XeTeX` only | `pdfTeX`, `XeTeX`, `LuaHBTeX` | `pdfTeX`, `XeTeX` (TeX Live **2020** freeze) |
| **Bibliography (`biblatex`/`biber`/`bibtex`)** | **Full native** (`bibtex`, `bibtex8`, `biber`) | **Full native** (`bibtex`, `biber`) | Built-in BibTeX; **`biber` fragile** (sandbox/version mismatches with `biblatex`) | **Full** (`bibtex8` + WASM-compiled `biber` via WebPerl/Emscripten) | **Broken/Missing `biber`**; requires prebuilt `.bbl` |
| **SyncTeX Support** | **Gold standard** (`-synctex=1` → `.synctex.gz` + `synctex` CLI) | **Gold standard** (`-synctex=1`) | Supported (`--synctex`), sometimes needs `--keep-intermediates` | **Supported** (generates & parses SyncTeX in browser/worker) | Weak / wrapper-dependent |
| **Package Management** | Full install (~4–6 GB) or minimal + `tlmgr` | **Auto on-the-fly** download per missing `.sty` | **Auto on-the-fly** from frozen Tectonic bundle (lags CTAN) | Prebundled `.data` (~90–400 MB offline) or ~16–32 MB core + lazy CTAN proxy cached in IndexedDB/OPFS | Lazy remote fetch (requires internet; outdated TL2020 packages) |
| **`-shell-escape` (`minted`, TikZ externalize)** | **Full support** (user opt-in) | **Full support** (user opt-in) | Unstable (`-Z shell-escape`), breaks on external Python/Pygments paths | **Impossible** (WASM sandbox cannot spawn host subprocesses) | **Impossible** |
| **Compile Speed** | Fast (`pdflatex` fastest raw; `latexmk` skips unchanged passes) | Fast (matches TeX Live) | Very fast incremental I/O; slower than `pdftex` on heavy math; slow first bundle fetch | Near-native after JIT & OPFS cache warm-up; slower cold start; Emscripten RAM ceiling on huge TikZ | Fast cold start, but slow/blocked on missing packages |
| **Real Academic Papers (IEEE, ACM, NeurIPS, arXiv)** | **100% parity** (arXiv, Overleaf, ACM all standardize on TeX Live) | **~99% parity** (rare subtle package version drift vs TL) | **Risky** (breaks `pdftex`-specific macros, recent `acmart`/NeurIPS updates, `biber` pipelines) | **High (~90–95%)** on TL2025/26, fails on `minted`/shell-escape or memory-heavy TikZ | **Low** (fails modern `acmart`/`biblatex`/TL2021+ packages) |
| **Install Friction** | Medium-High (requires local TeX Live + lightweight companion CLI) | Medium (installer + auto-packages; easiest on Windows) | Low (single Rust binary, no multi-GB install) | **Zero install** (runs inside browser Web Worker) | **Zero install** |

### Key Technical Notes for Academic Publishing Parity
- **arXiv & Conference Constraints:** arXiv runs standard TeX Live (e.g., TL 2023/2025) and **disables `-shell-escape`** (`minted` requires `finalizecache` → `frozencache` `.pyg` bundling, and `biblatex` often needs a matching `.bbl`). Because native `TeX Live + latexmk` matches arXiv and Overleaf's exact TeX Live version, researchers avoid deadline-night compilation surprises.
- **Tectonic Caveat:** Tectonic is tempting for a single-binary companion daemon, but because it is tied to XeTeX and a frozen bundle snapshot, strict venue styles (`acmart.cls`, `neurips_20xx.sty`, `IEEEtran.cls` with `pdftex` primitives, or `biblatex`+`biber`) frequently hit version mismatches. Offer Tectonic as an **optional engine driver**, never the only one.
- **WASM Progress (BusyTeX / Siglum):** Browser WASM TeX has matured massively in 2025–2026 (`TeXlyre/texlyre-busytex` ships TeX Live 2025/2026 with `pdfTeX`/`XeTeX`/`LuaHBTeX`, WASM `biber`, and SyncTeX; `@siglum/engine` optimizes ~16–32 MB lazy core loading with OPFS/IndexedDB caching). While it still cannot replace native TeX Live for `-shell-escape` or gigantic multi-hundred-page TikZ theses, it is **excellent as a zero-install fallback**.

### Compilation Architecture Recommendation
Adopt a **Two-Tier Local Compilation Pipeline**:
1. **Primary (Full Fidelity): Native Local Companion Daemon** — Syncs project files to a local workspace directory and drives the user's installed **TeX Live or MiKTeX via `latexmk -synctex=1`** (supporting `pdflatex`, `xelatex`, `lualatex`, `biber`/`bibtex`, optional `tectonic`, and opt-in `-shell-escape`). Parses `.log`/`.fls` into structured diagnostics (file, line, severity, message) pushed to both the editor UI and connected agents, and serves `.pdf` + SyncTeX coordinates to the browser over `localhost`.
2. **Fallback (Zero-Install): In-Browser BusyTeX WASM Worker** — Automatically offered when a collaborator (e.g., a PI reviewing/commenting on a tablet or laptop without TeX Live) has no local daemon running. Runs `texlyre-busytex` inside a Web Worker with IndexedDB/OPFS package caching, clearly indicating if a paper requires `-shell-escape` / native TeX Live.

---

## 4. Open-Source Collaborative & Agentic Precedents

### A. CRDT + CodeMirror 6 + LaTeX LSP Building Blocks

| Library / Tool | Core Tech | Strengths for Our Platform | Tradeoffs / Watchouts |
| :--- | :--- | :--- | :--- |
| **Yjs** ([yjs.dev](https://yjs.dev)) | JS/TS (YATA) | Most battle-tested web CRDT; mature `y-codemirror.next` bindings; `Y.RelativePosition` keeps inline comments anchored across edits; `Y.UndoManager` gives local-only collaborative undo; rich server ecosystem (Hocuspocus, `y-websocket`, `y-sweet`). | Tree structures (nested comments, file trees) must be modeled manually over `Y.Map`/`Y.Array`; orphan cleanup on deleted anchored ranges needs app logic. |
| **Loro** ([loro.dev](https://loro.dev)) | Rust + WASM (Fugue + Peritext) | Very fast & memory-efficient; native `getCursor()` sequence anchors; **native movable `getTree()`** (ideal for file trees & nested comment/discussion threads); built-in time travel & fast local `UndoManager`; has `loro-codemirror`. | Younger ecosystem than Yjs; fewer turnkey server/persistence adapters (`Hocuspocus`-equivalents). |
| **Automerge** ([automerge.org](https://automerge.org)) | Rust + WASM | Deep immutable commit/branch history model; strong local-first sync (`automerge-repo`). | Less ergonomic for pure CM6 text editing & local undo stacks than Yjs/Loro. |
| **CodeMirror 6** ([codemirror.net](https://codemirror.net)) | TypeScript | Adopted by Overleaf itself; modular extensions for gutter markers, inline proposal overlays, LaTeX syntax, and CRDT cursors; far lighter than Monaco. | Requires careful offset synchronization when bridging CRDT mutations to an LSP. |
| **TexLab LSP** ([github.com/latex-lsp/texlab](https://github.com/latex-lsp/texlab)) | Rust LSP | Industry-standard LaTeX autocomplete (`\cite`, `\ref`, environments), diagnostics, hover docs, formatting; bridges to CM6 via `codemirror-languageserver` + WebSocket JSON-RPC proxy. | Runs as a native binary (can run inside the local companion daemon or LAN server); CRDT transactions must emit debounced `didChange` without echo loops. |

*Takeaway on Yjs vs. Loro:* **Yjs** is the lowest-risk default for rapid execution thanks to `y-codemirror.next`, `Y.RelativePosition`, and battle-tested WebSocket/SQLite persistence. **Loro** is a strong runner-up if the team wants native movable file/comment trees and Rust-core performance from day 1.

### B. Collaborative LaTeX & Scientific Writing Platforms

| Project | Links | Stack / Architecture | Key Lesson for Our Design |
| :--- | :--- | :--- | :--- |
| **Aldine** | [github.com/trahloff/Aldine](https://github.com/trahloff/Aldine) · [aldine.dev](https://aldine.dev) | **Yjs + Git-native repo per project + SQLite** + Docker TeX Live + **built-in MCP server** + Zotero. | **Strongest validation** of our exact backend thesis (Yjs + Git + SQLite + MCP). Differs from us by still compiling server-side in Docker and lacking multi-agent discussion/multi-edition clash UI. |
| **TeXlyre** | [github.com/TeXlyre/texlyre](https://github.com/TeXlyre/texlyre) | **Yjs + WebRTC P2P** + **BusyTeX WASM** + SyncTeX + track changes/comments + LaTeX & Typst. | Proves fully client-side compilation + SyncTeX + Yjs works in the browser. Lacks Git-backed version control, persistent server authority, and agent middleware. |
| **ColTex** | [github.com/coltexeditor/coltex](https://github.com/coltexeditor/coltex) | Self-hosted Docker + real-time sync + track changes + `@mentions` + project chat + built-in AI agent + **Tailscale / Cloudflare Tunnel** recipes. | Great precedent for **LAN-first → WAN-ready** self-hosting UX (Tailscale/Cloudflare Tunnel) and `@mention` + chat collaboration; however, couples AI to a single built-in agent. |
| **Octree** | [github.com/octree-labs/octree](https://github.com/octree-labs/octree) | Open-source AI LaTeX editor + AI diffs + TikZ generator + **MCP server** for Cursor/Claude Code. | Validates exposing LaTeX editing & compile workflows via MCP so external coding agents can drive papers. |
| **Crixet / OpenAI Prism** | [OpenDCAI/OpenPrism](https://github.com/OpenDCAI/OpenPrism) · [assistant-ui/open-prism](https://github.com/assistant-ui/open-prism) | Crixet (browser AI LaTeX editor) acquired by OpenAI to build **Prism** (GPT-native collaborative LaTeX), later announced for wind-down, sparking OSS clones. | **Cautionary tale:** Cloud-hosted, single-vendor-AI writing tools suffer from lock-in and platform shutdown risk. Reinforces our requirement for local-first, self-hosted, harness-agnostic design. |
| **CoCalc** | [cocalc.com](https://cocalc.com) · `cocalc-docker` | Isolated Linux containers per project + custom real-time sync + **TimeTravel** keystroke history + `latexmk`/SyncTeX. | Too heavyweight (full Linux container per project) for a lean LaTeX editor, but **TimeTravel** slider UX is great inspiration for visual Revision History. |
| **Papeeria** | [papeeria.com](https://papeeria.com) | Proprietary SaaS; pioneered **bi-directional Git sync** + margin comments + server-side plots. | Demonstrated researchers love real Git repos behind web LaTeX editors, though stalled development shows proprietary SaaS fragility. |
| **Typst** | [typst.app](https://typst.app) | Modern Rust typesetting engine with sub-second incremental compilation. | Keep compilation & language plugins cleanly abstracted so Typst could be added later, but **LaTeX must remain 100% first-class** because IEEE, ACM, NeurIPS, and arXiv mandate it. |

### C. Agentic Multi-Agent Coding & Editor Precedents

1. **Zed Editor (`CRDT` + `ACP` + `MCP`)** ([zed.dev](https://zed.dev))
   - Built on a Rust CRDT multiplayer core shared by *both* humans and AI agents (enabling live "Follow Mode" to watch an agent edit).
   - Introduced **ACP (Agent Client Protocol)** alongside **MCP** so third-party harnesses (Claude Code, Codex, Gemini CLI, OpenCode) attach natively as parallel agent threads inside the editor.
   - *Takeaway:* Treat agents as first-class principals on the same collaborative substrate as humans, and standardize on open protocols (MCP + optional ACP adapter) rather than embedding a single proprietary agent.
2. **Git-Worktree Multi-Agent Orchestrators (Claude Code `--worktree`, Conductor, Vibe Kanban)**
   - Parallel agents editing a shared working directory immediately corrupt files and build artifacts.
   - **Claude Code** (`--worktree` / `isolation: worktree` with worktree locks), **Conductor** (macOS parallel agent manager with visual diff review), and **Vibe Kanban** (open-source board provisioning a worktree per task and streaming logs) all converge on the same invariant: **one isolated `git worktree`/branch per concurrent agent task, merged only after human diff review.**
   - *Takeaway:* Directly validates our **Local Workspace / Git Worktree Bridge** for file-editing agents (Claude Code, Codex, OpenCode, Cursor, custom scripts) so they can run local LaTeX builds and submit versioned **Proposals** without ever clobbering `main` or each other.

---

## 5. Concrete Takeaways for Our System Architects

- **For `@sync-vcs` (Sync, VCS, Multi-Edition & Local Compile):**
  - Pair **Yjs** (or **Loro** if native movable trees are prioritized) for live CRDT text & `RelativePosition` comment anchoring with a **bare Git repo + SQLite** backend (proven by Aldine).
  - Never let agents mutate the live CRDT document unguarded by default—isolate concurrent agent editions as **Git branches / versioned Proposals** anchored to a base commit, auto-rebasing non-overlapping hunks and surfacing structured 3-way conflict hunks when edits collide.
  - Design the **Local Companion Daemon** around native **TeX Live / MiKTeX + `latexmk -synctex=1`** (structured `.log` diagnostics + SyncTeX mapping + PDF serving), with **BusyTeX (`texlyre-busytex`) WASM** as a zero-install fallback for viewers/reviewers. Avoid making Tectonic the default engine.
  - Keep the server **single-process, LAN-first (SQLite + local filesystem)** with zero server-side TeX dependency and relative URLs so remote users can later connect via Tailscale, Cloudflare Tunnel (as in ColTex), or a hosted relay without re-architecting.
- **For `@agent-middleware` (Harness-Agnostic Agent Protocol & Coordination):**
  - Support **three complementary adapters** validated by ecosystem precedents: (1) **MCP Server** (Aldine/Octree/Zed pattern), (2) **Local Git Worktree CLI Bridge** (Claude Code/Conductor/Vibe Kanban pattern for filesystem agents), and (3) **Open REST + WebSocket/SSE API** (custom LangGraph/AutoGen/local LLM bots).
  - Model every actor with explicit provenance (`Human | Agent(owner, harness, role, capabilities)`), and enforce middleware-level turn/rate limits, loop detection, and human-approval gates so multi-agent reviews never devolve into infinite debate spam.
  - Expose **structured local LaTeX compile diagnostics** (`read_compile_diagnostics`) as a first-class tool/event so agents can self-heal build errors before submitting proposals (BlattBot's strongest workflow win).
- **For `@frontend-ux` (Editor UX & Collaborative Workflows):**
  - Build on **CodeMirror 6 + PDF.js + SyncTeX** (matching Overleaf's modern editor core without its backend baggage), optionally wired to **TexLab LSP** via the local daemon/server.
  - Adopt **BlattBot's rendered visual PDF diff** alongside side-by-side/inline LaTeX text diffs inside the Proposal Review & Merge Clash UI—academic authors judge edits by both source cleanliness and rendered page layout/page-budget impact.
  - Preserve Overleaf's calm 3-pane writing focus with **Progressive Disclosure / Focus Mode** so zero-agent users see zero agent clutter, while multi-agent teams get clear visual badges (`Agent · Owner`), simultaneous proposal overlays, anchored inline comments, and a separate structured Discussion Board.
