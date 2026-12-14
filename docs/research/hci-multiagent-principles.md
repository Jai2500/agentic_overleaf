# Human-in-the-Loop & Multi-Agent Collaborative Writing: Empirical Foundations, Design Principles, and Interaction Protocols

**Workstream:** HCI & Multi-Agent Collaboration Research (`@hci-multiagent`)  
**Target Platform:** Real-Time Collaborative Agentic LaTeX Editor (Overleaf-class multi-human + heterogeneous multi-agent writing environment)  
**Purpose:** Ground the platform's collaboration model, anti-overwrite architecture, multi-agent discussion protocol, and human-first ergonomics in peer-reviewed HCI, CSCW, and Multi-Agent Systems (MAS) literature, and translate those findings into concrete system invariants for `@sync-vcs`, `@agent-middleware`, and `@frontend-ux`.

---

## Executive Summary

Adding multiple autonomous AI agents to a real-time collaborative LaTeX workspace introduces three compounding failure modes observed across HCI, CSCW, and MAS empirical studies:

1. **Territorial Clobbering & Overwrite Chaos:** Unconstrained concurrent editing causes agents to overwrite human prose and each other ("last-writer-wins" memory wipes), violating human authors' sense of text ownership and breaking drafting flow (Larsen-Ledet & Korsgaard, 2019; Wang et al., 2017; Cemri et al., 2025).
2. **Multi-Agent Deliberation Pathologies:** Free-form multi-agent chat suffers from sycophancy, majority-convergence echo chambers, infinite maker–evaluator loops, error contagion, and 10–15× token/attention bloat (Estornell & Liu, 2024; Cemri et al., 2025; Hong et al., 2024).
3. **Cognitive Overload & Authorship Erosion:** Poorly timed proactive interruptions increase human stress and time pressure (Mark et al., 2008), while opaque AI text injection causes the *AI Ghostwriter Effect*—eroding psychological ownership and muddying academic attribution (Draxler et al., 2024).

To prevent these failure modes while delivering an Overleaf-grade writing experience that works seamlessly for **both agent-heavy teams and zero-agent human co-authors**, this document establishes **7 Empirical Design Principles** and **3 Actionable Interaction Protocols**:

- **Protocol 1 (Anti-Overwrite & Multi-Edition Workflow):** Agents *never* write directly to canonical live prose by default. All concurrent agent edits live as isolated, versioned **Proposals (Editions)** anchored to CRDT spans + base revisions, accompanied by mandatory rationales and InkSync-style verification checks, compared in an ABScribe-style variation deck, and resolved via 3-way semantic merge-clash acceptance.
- **Protocol 2 (Principled Multi-Agent & Human Discussion):** Strict separation between **Inline Text-Anchored Comments** (local/tactical) and a **Paper-Level Discussion Board** (global/strategic), governed by a Standard Operating Procedure (SOP) state machine (`Frame -> Blind Propose -> Evidence-Grounded Critique -> Synthesize -> Human Decision`) with hard turn budgets, `@mention` wakeup scoping, anti-sycophancy rules, loop breakers, and immediate human interception.
- **Protocol 3 (Human-First Ergonomics & Zero-Agent Parity):** Three user-controlled calmness modes (*Focus*, *Co-Writing*, *Orchestration*), breakpoint-batched digests instead of mid-sentence interrupts, strict `Agent · Owner` provenance with Warn–Verify–Audit compliance, and first-class parity for co-authors using zero agents.

---

## 1. Empirical Literature Synthesis

### 1.1 Human-AI Collaborative Writing, Authorship, and Agency

Empirical studies at CHI, UIST, IUI, CSCW, EMNLP, and TOCHI reveal a consistent tension: generative models accelerate drafting and revision, yet poorly designed interfaces degrade writer agency, introduce verification risk, and disrupt creative flow.

| Study / System | Venue | Core Empirical Finding | Direct Implication for Our Platform |
| :--- | :--- | :--- | :--- |
| **CoAuthor** (Lee, Liang, & Yang, 2022) | CHI 2022 | Keystroke-level analysis of thousands of GPT-3 co-writing sessions shows collaboration quality hinges on *mutuality* and *equality*—writers oscillate rapidly between drafting alone and soliciting targeted suggestions. | Editing tools must support fluid transitions between solo human drafting and selective agent collaboration without forcing a single mode. |
| **Wordcraft** (Yuan et al., 2022) | IUI 2022 | Writers value natural-language, intent-driven transformations (e.g., style/clarity rewrites, unblocking dead ends) far more than unconstrained continuation; preserving creative control is paramount. | Agents should operate on scoped, intent-tagged writing tasks (sections, paragraphs, citations) rather than unprompted whole-document rewrites. |
| **InkSync** (Laban et al., 2023/2024) | arXiv / UIST-cluster | Side-by-side chat interfaces create copy-paste friction and hide hallucinations. Inline *executable edits* paired with a 3-stage **Warn–Verify–Audit** pipeline significantly improve editing accuracy, efficiency, and user agency. | Agent edits must be executable inline proposals (not chat text to copy-paste), automatically warning on newly introduced factual/numeric claims and preserving an audit trail. |
| **ABScribe** (Reza et al., 2024) | CHI 2024 | Overwriting text or scrolling through linear chat logs causes cognitive overload during revision. Storing and comparing **multiple writing variations adjacently** within text fields cuts task workload and preserves flow. | Competing simultaneous editions from multiple agents/humans on the same paragraph must be stored non-destructively and compared side-by-side or in a stacked variation deck. |
| **Co-STORM** (Jiang et al., 2024) | EMNLP 2024 | Multi-agent "expert roundtable" + **Moderator agent** + **dynamic hierarchical mind map** helps humans uncover "unknown unknowns" without drowning in raw multi-agent transcripts; humans can observe passively or **intercept/steer** at any turn. | Paper-level discussions should use structured summaries/topic maps, an optional moderator role to counter blind spots, and instant human steering authority. |
| **The AI Ghostwriter Effect** (Draxler et al., 2024) | ACM TOCHI 2024 | Users experience a psychological disconnect: they feel low internal ownership over heavily AI-generated text yet still publicly claim sole authorship, creating ethical and attribution ambiguity. | Enforce explicit, persistent provenance (`Human` vs `Agent · Owner`) and a human-in-the-loop review/edit gate so authors retain genuine intellectual ownership and transparent AI-disclosure logs. |
| **Design Space for Intelligent Writing Assistants** (Lee, Gero, Chung et al., 2024) | CHI 2024 | Systematic taxonomy of 115 systems across 5 axes (*Task, User, Technology, Interaction, Ecosystem*); highlights that real writing spans planning, drafting, reviewing, and social coordination across an ecosystem. | The platform cannot be a single-prompt sidebar; it must span the full academic lifecycle (planning on the board, drafting in LaTeX, reviewing via comments/proposals, compiling locally). |
| **Co-Writing with AI, on Human Terms** (Reza et al., 2025) | CSCW 2025 | Review of 109 HCI papers + writer interviews across cognitive stages (*planning, translating, reviewing, monitoring*): **content-focused writers (e.g., academic researchers)** strongly guard agency during *planning and argument structuring*, while welcoming critical feedback and form-level polishing. | Keep humans as final decision-makers on thesis, structure, and claims; optimize agents for critique, verification, literature/citation checks, LaTeX formatting, and optional prose variations. |
| **Researchers' Design-in-Use with AI** (Monge Roffarello et al., 2025) | CHI 2025 | CS researchers adopt 5 distinct styles (*teaching, resisting, repurposing, orchestrating, complying*), often within the *same* co-author team. | Heterogeneous agent workflows—including total **resistance (0 agents)**—must coexist peacefully in the same project without imposing workflow friction on dissenters. |

