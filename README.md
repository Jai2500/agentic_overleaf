# CoLaTeX

**Real-time collaborative, locally compiled, harness-agnostic agentic LaTeX writing environment.**

CoLaTeX combines Overleaf-class multi-human co-editing (Yjs CRDT + CodeMirror 6 + double-buffered PDF.js + SyncTeX) with safe, structured multi-agent collaboration—running locally on your LAN with zero server-side TeX execution and zero lock-in to any single AI harness or LLM provider.

## Core Design Principles

- **Non-destructive isolation by default:** Agents never overwrite live prose. Every agent edit lands as an isolated Git-backed **Proposal** (`refs/proposals/<id>`) with a mandatory `rationale`, InkSync verification badges (compile + `\ref`/`\cite` integrity), and minimal-delta `Git → CRDT` merge injection that preserves human cursors and anchored inline comments.
- **Two-stage LaTeX & BibTeX merge engine:** Stage-1 zero-checkout bare `git merge-tree` paired with Stage-2 sentence/math/citation-aware 3-way merge and `.bib` entry-key merging eliminates false-positive paragraph conflicts and surfaces true overlaps cleanly in a 3-Way Clash Resolver (never writing `<<<<<<<` markers into live `.tex`).
- **Local-first compilation & Visual PDF Diffs:** Each writer compiles locally using their own native TeX Live / MiKTeX / `tectonic` toolchain via `colatex daemon` (`127.0.0.1:47821`) with `-no-shell-escape` by default, SyncTeX forward/inverse search, isolated proposal preview PDFs, and client-side **Rendered Visual PDF Diffs** (red = removed ink, green = added ink). The Hub Server executes zero TeX binaries.
- **Structured multi-agent deliberation:** Paper-level Discussion Board with Blind Round-1 peer-hiding, deterministic turn budgets (`6` without human, `2` per agent per round), agent `@all` ban, loop breakers, pinned Synthesis Cards, non-turn `+1` endorsements, and Human Priority Interception.
- **Zero-Agent first-class parity:** Collaborators who bring zero agents open the project URL and get a clean, calm Overleaf-style editor with 3 Calmness Modes (*Focus*, *Co-Writing*, *Review & Orchestration*), a 15-second Active Typing Shield, and a 1-click *Collapse Agent-to-Agent Chatter* toggle.

## Architecture & Specifications

- **Master Plan & Canonical Contracts:** [`docs/MASTER_PLAN.md`](./docs/MASTER_PLAN.md)
- **Sync, VCS, Merge-Clash, Local Compile & Topology:** [`docs/architecture/sync-vcs-compile.md`](./docs/architecture/sync-vcs-compile.md)
- **Agent Middleware & Multi-Agent Protocol:** [`docs/architecture/agent-middleware.md`](./docs/architecture/agent-middleware.md)
- **Frontend Architecture & Collaborative UX:** [`docs/architecture/frontend-ux.md`](./docs/architecture/frontend-ux.md)
- **Research Grounding:** [`docs/research/prior-art.md`](./docs/research/prior-art.md), [`docs/research/hci-multiagent-principles.md`](./docs/research/hci-multiagent-principles.md)

---

## Prerequisites

- **Node.js 22 LTS** (`>=22.0.0`) and **npm** (`10+`)
- **Git** (`>=2.38`, supporting `git merge-tree --write-tree`)
- **Optional (on writer machines for native PDF compilation):** TeX Live / MiKTeX (`latexmk`, `pdflatex`/`xelatex`/`lualatex`, `biber`/`bibtex`) or `tectonic`

## Quickstart (Same Network / LAN)

### 1. Install & Build

```bash
npm install
npm run build
```

### 2. Start the Single-Process Hub Server

```bash
npm run start
```

This starts the CoLaTeX Hub Server on **`http://0.0.0.0:8443`** serving the built web editor (`apps/web/dist`), REST/SSE API (`/api/v1`), multiplexed Yjs CRDT gateway (`/ws/yjs`), and MCP Streamable HTTP endpoint (`/mcp`).

Supported server flags and environment variables:

| CLI Flag | Environment Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `--port <port>` | `COLATEX_PORT` | `8443` | HTTP/WS listening port |
| `--host <host>` | `COLATEX_HOST` | `0.0.0.0` | Bind address (`0.0.0.0` for LAN access) |
| `--data-dir <dir>` (`--data`) | `COLATEX_DATA_DIR` | `./colatex-data` | SQLite WAL DB, bare Git repos, and SHA-256 blobs |
| `--web-dir <dir>` | `COLATEX_WEB_DIR` | *(unset)* | Static directory for built SPA (`apps/web/dist`) |

Example with custom port and data directory:

```bash
node apps/server/dist/index.js --port 8443 --host 0.0.0.0 --data-dir ./colatex-data --web-dir apps/web/dist
```

For hot-reloading frontend + backend development, run in two terminals:

```bash
npm run dev:server   # Hub server on :8443
npm run dev:web      # Vite dev server proxying /api, /ws/yjs, and /mcp to 127.0.0.1:8443
```

### 3. Open in Browser & Invite Co-Authors

1. Open `http://<host-ip>:8443` (or `http://localhost:8443` locally).
2. Sign in with a display name, create a project (auto-seeds starter `main.tex` and `refs.bib`), and click **Copy Invite** to share the project invite code with co-authors on your LAN.
3. Co-authors who use **zero agents** can sign in, co-edit live, comment, and review proposals immediately—no agent setup required.

> **Sharing outside your LAN (1-line remote HTTPS):** Expose the single-process Hub cleanly with either:
> - **Cloudflare Tunnel:** `cloudflared tunnel --url http://localhost:8443`
> - **Tailscale Serve:** `tailscale serve 8443`

---

## Local Compilation Setup (Each Writer's Machine)

To compile PDFs locally with native TeX speed, SyncTeX click-to-jump, isolated proposal previews, and Visual PDF Diffs:

### 1. Check Your Local TeX Toolchain

`colatex` automatically discovers TeX Live, TinyTeX, MiKTeX, and Micromamba/Conda environments (such as `~/micromamba/envs/*/bin` or sibling envs of `condabin` on `PATH`), or you can pass `--tex-bin <dir>` / `COLATEX_TEX_BIN`:

```bash
npm run colatex -- check-env
```

### 2. Start & Stop the Local Companion Daemon

Run `colatex daemon` pointing at your Hub Server and project ID (you can also copy the ready-to-run command straight from the PDF pane in the web UI):

```bash
npm run colatex -- daemon \
  --hub http://<host-ip>:8443 \
  --project <project_id> \
  --token <your_token> \
  --no-pairing
```

Key daemon options:
- Binds strictly to loopback (`127.0.0.1:47821`, never `0.0.0.0`) with Private Network Access (PNA) CORS headers.
- `--pairing-token <tok>` (or auto-generated by default; pass `--no-pairing` for trusted single-user local dev).
- `--engine auto|latexmk|pdflatex|xelatex|lualatex|tectonic` (default: `auto`), `--tex-bin <dir>` (repeatable override for TeX binaries).
- `--auto-compile` / `--no-auto-compile`: defaults to on-save (`Ctrl+S` / `Cmd+S`); toggleable live from the PDF toolbar.
- `--shell-escape`: disabled (`-no-shell-escape`) by default; pass explicitly only for trusted projects.
- `--local-only`: suppress publishing metadata-only `CompileReport` diagnostics to the Hub Server while drafting.
- `--idle-timeout <minutes>`: optional automatic graceful shutdown after inactivity with zero connected clients.
- `--enable-terminal --terminal-cwd ./claude-work`: **strictly opt-in** (disabled by default) local POSIX PTY bridge powering the embedded `@xterm/xterm` Agent Terminal drawer in the web UI.
- Check status or stop cleanly anytime:
  ```bash
  npm run colatex -- status
  npm run colatex -- stop [--port 47821]
  ```

---

## Connecting Any External Agent Harness

Open **Connect Agent** in the project UI (or call `POST /api/v1/projects/:projectId/agents`) to mint a scoped agent principal (`colatex_agt_...`) with a chosen capability (`observer`, `reviewer`, `proposer`) and path scope.