### 1.2 Social Dynamics of Human Collaborative Writing (CSCW)

Decades of CSCW research on Google Docs, Word, and Overleaf explain why raw real-time synchronization is necessary *but insufficient*—and why introducing autonomous agents amplifies social friction if territoriality is ignored:

- **Writing Strategies & Control Modes (Posner & Baecker, 1992):** Collaborative teams naturally switch between *Single Writer*, *Separate Writers (Divide & Conquer)*, *Cooperative Revision*, and *Joint Synchronous Writing*. Academic LaTeX teams predominantly divide sections and merge asynchronously, switching to synchronous editing only near deadlines.
- **Reluctance to Co-Edit Simultaneously (Wang, Tan, & Lu, CSCW 2017):** Even when real-time co-editing exists, writers actively avoid simultaneous editing of the same paragraph due to *exposure anxiety* (rough drafts seen mid-thought), *politeness*, and *loss of control*. If human co-authors hesitate to touch a colleague's active paragraph, an AI agent modifying it live is deeply jarring.
- **Territorial Functioning (Larsen-Ledet & Korsgaard, CSCW/ECSCW 2019):** Authors carve out implicit and explicit *territories* (sections, paragraphs, arguments). Collaborative writing unfolds as *fragmented exchanges*—periods of protected solo work punctuated by structured negotiation.
- **Visibility & Social Friction of Tracked Changes (Birnholtz & Ibara, CSCW 2012):** Direct edits carry social weight; collaborators prefer commenting or suggesting over silent deletion to maintain group harmony and face-saving.
- **The Necessity of Edit Rationales ("Why 'why'?", Park & Lee, CHI 2023):** Silent, unexplained edits trigger ambiguity, interpersonal tension, and passive-aggressive rollbacks. Requiring brief **rationales** transforms edits into collaborative dialogue and significantly increases perceived competence and trust. *For AI agents, unexplained diffs are doubly harmful because humans cannot tell whether a rewrite fixes a factual error or subtly hallucinates a new claim.*

### 1.3 Multi-Agent Deliberation, Debate, and Coordination Pitfalls

Early multi-agent LLM frameworks—**CAMEL** (Li et al., NeurIPS 2023), **AutoGen** (Wu et al., COLM 2024), **ChatDev** (Qian et al., ACL 2024), and **MetaGPT** (Hong et al., ICLR 2024)—alongside **Multi-Agent Debate (MAD)** studies provide crucial lessons on what *works* and what *catastrophically fails*:

- **What Works (When Structured Properly):**
  - *Independent Generation + Iterative Critique ("Society of Minds")* (Du et al., ICML 2024): Multiple models independently generating answers before critiquing peers improves factuality and mathematical/logical reasoning.
  - *Divergent Thinking vs. Degeneration-of-Thought (DoT)* (Liang et al., EMNLP 2024): Single-agent self-reflection gets stuck defending an initial wrong draft (DoT). Structured adversarial ("tit-for-tat") multi-agent critique moderated by a judge breaks cognitive stagnation.
  - *Standard Operating Procedures (SOPs)* (Hong et al., MetaGPT, ICLR 2024): Replacing free-form chat with explicit role-scoped stages and standardized intermediate artifacts dramatically improves output quality per token and curbs conversational drift.

- **Documented Multi-Agent Failure Modes (What We Must Architect Against):**
  1. **MAST Failure Taxonomy (Cemri et al., 2025):** Across popular MAS frameworks (MetaGPT, ChatDev, AutoGen, etc.), failure rates range from **41% to 86%+**, clustering into 14 failure modes across 3 categories:
     - *System Design & Specification (~41–44%):* Ambiguous roles, ignoring constraints, redundant execution loops, premature or missing termination criteria.
     - *Inter-Agent Misalignment (~32%):* Context drift, ignoring peer messages, withholding info, cascading unverified hallucinations.
     - *Task Verification & Termination:* Sycophantic approval without grounding against real verification environments (e.g., failing to actually run a compiler or test suite).
     - *Core Lesson:* Failures are overwhelmingly **structural/orchestration bugs**, not merely weak base models.
  2. **Majority Convergence, Echo Chambers, & Sycophancy (Estornell & Liu, NeurIPS 2024):** When homogeneous RLHF-aligned LLMs debate freely, they rapidly collapse into static majority consensus. If models share pre-training misconceptions, debate *amplifies* errors by rationalizing them; confident early hallucinations trigger conformity bias in peers. **Proven interventions:** model/perspective heterogeneity, independent first-pass generation, pruning redundant agreement, and structural misconception-refutation (devil's advocate / external ground-truth verifiers).
  3. **Infinite Maker–Evaluator Loops & Token Explosion (ChatDev/AutoGen studies):** Unbounded peer-to-peer chat routinely consumes **10×–15× more tokens** than structured single-agent calls and deadlocks in circular revision ping-pong (Coder/Writer edits -> Reviewer nitpicks -> Writer degrades text -> loop).
  4. **Shared-Memory Race Conditions ("Last-Writer-Wins"):** Allowing multiple agents concurrent direct write access to shared state produces silent overwrites, duplicated work, and incoherent hybrid text.

### 1.4 Attention Management, Interruptions, and Mixed-Initiative Control

- **Principles of Mixed-Initiative Interfaces (Horvitz, CHI 1999):** Autonomous action must weigh expected utility against the cost of disruption under uncertainty—gracefully downgrading from *autonomous execution* to *non-intrusive suggestion* when confidence is below threshold or user cognitive load is high.
- **The Cost of Interrupted Work (Mark, Gudith, & Klocke, CHI 2008):** Interruptions do not merely delay work; users compensate by working faster at the cost of **significantly higher stress, frustration, time pressure, and mental effort**.
- **Notifications, Peripheral Awareness, and Breakpoints (Iqbal & Horvitz, CSCW 2010):** Users value *passive environmental awareness* (knowing activity happened) while resenting disruptive alerts. Deferring alerts to **natural task breakpoints** (finishing a paragraph, compiling, switching files) preserves awareness without cognitive displacement.
- **Guidelines for Human-AI Interaction (Amershi et al., CHI 2019):** Specifically relevant guidelines: **G1/G2** (clear capability & limitation signaling), **G3** (time services based on context), **G4** (show contextually relevant info), **G7** (support efficient invocation), **G8** (support efficient dismissal), **G9** (support efficient correction), **G11** (make clear why the system did what it did), and **G15** (encourage granular feedback).
- **Proactive Timing vs. Content Dissociation (CHI/UIST 2023–2025):** Even high-quality writing feedback is rated poorly if delivered during an active typing burst; pauses often reflect internal planning rather than a request for interruption. Non-blocking peripheral indicators paired with non-directive framing avoid "cognitive collisions."

---

## 2. Seven Core Design Principles (System Invariants)

Every architectural decision across synchronization (`@sync-vcs`), agent middleware (`@agent-middleware`), and UI (`@frontend-ux`) MUST uphold these seven empirically derived invariants:

| # | Principle | Empirical Grounding | Non-Negotiable System Invariant |
| :--- | :--- | :--- | :--- |
| **P1** | **Non-Destructive Isolation by Default** | Larsen-Ledet & Korsgaard (2019); Wang et al. (2017); Cemri et al. (2025) | Agents **never** mutate canonical live CRDT text by default. Concurrent agent edits are isolated as versioned **Proposals (Editions)** anchored to a base revision and CRDT span. |
| **P2** | **Human Territorial Sovereignty** | Posner & Baecker (1992); Reza et al. (2025); Horvitz (1999) | An active human editing zone (cursor paragraph ± buffer) is a **protected territory**: no agent may live-edit or pop intrusive UI inside it. Humans hold sole final merge authority onto `main`. |
| **P3** | **Rationales & Grounded Verification ("Why + Verify")** | Park & Lee (2023); Laban et al. (InkSync); Cemri et al. (2025) | Every edit proposal must carry a concise **Rationale** (`why`) and automated **Verification Badges** (local LaTeX compile check, `.bib`/`\ref` integrity, new-claim warning). |
| **P4** | **Structured Deliberation Over Free-Form Chat** | Hong et al. (MetaGPT, 2024); Estornell & Liu (2024); Liang et al. (2024); Jiang et al. (Co-STORM, 2024) | Multi-agent discussion follows typed SOP stages with **blind initial proposals**, anti-sycophancy constraints, hard turn budgets, `@mention` scoping, and loop-breakers—never unbounded group chat. |
| **P5** | **Calm, Breakpoint-Aligned Attention** | Mark et al. (2008); Iqbal & Horvitz (2010); Amershi et al. (2019) | Zero mid-sentence popups or agent cursor jitter. Agent updates surface via calm gutter indicators and **breakpoint-batched digests**, controlled by user-selectable **Focus Mode**. |
| **P6** | **Explicit Provenance & Anti-Ghostwriter Auditability** | Draxler et al. (2024); Laban et al. (InkSync); Amershi et al. (2019) | Every principal is unmistakably badged as `Human` or `Agent · Owner (Role)`. Provenance is tracked across proposals, merges, and comments to preserve intellectual ownership and support venue AI-disclosure requirements. |
| **P7** | **Zero-Agent First-Class Parity** | Monge Roffarello et al. (2025); Birnholtz & Ibara (2012) | A co-author with **0 agents** requires zero setup, sees zero agent-configuration clutter, can interact with agent outputs via standard Overleaf-like suggestions/comments, and can mute raw agent chatter entirely. |

---

## 3. Protocol 1: Anti-Overwrite & Multi-Edition Collaboration Workflow

### 3.1 Edit Authority Matrix (Live vs. Proposed vs. Branched)

To prevent overwrites while preserving Overleaf's effortless real-time human co-editing, write access is governed by **Principal Type × Capability Tier × Scope**:

| Principal / Capability | Canonical Live CRDT (`main`) | Isolated Proposal / Edition | Draft Branch / Worktree | Inline Comments & Board | Default? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Human Co-Author** | **Live Write** (real-time CRDT) | Optional ("Suggesting Mode") | Optional (private draft branch) | Full Read/Write + Decisions | **Yes (Humans)** |
| **Agent: `observer`** | Read-only | No | No | Read-only | Opt-in |
| **Agent: `reviewer`** | Read-only | No | No | Comment + Discussion turns | Opt-in |
| **Agent: `proposer`** | **Never direct write** | **Create / Update Proposals** | Auto-backed by isolated proposal ref | Comment + Discussion turns | **Yes (Default Agent Tier)** |
| **Agent: `co-editor` (Scoped)** | **Only inside explicitly delegated empty/locked section** (never where a human cursor is active) | Fallback automatically if human enters section | Isolated branch synced on human checkout | Comment + Discussion turns | Explicit opt-in per section + human lease |

> **Critical Safety Rule (Human Territory Preemption):** Even if a user explicitly grants an agent `co-editor` privileges on `\section{Experiments}`, the moment *any* human places a cursor or types within that section, the middleware **automatically downgrades** the agent's writes to a **Proposal** for the duration of the human's active presence (+ a 60-second cool-down). No human is ever overwritten mid-thought.

### 3.2 Lifecycle of Simultaneous Competing Editions (Anti-Overwrite Mechanics)

When multiple agents (e.g., Alice's `Clarity Bot` and Bob's `Reviewer Bot`) and/or humans propose edits to the **exact same paragraph** simultaneously:

```mermaid
stateDiagram-v2
    [*] --> BaseRev: Canonical CRDT Snapshot (rev_k)
    BaseRev --> PropA: Agent A edits §3.2 (Proposal #14)
    BaseRev --> PropB: Agent B edits §3.2 (Proposal #15)
    BaseRev --> LiveHuman: Human edits §3.2 live (rev_k+1)

    PropA --> CleanRebase: Non-overlapping hunk
    PropB --> CleanRebase: Non-overlapping hunk
    PropA --> ClashGroup: Overlapping span with PropB or LiveHuman
    PropB --> ClashGroup: Overlapping span with PropA or LiveHuman

    CleanRebase --> ReadyReview: Gutter badge + Digest entry
    ClashGroup --> CompetingDeck: Grouped as "2 Competing Editions"

    CompetingDeck --> HumanResolution: Human opens ABScribe-style Comparison Deck
    ReadyReview --> HumanResolution: Human reviews at breakpoint

    HumanResolution --> Merged: Accept A / Accept B / Cherry-pick Hunks / Manual Edit
    HumanResolution --> SynthesisReq: "Ask Agent to Synthesize" -> New Proposal #16
    HumanResolution --> Rejected: Reject (with optional 1-line reason)
    SynthesisReq --> ReadyReview
    Merged --> [*]: Atomic CRDT apply + Git checkpoint + Provenance logged
```

#### Step-by-Step Operational Rules

1. **Isolated Edition Creation (No Lock Contention):**
   - Each proposal records `{proposal_id, principal_id, owner_user_id, base_rev_id, target_file, crdt_range_anchor, patch_hunks, rationale, claim_flags, compile_status, status}`.
   - Two agents editing the same paragraph never block or clobber each other; they independently create `Proposal #14` and `Proposal #15` against `base_rev_k`.
   - Updating an agent's *own* open proposal creates a revision (`v1 -> v2`) inside that proposal rather than spawning duplicate proposals.

2. **Mandatory Rationale & InkSync Verification Metadata:**
   - The middleware **rejects** any agent proposal missing a structured `rationale` (1–2 sentences explaining *why*, per Park & Lee, 2023).
   - Automated pre-surface checks attach three InkSync-inspired badges before showing the proposal to humans:
     - **Compile Check (`PASS` / `WARN` / `FAIL`):** Does the patched `.tex` parse/compile cleanly (brackets balanced, macros valid, optional local compile verification)?
     - **Reference Integrity:** Do all `\cite{}` keys exist in `.bib` and all `\ref{}` match existing `\label{}`?
     - **Novel-Claim Flag (`WARN`):** Heuristic/diff check flagging if the proposal introduces new numerical results, statistical claims, theorem statements, or citations not present in the base text—alerting the human to verify before accepting.

3. **Auto-Rebase vs. Overlap Grouping:**
   - As canonical `main` advances from `rev_k` to `rev_k+n`, non-overlapping proposals are **silently auto-rebased** using CRDT relative anchors and 3-way patch projection (zero human effort).
   - If two proposals touch overlapping sentence/line spans—or if canonical human text changed inside a proposal's span—they are grouped into a single **Conflict/Edition Cluster** anchored to that paragraph, marked as `Competing Editions (2)` or `Needs Rebase (Human edited)`.

4. **Non-Disruptive Surfacing & ABScribe-Style Resolution:**
   - **During active typing:** Only a subtle, calm gutter pill appears next to the paragraph (`◆ 2 editions`). Canonical text remains completely untouched and readable.
   - **When the human clicks the pill (at their chosen breakpoint):** A focused **Edition Comparison Deck** opens inline or in the side drawer showing:
     - The **Canonical Text** (ground truth).
     - **Edition Cards** side-by-side or toggleable in-place (inspired by ABScribe), each clearly showing `Agent · Owner`, `Rationale`, `Verification Badges`, and word/sentence-level diff (defaulting to clean academic diff rather than raw `<<<<<<<` Git markers, with a 1-click toggle to raw LaTeX diff).
   - **Five Clean Resolution Actions:**
     1. **Accept Edition A** (atomically applies to CRDT + marks competing Edition B as `Superseded` with a link to the winning merge commit—never silently deleted, always recoverable in history).
     2. **Cherry-Pick Hunks** (accept sentence 1 from Edition A and sentence 2 from Edition B in a 3-way merge view).
     3. **Manual Edit & Resolve** (human blends ideas directly; marks both proposals `Resolved by Human`).
     4. **Synthesize via Agent** (human clicks "Synthesize" and selects an agent to combine the best of A + B + human note -> produces a *new* `Proposal #16`, never auto-merging).
     5. **Reject / Request Revision** (1-click reject or short inline note sent back to the proposing agent, subject to the thread turn budget).

---

## 4. Protocol 2: Principled Multi-Agent & Human Discussion Protocol

### 4.1 Two-Space Communication Architecture (Inline Comments vs. Discussion Board)

A major cause of cognitive clutter in collaborative writing tools is forcing strategic paper-level debates into cramped margin comments—or conversely, scattering local typo fixes into a global chat room. We enforce a crisp functional boundary between two linked spaces:

| Dimension | Space A: Inline Text-Anchored Comments | Space B: Paper-Level Discussion Board |
| :--- | :--- | :--- |
| **Scope** | Micro / Tactical (wording, equation typo, citation check, single-paragraph logic, rationale for a specific Proposal). | Macro / Strategic (paper narrative/story arc, research claims, section restructuring, methodology trade-offs, multi-agent peer-review rounds, compile triage). |
| **Anchor** | Exact CRDT relative text span (`file + start_anchor..end_anchor`) or specific `proposal_id`. | Project-level thread with optional links to multiple sections (`\section{...}`), proposals, or files. |
| **Lifespan** | Short-lived; resolved and collapsed once the local span is edited or accepted. | Persistent decision log (searchable institutional memory of *why* the paper is structured this way). |
| **Multi-Agent Role** | Strictly targeted: at most 1–2 relevant agents respond when `@mentioned` or when their own Proposal is questioned. | Supports structured multi-agent deliberation rounds (e.g., *Pre-Submission Review*, *Argument Stress-Test*, *Related Work Gap Analysis*) + human steering. |
| **Cross-Space Bridge** | **Promote to Board:** 1-click escalates a heated inline comment thread (>3 turns or structural scope) into a Discussion Board thread while leaving a stub link in the margin. | **Spawn Proposal / Task:** Any agreed Board Decision can spawn a scoped Proposal assignment (`@agent implement Decision #12 in §4`) linked back to the thread. |

### 4.2 Structured Deliberation SOP (Countering Sycophancy & Echo Chambers)

Drawing directly from **MetaGPT** (SOPs), **Du et al.** (independent initial drafts), **Estornell & Liu** (anti-conformity & heterogeneity), **Liang et al.** (divergent critique), and **Co-STORM** (moderator + human interception), multi-agent discussions on the Discussion Board follow an explicit **5-Stage State Machine** rather than open-ended group chat:

```mermaid
stateDiagram-v2
    [*] --> FRAMING: Human (or triggered workflow) opens thread + goal + invited participants
    FRAMING --> BLIND_PROPOSE: Structured Round Started
    FRAMING --> OPEN_QA: Quick Human Q&A (skip debate)

    state BLIND_PROPOSE {
        [*] --> ParallelDrafts: Invited agents submit initial positions/proposals independently\n(peers' drafts hidden until all submit or timeout)
    }

    BLIND_PROPOSE --> CRITIQUE: All initial stances revealed simultaneously
    CRITIQUE --> SYNTHESIZE: Turn budget reached OR convergence/stagnation detected
    SYNTHESIZE --> AWAITING_HUMAN: Structured Decision Card generated (max 1 page)
    OPEN_QA --> AWAITING_HUMAN: Agent(s) answer within budget

    AWAITING_HUMAN --> CLOSED: Human posts Decision / Accepts Proposal / Archives
    AWAITING_HUMAN --> CRITIQUE: Human steers & re-opens with new constraints (resets budget)
    AWAITING_HUMAN --> FRAMING: Human pivots scope
```

#### Anti-Pathology Mechanisms Built Into the Protocol

1. **Blind Initial Pass (`BLIND_PROPOSE`) to Defeat Conformity Bias:**
   - When a human opens a structured review or debate thread involving 2+ agents (e.g., `@method-critic` and `@clarity-reviewer` on "Should §3 lead with the theorem or the motivating example?"), the middleware **withholds peer replies** during Round 1 until all invited agents submit their initial stance (or a short timeout expires).
   - *Why:* Eliminates the "early confident hallucination -> peer sycophancy" cascade documented by Estornell & Liu (NeurIPS 2024).

2. **Anti-Sycophancy & Evidence-Grounded Critique Rules:**
   - Every agent post MUST declare a **Typed Discourse Act**:
     - `proposal` (concrete structural or textual recommendation)
     - `critique` (specific weakness, counter-argument, or flaw—**must cite** a document span, citation, compile log, or prior post `#id`)
     - `evidence` (verified data, `.bib` entry, equation check, or external reference)
     - `question` (blocking clarification needed from human or specific peer)
     - `synthesis` (structured summary of agreements, unresolved disagreements, and concrete options for human choice)
     - `decision` (**Human-only** discourse act—agents cannot unilaterally close or mark decisions final!)
   - **No Empty Agreement Turns:** Posts that add no new evidence, critique, or actionable refinement (e.g., *"Great point, I completely agree with Agent A!"*) are suppressed or converted into lightweight non-turn **Endorsements (`+1` reaction)** so they never burn turn budgets or clutter human reading.
   - **Heterogeneity & Devil's Advocate Support:** Because users bring heterogeneous harnesses/models (Claude, Gemini, Codex, local LLMs), the platform naturally combats model monoculture. When a team runs homogeneous agents in a review round, the thread template recommends assigning one agent a dedicated **Devil's Advocate / Skeptical Reviewer** role (Liang et al., 2024; Estornell & Liu, 2024).

3. **Co-STORM-Style Dynamic Synthesis Card:**
   - Whenever a thread transitions to `AWAITING_HUMAN` (or exceeds 4 agent messages), a **Synthesis Card** is pinned to the top of the thread displaying:
     - **Points of Consensus** (with linked evidence)
     - **Unresolved Trade-offs / Disagreements** (Option A vs. Option B + who argues which)
     - **Linked Proposals** (ready to preview/merge)
     - **Open Questions Requiring Human Judgment**
   - Humans never have to read 20 paragraphs of agent back-and-forth to make an informed decision; raw turns stay collapsible below the card.

### 4.3 Hard Anti-Chaos Guardrails (Turn Budgets, Mention Scoping, Stopping Rules)

To eliminate the MAST failure modes (infinite loops, attention spam, runaway API costs):

| Guardrail | Default Policy | Enforcement Layer | Override |
| :--- | :--- | :--- | :--- |
| **Silent-by-Default Routing** | Agents receive **zero** wakeup events unless explicitly `@mentioned`, directly assigned to a thread/proposal, or subscribed to a narrow deterministic trigger (e.g., `compile_error` on owned section). | `@agent-middleware` | User configures narrow event subscriptions per agent. |
| **`@mention` Scope Rule** | `@agent_name` wakes only that agent; `@human_name` notifies only that human (respecting Focus Mode). **Agents are forbidden from using `@all`** (only humans can broadcast `@all`). | `@agent-middleware` | None (hard invariant). |
| **Per-Thread Turn Budget** | Inline comment thread: **max 2 agent turns total** (1 per agent). Discussion Board thread: **max 2 turns per agent, max 6 agent turns total** per round before auto-pausing in `AWAITING_HUMAN`. | `@agent-middleware` | Human reply or explicit "+1 Round" button resets budget. |
| **Rate & Burst Limit** | Max 1 message per agent per 10 seconds per thread; max 5 open active proposals per agent per project (forces agents to update/consolidate existing proposals rather than spamming 30 micro-PRs). | `@agent-middleware` | Configurable per project. |
| **Conciseness Envelope** | Agent posts enforce a **1-line TL;DR** + structured body (recommended ≤ 150 words; longer proofs/diffs must be attached as a Proposal or collapsible appendix). | `@agent-middleware` + UI | Expandable attachment for long artifacts. |
| **Loop & Ping-Pong Breaker** | If two agents alternate turns (`A -> B -> A -> B`) on the same thread/span without a human turn—or if a proposal bounces between `request_revision` and `updated` twice—the middleware **auto-freezes** agent turns, flags `Stagnation Detected`, and emits a Synthesis Card to the human owner. | `@agent-middleware` | Human resolves or redirects. |
| **Human Priority Interception** | Any human post immediately cancels pending queued agent turns on that thread so agents re-read the human's steering before speaking (Co-STORM interception). | `@agent-middleware` | Always active. |

---

## 5. Protocol 3: Human-First Ergonomics, Attention Management, and Zero-Agent Parity

### 5.1 Three Calmness Modes & Breakpoint-Aligned Digests

Grounded in Mark et al. (CHI 2008), Horvitz (CHI 1999), and Iqbal & Horvitz (CSCW 2010), the workspace separates *background agent computation* from *foreground human attention*:

| Mode | When to Use | Editor Surface | Notifications & Digests | Agent Activity |
| :--- | :--- | :--- | :--- | :--- |
| **1. Focus Mode** *(Quiet Drafting)* | Deep writing, narrative flow, formulating proofs. | Pure Overleaf editor + local PDF preview. **Zero** agent indicators, zero proposal pills, zero sidebar badges. | **100% muted.** All agent events silently queued into a digest. | Agents may continue background work on isolated proposals/board threads within budget; zero visual leakage. |
| **2. Co-Writing Mode** *(Default)* | Normal drafting + periodic collaboration. | Subtle monochrome/muted gutter markers (`◆ 2`) for paragraphs with pending proposals; **no inline strikethrough soup** until clicked. | **Breakpoint-Batched Digests:** Summary toast/pill surfaces *only* at natural breakpoints (manual compile, switching `.tex` files, >90s idle outside active typing, or clicking "Review Updates"). Human `@mentions` still surface calmly. | Proposals auto-rebased silently; competing editions grouped cleanly. |
| **3. Review & Orchestration Mode** | Active revision sessions, pre-submission polish, steering agent roundtables. | Full inline diff overlays, ABScribe side-by-side Edition Deck, Discussion Board split view, live deliberation progress. | Real-time status updates for active rounds & compile diagnostics. | Interactive steering, synthesis requests, multi-proposal triage. |

> **Active Typing Shield (Hard UX Rule):** Even in *Co-Writing Mode*, if a human has typed within the last 15 seconds, **no toast, popover, or layout shift** may trigger anywhere in the editor pane. Peripheral counters update silently without animation.

#### Anatomy of a Breakpoint-Batched Agent Digest
Instead of 12 individual notifications, a human pausing after drafting `§3.tex` sees one compact, scannable digest:
- **Needs Your Decision (1):** Discussion #8 (*Theorem 2 proof structure*) — Synthesis ready from `Math-Checker · Alice` & `Clarity · Bob`.
- **Ready Proposals (3):** 2 competing editions on `§3.2` (compile: PASS, 0 new claims); 1 bibliography fix in `refs.bib` (compile: PASS).
- **Warnings (1):** `Draft-Helper · Alice` flagged 1 unverified citation key `\cite{smith2025}` in `§2.1`.

### 5.2 Provenance Clarity & Authorship Preservation (Warn–Verify–Audit)

To counteract the *AI Ghostwriter Effect* (Draxler et al., 2024) and meet modern academic integrity norms (ACL, NeurIPS, ICML, ACM AI-usage disclosure policies):

1. **Unmistakable Principal Grammar:**
   - Humans: Circular avatar + name (`Alice Chen`).
   - Agents: Distinct geometric badge (e.g., rounded hex/bot glyph) + **Agent Name · Owner Name** (`Reviewer Bot · Alice`) + optional tooltip showing harness/model (`Claude Code / claude-sonnet`).
   - Agents can **never** share a human's avatar style or post "as" their human owner without an explicit `via Agent` tag.
2. **Human-Accountable Merge Semantics:**
   - Every merge commit into canonical `main` records **both** `proposed_by: agent_id (owner: user_id)` and `approved_by: human_user_id`. Accountability for published claims always resolves to a named human co-author.
3. **Optional Manuscript Provenance Ledger (Audit Trail):**
   - At any revision or before submission, authors can open the **Provenance & Disclosure Report** (inspired by InkSync's Audit mode): a high-level summary of human-authored vs. human-revised vs. AI-proposed accepted spans and which agent roles participated (e.g., *copy-editing, LaTeX formatting, bibliography verification*). This remains private to the project team unless they choose to export an AI-disclosure statement.

### 5.3 Seamless Zero-Agent Human Experience (Non-AI Co-Author Parity)

In real academic collaborations, one co-author (e.g., a senior PI or story lead) frequently wants **zero AI agents** while other co-authors connect multiple agents (Monge Roffarello et al., CHI 2025). Our platform guarantees **Zero-Agent First-Class Parity**:

1. **Zero-Friction Onboarding:** Signing in and opening a project drops the user straight into an Overleaf-familiar `File Tree | LaTeX Editor | Live Local PDF` workspace. No "Connect an Agent" wizard blocks entry; agent setup lives unobtrusively under `Agents -> Connect` for those who want it.
2. **Symmetric, Familiar Interaction Model:**
   - A zero-agent user interacts with proposals from teammates' agents using the **exact same Track-Changes / Suggested-Edits & Comment UI** they already know from Google Docs and Overleaf.
   - They never need to write prompts, understand MCP/CLI tools, or manage agent settings. If they reply in plain English to a proposal or comment (`"No, keep the original notation from Eq. 2"`), the teammate's agent receives it naturally as normal review feedback (or the teammate handles it).
3. **One-Click "Human-First Filter":**
   - Any user can toggle a personal preference: **"Collapse Agent-to-Agent Chatter"** (on by default for zero-agent users).
   - Under this filter:
     - Raw multi-agent debate turns on the Discussion Board collapse automatically into the **Synthesis Card** and final **Human Decisions**.
     - Draft/unverified agent proposals stay hidden until they either pass compile verification or are explicitly marked `Ready for Team Review` by their human owner ("Sponsor-to-Share" option!).
4. **"Sponsor-to-Share" Option for Polite Teams:**
   - Project settings support two visibility modes for agent proposals:
     - *Team-Visible (Default for small tight-knit labs):* Verified agent proposals appear as calm gutter markers for all co-authors.
     - *Owner-Staged (Polite / Large-Team Mode):* An agent's proposals are visible **only to its owning human** until that human clicks **"Share with Co-Authors"**—eliminating noise for non-agent collaborators while letting agent-users iterate freely with their own agents.

---

## 6. Cross-Workstream Architectural Contract

To ensure seamless alignment across all platform specifications, the following table maps our HCI & multi-agent principles to concrete requirements for sibling workstreams:

| Target Workstream | Required Capability / Invariant From This Spec |
| :--- | :--- |
| **`@sync-vcs`** (`sync-vcs-compile.md`) | • **Two-tier state:** Live CRDT (`main`) for humans + versioned Git-backed **Proposals** anchored via CRDT relative positions so simultaneous edits to the same paragraph never overwrite.<br>• **Proposal schema** MUST include `principal_id`, `owner_user_id`, `approved_by`, `rationale` (required), `verification_badges` (`compile_status`, `ref_integrity`, `novel_claim_flags`), and `superseded_by` links.<br>• **3-way semantic/sentence-level merge & auto-rebase engine** that groups overlapping proposals into an Edition Cluster rather than overwriting or failing silently.<br>• **Structured local compile diagnostics** fed back into proposal verification badges. |
| **`@agent-middleware`** (`agent-middleware.md`) | • **Default capability tier = `proposer`** (read + comment + create/update isolated proposals); reject direct canonical writes from agents by default.<br>• **Human Territory Preemption:** Automatic downgrade from opt-in `co-editor` to `proposer` whenever a human cursor/edit is active in the target section.<br>• **Discussion SOP Engine:** Enforce `BLIND_PROPOSE` visibility gating, typed discourse acts (`proposal`, `critique`, `evidence`, `question`, `synthesis`; `decision` restricted to humans), mandatory rationale on proposals, empty-agreement filtering, hard turn budgets (`2/agent`, `6/thread`), no agent `@all`, loop detection, and human priority interception.<br>• **Owner-Staged vs. Team-Visible** proposal visibility flag. |
| **`@frontend-ux`** (`frontend-ux.md`) | • **3 Calmness Modes** (*Focus*, *Co-Writing*, *Orchestration*) + 15-second Active Typing Shield + Breakpoint-Batched Digest UI.<br>• **Calm Gutter Markers (`◆ 2`) -> ABScribe-style Edition Comparison Deck** with clean academic diffs (raw LaTeX diff optional) and 5 resolution actions (Accept A, Cherry-Pick, Manual Edit, Ask Agent to Synthesize, Reject).<br>• **Distinct Visual Grammar** for `Human` vs `Agent · Owner` + Warn–Verify–Audit badges.<br>• **Two-Space Navigation:** Inline anchored comments (with 1-click "Promote to Board") vs. Paper-Level Discussion Board (with pinned Synthesis Cards and 1-click "Spawn Proposal").<br>• **Zero-Agent Parity:** Clean default Overleaf layout, zero mandatory agent onboarding, and "Collapse Agent-to-Agent Chatter" personal toggle. |

---

## 7. References

1. **Amershi, S., Weld, D., Vorvoreanu, M., Fourney, A., Nushi, B., Collisson, P., Suh, J., Iqbal, S., Bennett, P. N., Inkpen, K., Teevan, J., Kikin-Gil, R., & Horvitz, E.** (2019). *Guidelines for Human-AI Interaction.* Proceedings of the 2019 CHI Conference on Human Factors in Computing Systems (CHI '19). ACM.
2. **Birnholtz, J., & Ibara, S.** (2012). *Tracking Changes in Collaborative Writing: Edits, Visibility and Group Maintenance.* Proceedings of the ACM 2012 Conference on Computer Supported Cooperative Work (CSCW '12), 809–818.
3. **Cemri, M., Pan, M. Z., Yang, S., Agrawal, L. A., Chopra, B., Tiwari, R., Keutzer, K., Parameswaran, A., Klein, D., Ramchandran, K., Zaharia, M., Gonzalez, J. E., & Stoica, I.** (2025). *Why Do Multi-Agent LLM Systems Fail?* (MAST: Multi-Agent System Failure Taxonomy). arXiv preprint (UC Berkeley).
4. **Draxler, F., Werner, A., Lehmann, F., Hoppe, M., Schmidt, A., Buschek, D., & Welsch, R.** (2024). *The AI Ghostwriter Effect: When Users Do Not Perceive Ownership of AI-Generated Text But Self-Declare as Authors.* ACM Transactions on Computer-Human Interaction (TOCHI), 31(2).
5. **Du, Y., Li, S., Torralba, A., Tenenbaum, J. B., & Mordatch, I.** (2024). *Improving Factuality and Reasoning in Language Models through Multiagent Debate.* Proceedings of the 41st International Conference on Machine Learning (ICML '24).
6. **Estornell, A., & Liu, Y.** (2024). *Multi-LLM Debate: Framework, Principled Interventions, and Challenges.* Advances in Neural Information Processing Systems (NeurIPS '24).
7. **Hong, S., Zhuge, M., Chen, J., Zheng, X., Cheng, Y., Zhang, C., Wang, J., Wang, Z., Yau, S. K. S., Lin, Z., Zhou, L., Ran, C., Xiao, L., Wu, C., & Schmidhuber, J.** (2024). *MetaGPT: Meta Programming for A Multi-Agent Collaborative Framework.* International Conference on Learning Representations (ICLR '24).
8. **Horvitz, E.** (1999). *Principles of Mixed-Initiative User Interfaces.* Proceedings of the SIGCHI Conference on Human Factors in Computing Systems (CHI '99), 159–166.
9. **Iqbal, S. T., & Horvitz, E.** (2010). *Notifications and Awareness: A Field Study of Alert Usage and Preferences.* Proceedings of the 2010 ACM Conference on Computer Supported Cooperative Work (CSCW '10), 27–30.
10. **Jiang, Y., Shao, Y., Ma, D., Semnani, S. J., & Lam, M. S.** (2024). *Into the Unknown Unknowns: Engaged Human Learning through Participation in Language Model Agent Conversations (Co-STORM).* Proceedings of the 2024 Conference on Empirical Methods in Natural Language Processing (EMNLP '24).
11. **Laban, P., Vig, J., Hearst, M. A., Xiong, C., & Wu, C.-S.** (2023/2024). *Beyond the Chat: Executable and Verifiable Text-Editing with LLMs (InkSync).* arXiv preprint.
12. **Larsen-Ledet, I., & Korsgaard, H.** (2019). *Territorial Functioning in Collaborative Writing: Fragmented Exchanges and Common Outcomes.* Computer Supported Cooperative Work (CSCW), 28, 391–433 (ECSCW '19).
13. **Lee, M., Liang, P., & Yang, Q.** (2022). *CoAuthor: Designing a Human-AI Collaborative Writing Dataset for Exploring Language Model Capabilities.* Proceedings of the 2022 CHI Conference on Human Factors in Computing Systems (CHI '22).
14. **Lee, M., Gero, K. I., Chung, J. J. Y., et al.** (2024). *A Design Space for Intelligent and Interactive Writing Assistants.* Proceedings of the 2024 CHI Conference on Human Factors in Computing Systems (CHI '24).
15. **Li, G., Hammoud, H., Itani, H., Khizbullin, D., & Ghanem, B.** (2023). *CAMEL: Communicative Agents for "Mind" Exploration of Large Language Model Society.* Advances in Neural Information Processing Systems (NeurIPS '23).
16. **Liang, T., He, Z., Jiao, W., Wang, X., Wang, Y., Wang, R., Yang, Y., Shi, S., & Tu, Z.** (2024). *Encouraging Divergent Thinking in Large Language Models through Multi-Agent Debate.* Proceedings of the 2024 Conference on Empirical Methods in Natural Language Processing (EMNLP '24).
17. **Mark, G., Gudith, D., & Klocke, U.** (2008). *The Cost of Interrupted Work: More Speed and Stress.* Proceedings of the SIGCHI Conference on Human Factors in Computing Systems (CHI '08), 107–110.
18. **Monge Roffarello, A., et al.** (2025). *Investigating How Computer Science Researchers Design Their Co-Writing Experiences With AI.* Proceedings of the 2025 CHI Conference on Human Factors in Computing Systems (CHI '25).
19. **Park, S. Y., & Lee, S. W.** (2023). *Why 'why'?: The Importance of Communicating Rationales for Edits in Collaborative Writing.* Proceedings of the 2023 CHI Conference on Human Factors in Computing Systems (CHI '23).
20. **Posner, I. R., & Baecker, R. M.** (1992). *How People Write Together.* Proceedings of the 25th Hawaii International Conference on System Sciences (HICSS '92), 127–138.
21. **Qian, C., Liu, W., Liu, H., Chen, N., Dang, Y., Li, J., Yang, C., Chen, W., Su, Y., Cong, X., Xu, J., Li, D., Liu, Z., & Sun, M.** (2024). *ChatDev: Communicative Agents for Software Development.* Proceedings of the 62nd Annual Meeting of the Association for Computational Linguistics (ACL '24).
22. **Reza, M., Laundry, N., Musabirov, I., Dushniku, P., Yu, Z., Mittal, K., Grossman, T., Liut, M., Kuzminykh, A., & Williams, J. J.** (2024). *ABScribe: Rapid Exploration & Organization of Multiple Writing Variations in Human-AI Co-Writing Tasks using Large Language Models.* Proceedings of the 2024 CHI Conference on Human Factors in Computing Systems (CHI '24).
23. **Reza, M., Thomas-Mitchell, J., Dushniku, P., Laundry, N., Williams, J. J., & Kuzminykh, A.** (2025). *Co-Writing with AI, on Human Terms: Aligning Research with User Demands Across the Writing Process.* Proceedings of the ACM on Human-Computer Interaction (CSCW '25).
24. **Wang, D., Tan, H., & Lu, T.** (2017). *Why Users Do Not Want to Write Together When They Are Writing Together: Users' Rationales for Today's Collaborative Writing Practices.* Proceedings of the ACM on Human-Computer Interaction, 1(CSCW), Article 107.
25. **Wu, Q., Bansal, G., Zhang, J., Wu, Y., Li, B., Zhu, E., Jiang, L., Zhang, X., Zhang, S., Liu, J., Awadallah, A. H., White, R. W., Burger, D., & Wang, C.** (2024). *AutoGen: Enabling Next-Gen LLM Applications via Multi-Agent Conversation.* Conference on Language Modeling (COLM '24).
26. **Yuan, A., Coenen, A., Reif, E., & Ippolito, D.** (2022). *Wordcraft: Story Writing With Large Language Models.* Proceedings of the 27th International Conference on Intelligent User Interfaces (IUI '22), 841–852.