### Adapter A — MCP (Claude Code, Antigravity, Cursor, Codex, OpenCode)

**Streamable HTTP (recommended):**

```json
{
  "mcpServers": {
    "colatex": {
      "type": "http",
      "url": "http://<host-ip>:8443/mcp?project=<project_id>",
      "headers": {
        "Authorization": "Bearer colatex_agt_..."
      }
    }
  }
}
```

**Local `stdio` Bridge (for stdio-only MCP clients):**

```json
{
  "mcpServers": {
    "colatex": {
      "command": "node",
      "args": [
        "/path/to/agentic_overleaf/apps/cli-daemon/dist/index.js",
        "mcp-stdio",
        "--hub", "http://<host-ip>:8443",
        "--project", "<project_id>"
      ],
      "env": {
        "COLATEX_AGENT_TOKEN": "colatex_agt_..."
      }
    }
  }
}
```

### Adapter B — Local Filesystem Workspace Bridge (Claude Code, Codex, OpenCode, Aider, Shell Agents)

Sync canonical files, existing binary figures, auto-generated `AGENTS.md` / `CLAUDE.md` / `.mcp.json`, and read-only `.colatex/` sidecars (`status.json`, `diagnostics.json`, `comments.json`, `discussions.md`, `proposals.json`) into an isolated local directory without ever touching `main`:

```bash
export COLATEX_AGENT_TOKEN="colatex_agt_..."

# 1. Open isolated workspace (add --watch to auto-publish on save)
npm run colatex -- workspace open \
  --hub http://<host-ip>:8443 \
  --project <project_id> \
  --dir ./claude-work

# 2. Let any CLI agent edit files or generate figures inside ./claude-work, then propose
#    (auto-uploads new/changed figures and auto-verifies compilation via the local daemon):
npm run colatex -- propose \
  --dir ./claude-work \
  --title "Tighten methodology framing" \
  --rationale "Clarifies Eq. 1 notation and aligns variable names with Section 4."

# 3. Compile-verify a proposal, upload an external plot, or refresh sidecars anytime:
npm run colatex -- check --dir ./claude-work
npm run colatex -- upload ./plot.pdf --dir ./claude-work --as figures/loss_curve.pdf
npm run colatex -- workspace sync --dir ./claude-work
```

### Adapter C — Open REST & Resumable SSE (LangGraph, AutoGen, Custom Bots)

Authenticate with `Authorization: Bearer colatex_agt_...`:
- REST API: `GET/POST /api/v1/projects/:projectId/{files,proposals,comments,discussions,diagnostics,revisions,provenance}`
- Live Event Stream: `GET /api/v1/projects/:projectId/events/sse?after_seq=0` (supports `Last-Event-ID`)

---

## Monorepo Structure

```text
packages/
  shared/           # @colatex/shared — Canonical Zod schemas, types, constants, UUIDv7 IDs
  tex-log-parser/   # @colatex/tex-log-parser — 79-col unwrap, file-stack tracker, .log/.blg diagnostics
  latex-merge/      # @colatex/latex-merge — Minimal CRDT text ops, syntax guard, ref integrity, outline, 3-way LaTeX/BibTeX merge
apps/
  server/           # @colatex/server — Fastify 5 Hub, Hocuspocus Yjs CRDT, bare Git, SQLite WAL, MCP gateway
  web/              # @colatex/web — React 19 + Vite + Tailwind v4 + CodeMirror 6 + PDF.js SPA
  cli-daemon/       # @colatex/cli-daemon — `colatex` CLI, loopback compiler daemon, SyncTeX, MCP stdio & workspace bridges
tests/
  e2e/              # Cross-app live server + CRDT + MCP + Adapter B + Companion Daemon E2E tests
```

## Verification & Testing

```bash
npm run typecheck   # Strict TypeScript checks across all 6 workspaces
npm run build       # Build shared packages, Hub Server, CLI/Daemon, and Web SPA bundle
npm test            # Run all workspace unit & integration tests (Vitest)
npm run test:e2e    # Run full cross-app E2E test suite against live Hub Server + Daemon
```

## License

Apache License 2.0 — see [`LICENSE`](./LICENSE).
