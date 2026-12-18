import React, { useEffect, useState } from 'react';
import {
  BookOpen,
  Bot,
  FileCode2,
  GitPullRequest,
  Keyboard,
  Shield,
  Sparkles,
  Users,
  X,
  Zap,
  Feather,
  PenLine,
  Layers,
  Terminal,
  FileDiff,
  MessageSquare,
} from 'lucide-react';

export type HelpGuideSectionId =
  | 'overview'
  | 'writing'
  | 'agents'
  | 'proposals'
  | 'shortcuts';

export interface HelpGuideSectionMeta {
  id: HelpGuideSectionId;
  title: string;
  shortLabel: string;
  summary: string;
}

export const HELP_GUIDE_SECTIONS: readonly HelpGuideSectionMeta[] = [
  {
    id: 'overview',
    title: 'Overview & Roles',
    shortLabel: 'Overview',
    summary: 'Importing papers, Calmness Modes, live presence jumping, and 4-role permissions.',
  },
  {
    id: 'writing',
    title: 'Writing & LaTeX',
    shortLabel: 'LaTeX',
    summary: 'Smart math pairs, 180+ snippets, full-text citations, Track Changes, and Fast compile.',
  },
  {
    id: 'agents',
    title: 'AI Agents & AGENTS.md',
    shortLabel: 'Agents',
    summary: 'Connect Claude Code, Antigravity, or Codex, run multi-agent sessions, and reuse AGENTS.md.',
  },
  {
    id: 'proposals',
    title: 'Proposals & Clashes',
    shortLabel: 'Proposals',
    summary: 'Isolated proposals, Merge Preview, 3-Way Semantic Clash Resolver, Comments, and Discussions.',
  },
  {
    id: 'shortcuts',
    title: 'Shortcuts & Tips',
    shortLabel: 'Shortcuts',
    summary: 'Keyboard shortcuts, SyncTeX clicks, and quick workflow tips.',
  },
] as const;

const SECTION_ICONS: Record<HelpGuideSectionId, React.ComponentType<{ className?: string }>> = {
  overview: BookOpen,
  writing: FileCode2,
  agents: Bot,
  proposals: GitPullRequest,
  shortcuts: Keyboard,
};

interface HelpGuideModalProps {
  open: boolean;
  initialSection?: HelpGuideSectionId;
  onClose: () => void;
}

const Kbd: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <kbd
    style={{
      backgroundColor: 'var(--cx-surface)',
      borderColor: 'var(--cx-border-strong)',
      color: 'var(--cx-text)',
    }}
    className="inline-flex items-center px-1.5 py-0.5 rounded border font-mono text-[10.5px] font-medium shadow-2xs"
  >
    {children}
  </kbd>
);

const SectionCard: React.FC<{
  title: string;
  icon?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, icon, children }) => (
  <div
    style={{
      backgroundColor: 'var(--cx-surface-subtle)',
      borderColor: 'var(--cx-border)',
    }}
    className="rounded-xl border p-3.5 space-y-2"
  >
    <div className="flex items-center gap-1.5 text-xs font-semibold">
      {icon}
      <span>{title}</span>
    </div>
    <div className="text-[11.5px] leading-relaxed space-y-1.5" style={{ color: 'var(--cx-text)' }}>
      {children}
    </div>
  </div>
);

export const HelpGuideModal: React.FC<HelpGuideModalProps> = ({
  open,
  initialSection = 'overview',
  onClose,
}) => {
  const [activeSection, setActiveSection] = useState<HelpGuideSectionId>(initialSection);

  useEffect(() => {
    if (open) {
      setActiveSection(initialSection);
    }
  }, [open, initialSection]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const activeMeta =
    HELP_GUIDE_SECTIONS.find((s) => s.id === activeSection) ?? HELP_GUIDE_SECTIONS[0];

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="CoLaTeX Quick-Start & User Guide"
        style={{
          backgroundColor: 'var(--cx-surface)',
          borderColor: 'var(--cx-border-strong)',
          color: 'var(--cx-text)',
        }}
        className="w-[92vw] max-w-3xl max-h-[85vh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div
          style={{ borderColor: 'var(--cx-border)' }}
          className="px-5 py-3.5 border-b flex items-center justify-between gap-3 shrink-0"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              style={{
                backgroundColor:
                  'color-mix(in srgb, var(--cx-accent) 14%, var(--cx-surface-subtle))',
                borderColor: 'color-mix(in srgb, var(--cx-accent) 36%, var(--cx-border))',
                color: 'var(--cx-accent)',
              }}
              className="w-8 h-8 rounded-lg border flex items-center justify-center shrink-0"
            >
              <BookOpen className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold truncate">
                CoLaTeX Quick-Start &amp; User Guide
              </h2>
              <p className="text-[11px] truncate" style={{ color: 'var(--cx-text-muted)' }}>
                {activeMeta.summary}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close user guide"
            className="p-1.5 rounded-md hover:bg-gray-100 transition-colors shrink-0"
            style={{ color: 'var(--cx-text-muted)' }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Section Tabs */}
        <div
          style={{
            backgroundColor: 'var(--cx-surface-subtle)',
            borderColor: 'var(--cx-border)',
          }}
          className="px-4 pt-1.5 border-b flex items-center gap-1 overflow-x-auto shrink-0"
          role="tablist"
          aria-label="User guide sections"
        >
          {HELP_GUIDE_SECTIONS.map((sec) => {
            const Icon = SECTION_ICONS[sec.id];
            const active = activeSection === sec.id;
            return (
              <button
                key={sec.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveSection(sec.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'border-indigo-600 text-indigo-700'
                    : 'border-transparent text-gray-500 hover:text-gray-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span>{sec.title}</span>
              </button>
            );
          })}
        </div>

        {/* Tab Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-3.5">
          {activeSection === 'overview' && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <SectionCard
                  title="Getting Started & Overleaf Import"
                  icon={<Sparkles className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
                >
                  <p>
                    Create a paper from an Article, NeurIPS, or Blank template — or drag-and-drop an
                    existing Overleaf <code className="font-mono">.zip</code> export on the Projects
                    dashboard to import every <code className="font-mono">.tex</code>,{' '}
                    <code className="font-mono">.bib</code>, style, and figure automatically.
                  </p>
                  <p style={{ color: 'var(--cx-text-muted)' }}>
                    Export a complete <code className="font-mono">.zip</code> or save a named
                    checkpoint anytime from the <code className="font-mono">⋯</code> Project Actions
                    menu.
                  </p>
                </SectionCard>

                <SectionCard
                  title="Calmness Modes & Presence Jump"
                  icon={<Users className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
                >
                  <ul className="space-y-1">
                    <li className="flex items-start gap-1.5">
                      <Feather className="w-3.5 h-3.5 mt-0.5 shrink-0 text-gray-500" />
                      <span>
                        <strong>Focus:</strong> Hides all proposal gutters, comments, and agent UI
                        for distraction-free drafting.
                      </span>
                    </li>
                    <li className="flex items-start gap-1.5">
                      <PenLine className="w-3.5 h-3.5 mt-0.5 shrink-0 text-indigo-600" />
                      <span>
                        <strong>Co-writing (default):</strong> Calm gutter markers + 15-second
                        Active Typing Shield batches notifications until you pause.
                      </span>
                    </li>
                    <li className="flex items-start gap-1.5">
                      <Layers className="w-3.5 h-3.5 mt-0.5 shrink-0 text-emerald-600" />
                      <span>
                        <strong>Orchestration:</strong> Full review visibility for active multi-agent
                        sessions.
                      </span>
                    </li>
                  </ul>
                  <p style={{ color: 'var(--cx-text-muted)' }}>
                    Tip: Click any collaborator&apos;s avatar in the top bar to jump straight to
                    their active file and cursor line.
                  </p>
                </SectionCard>
              </div>

              <SectionCard
                title="4-Role Permissions & Owner-Only Sharing"
                icon={<Shield className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
              >
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead>
                      <tr style={{ borderColor: 'var(--cx-border)' }} className="border-b">
                        <th className="py-1.5 pr-3 font-semibold">Role</th>
                        <th className="py-1.5 px-2 font-semibold">Edit &amp; Files</th>
                        <th className="py-1.5 px-2 font-semibold">Comments &amp; Discussions</th>
                        <th className="py-1.5 px-2 font-semibold">Proposals &amp; Agents</th>
                        <th className="py-1.5 pl-2 font-semibold">Invites &amp; Members</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-200/60">
                      <tr>
                        <td className="py-1.5 pr-3 font-semibold">Owner</td>
                        <td className="py-1.5 px-2">Full live edit</td>
                        <td className="py-1.5 px-2">Full</td>
                        <td className="py-1.5 px-2">Accept, merge, connect agents</td>
                        <td className="py-1.5 pl-2">Create/rotate links, manage roles</td>
                      </tr>
                      <tr>
                        <td className="py-1.5 pr-3 font-semibold">Editor</td>
                        <td className="py-1.5 px-2">Full live edit</td>
                        <td className="py-1.5 px-2">Full</td>
                        <td className="py-1.5 px-2">Accept, merge, connect own agents</td>
                        <td className="py-1.5 pl-2 opacity-60">Read-only member list</td>
                      </tr>
                      <tr>
                        <td className="py-1.5 pr-3 font-semibold">Reviewer</td>
                        <td className="py-1.5 px-2 opacity-60">Read-only</td>
                        <td className="py-1.5 px-2">Comment, discuss, +1 endorse</td>
                        <td className="py-1.5 px-2 opacity-60">Inspect diffs &amp; PDFs</td>
                        <td className="py-1.5 pl-2 opacity-60">Read-only member list</td>
                      </tr>
                      <tr>
                        <td className="py-1.5 pr-3 font-semibold">Viewer</td>
                        <td className="py-1.5 px-2 opacity-60">Read-only</td>
                        <td className="py-1.5 px-2 opacity-60">Read-only</td>
                        <td className="py-1.5 px-2 opacity-60">Inspect diffs &amp; PDFs</td>
                        <td className="py-1.5 pl-2 opacity-60">Read-only member list</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p style={{ color: 'var(--cx-text-muted)' }}>
                  Only <strong>Owners</strong> can view or rotate role-scoped{' '}
                  <strong>Share</strong> invite links (Editor / Reviewer / Viewer) or change member
                  permissions.
                </p>
              </SectionCard>
            </>
          )}

          {activeSection === 'writing' && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <SectionCard
                  title="Overleaf-Grade LaTeX IntelliSense"
                  icon={<FileCode2 className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
                >
                  <ul className="list-disc pl-4 space-y-1">
                    <li>
                      <strong>Smart pairs:</strong> Typing <code className="font-mono">$</code>,{' '}
                      <code className="font-mono">$$</code>, or{' '}
                      <code className="font-mono">{'{'}</code> auto-closes pairs and wraps
                      selections (safely ignoring escaped <code className="font-mono">\$</code>).
                    </li>
                    <li>
                      <strong>180+ LaTeX snippets:</strong> Environments, math commands, and tables
                      with <Kbd>Tab</Kbd> / <Kbd>Shift+Tab</Kbd> placeholder jumps.
                    </li>
                    <li>
                      <strong>Full-text citations:</strong> <code className="font-mono">\cite{'{}'}</code>{' '}
                      searches keys, authors, titles, and years across all project{' '}
                      <code className="font-mono">.bib</code> files — even unopened ones.
                    </li>
                    <li>
                      <strong>Live references &amp; assets:</strong> Instant completions for{' '}
                      <code className="font-mono">\ref{'{}'}</code>,{' '}
                      <code className="font-mono">\eqref{'{}'}</code>,{' '}
                      <code className="font-mono">\includegraphics{'{}'}</code>,{' '}
                      <code className="font-mono">\textcolor{'{}'}</code>, and custom{' '}
                      <code className="font-mono">\newcommand</code> macros.
                    </li>
                  </ul>
                </SectionCard>

                <SectionCard
                  title="Editing vs Suggesting (Track Changes)"
                  icon={<FileDiff className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                >
                  <p>
                    Switch between <strong>Editing</strong> (direct multi-human CRDT edits) and{' '}
                    <strong>Suggesting</strong> in the editor header to record live inline Track
                    Changes without mutating canonical LaTeX.
                  </p>
                  <p>
                    Review suggestions in the margin with <strong>Accept / Reject</strong>, or click{' '}
                    <strong>→ Proposal</strong> to bundle tracked edits into a reviewable Proposal
                    with PDF Preview &amp; Visual Diff.
                  </p>
                </SectionCard>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <SectionCard
                  title="Fast Draft Compile & SyncTeX"
                  icon={<Zap className="w-3.5 h-3.5 text-amber-600 shrink-0" />}
                >
                  <p>
                    Toggle <strong>Fast</strong> in the PDF pane for single-pass draft compilation
                    while writing, and use <Kbd>Shift</Kbd>+Click on <strong>Recompile</strong> to
                    force a full clean build.
                  </p>
                  <p>
                    Use <Kbd>Cmd/Ctrl</Kbd>+Click on the PDF (or the crosshair button /{' '}
                    <Kbd>Cmd/Ctrl+Shift+J</Kbd>) for instant forward &amp; inverse SyncTeX jumps.
                  </p>
                </SectionCard>

                <SectionCard
                  title="Compact Left Gutter Markers"
                  icon={<MessageSquare className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
                >
                  <ul className="space-y-1">
                    <li>
                      <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-red-100 text-red-700 font-bold text-[10px] mr-1.5">
                        !
                      </span>
                      <strong>Compiler error</strong> — click to open the Diagnostics drawer at that
                      error.
                    </li>
                    <li>
                      <span
                        className="inline-block w-2.5 h-2.5 rounded-full mr-2 ml-0.5 align-middle"
                        style={{ backgroundColor: 'var(--cx-accent)' }}
                      />
                      <strong>Open proposal</strong> (or count badge) — click to preview the inline
                      diff overlay.
                    </li>
                    <li>
                      <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-red-100 text-red-700 font-bold text-[10px] mr-1.5">
                        ⚡
                      </span>
                      <strong>Merge clash</strong> — click to launch the 3-Way Semantic Clash
                      Resolver directly.
                    </li>
                  </ul>
                </SectionCard>
              </div>
            </>
          )}

          {activeSection === 'agents' && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <SectionCard
                  title="Connect Any AI Agent (+ Agent)"
                  icon={<Bot className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
                >
                  <p>
                    Click <strong>+ Agent</strong> in the top bar to mint a scoped token for{' '}
                    <strong>Claude Code</strong>, <strong>Antigravity</strong>,{' '}
                    <strong>Codex</strong>, <strong>OpenCode</strong>, or custom scripts.
                  </p>
                  <ul className="list-disc pl-4 space-y-1">
                    <li>
                      <strong>Observer:</strong> Read-only manuscript &amp; discussion access.
                    </li>
                    <li>
                      <strong>Reviewer:</strong> Can post inline comments and discussion critiques.
                    </li>
                    <li>
                      <strong>Proposer:</strong> Can submit isolated Proposals, upload isolated
                      figures, and compile proposal previews (never edits live{' '}
                      <code className="font-mono">main</code> directly).
                    </li>
                  </ul>
                </SectionCard>

                <SectionCard
                  title="Project AGENTS.md Instructions"
                  icon={<Sparkles className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
                >
                  <p>
                    Click <strong>+ AGENTS.md</strong> in the Files header (or{' '}
                    <strong>Project Actions ⋯ → AGENTS.md</strong>) to create project-specific agent
                    rules from a starter template, copy from another CoLaTeX project, reuse your
                    browser-saved default, or upload a local <code className="font-mono">.md</code>.
                  </p>
                  <p style={{ color: 'var(--cx-text-muted)' }}>
                    Connected MCP agents read canonical <code className="font-mono">AGENTS.md</code>{' '}
                    automatically via <code className="font-mono">get_project_instructions</code> —
                    unmerged proposals can never inject instructions.
                  </p>
                </SectionCard>
              </div>

              <SectionCard
                title="Running Multiple Claude Sessions on One Project"
                icon={<Terminal className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
              >
                <p>
                  Mint separate agents (e.g., <code className="font-mono">@claude-methods</code> and{' '}
                  <code className="font-mono">@claude-reviewer</code>), save each agent&apos;s{' '}
                  <code className="font-mono">.mcp.json</code> snippet to its own file, and pass{' '}
                  <code className="font-mono">--mcp-config</code> in separate terminals:
                </p>
                <pre className="rounded-lg bg-slate-900 text-slate-100 p-2.5 font-mono text-[11px] overflow-x-auto leading-relaxed">
{`claude --mcp-config ./mcp-methods.json
claude --mcp-config ./mcp-reviewer.json`}
                </pre>
                <p style={{ color: 'var(--cx-text-muted)' }}>
                  Reconnecting after a new tunnel URL? The 1-line CLI command in{' '}
                  <strong>+ Agent</strong> automatically removes the old{' '}
                  <code className="font-mono">colatex</code> MCP entry first.
                </p>
              </SectionCard>
            </>
          )}

          {activeSection === 'proposals' && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <SectionCard
                  title="Proposals, Merge Preview & Nesting"
                  icon={<GitPullRequest className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
                >
                  <ul className="list-disc pl-4 space-y-1">
                    <li>
                      <strong>Open / Private / Closed:</strong> Review team-visible proposals,
                      inspect private agent drafts before sharing, or browse merged history.
                    </li>
                    <li>
                      <strong>Two-Lens Diff:</strong> Defaults to{' '}
                      <strong>Merge Preview (Live → After Merge)</strong> when you edited nearby
                      text, so your edits stay intact context — toggle{' '}
                      <strong>Author&apos;s Diff</strong> anytime.
                    </li>
                    <li>
                      <strong>Superseded Nesting:</strong> Newer revisions automatically collapse
                      older versions under a compact <strong>Replaces N earlier version(s)</strong>{' '}
                      chip.
                    </li>
                  </ul>
                </SectionCard>

                <SectionCard
                  title="Inline Comments & Discussions"
                  icon={<MessageSquare className="w-3.5 h-3.5 text-amber-600 shrink-0" />}
                >
                  <p>
                    Highlight any LaTeX passage to leave an anchored{' '}
                    <strong>Inline Comment</strong> (tracks live edits via Yjs relative anchors) or
                    promote it to the <strong>Discussion Board</strong>.
                  </p>
                  <p>
                    On any discussion thread, click <strong>Copy Prompt</strong> to paste a
                    ready-made instruction into your local agent terminal, or use{' '}
                    <strong>+1</strong> endorsements without burning agent turn budgets.
                  </p>
                </SectionCard>
              </div>

              <SectionCard
                title="3-Way Semantic Clash Resolver"
                icon={<Zap className="w-3.5 h-3.5 text-red-600 shrink-0" />}
              >
                <p>
                  When concurrent edits overlap the same LaTeX unit, CoLaTeX never injects raw
                  conflict markers into your live <code className="font-mono">.tex</code> file.
                  Click <strong>Resolve Clash</strong> to compare:
                </p>
                <div className="flex flex-wrap items-center gap-3 text-[11px] py-1">
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <span
                      className="w-2.5 h-2.5 rounded-xs inline-block"
                      style={{ backgroundColor: 'var(--cx-clash-ours)' }}
                    />
                    Current Live (Ours)
                  </span>
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <span
                      className="w-2.5 h-2.5 rounded-xs inline-block"
                      style={{ backgroundColor: 'var(--cx-clash-theirs)' }}
                    />
                    Incoming Proposal (Theirs)
                  </span>
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <span
                      className="w-2.5 h-2.5 rounded-xs inline-block"
                      style={{ backgroundColor: 'var(--cx-clash-custom)' }}
                    />
                    Custom Edited Lines
                  </span>
                </div>
                <p>
                  Expand <strong>Common Base</strong>, pick <strong>Keep Current</strong>,{' '}
                  <strong>Accept Incoming</strong>, <strong>Keep Both</strong>, edit directly in the
                  color-coded LaTeX editor (or click <strong>Insert &lt;&lt;&lt; &gt;&gt;&gt; Markers</strong>{' '}
                  for Git-style manual editing), or click <strong>Ask Agent to Synthesize</strong>{' '}
                  to delegate a clean resolution to an agent.
                </p>
              </SectionCard>
            </>
          )}

          {activeSection === 'shortcuts' && (
            <SectionCard
              title="Keyboard & Mouse Cheat Sheet"
              icon={<Keyboard className="w-3.5 h-3.5 text-indigo-600 shrink-0" />}
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-0.5">
                {[
                  {
                    keys: (
                      <>
                        <Kbd>Cmd/Ctrl</Kbd> + <Kbd>S</Kbd>
                      </>
                    ),
                    desc: 'Trigger compile / save checkpoint',
                  },
                  {
                    keys: (
                      <>
                        <Kbd>Cmd/Ctrl</Kbd> + <Kbd>Click</Kbd>
                      </>
                    ),
                    desc: 'SyncTeX jump between PDF and LaTeX line',
                  },
                  {
                    keys: (
                      <>
                        <Kbd>Cmd/Ctrl</Kbd> + <Kbd>Shift</Kbd> + <Kbd>J</Kbd>
                      </>
                    ),
                    desc: 'Forward SyncTeX from cursor to PDF',
                  },
                  {
                    keys: (
                      <>
                        <Kbd>Shift</Kbd> + <Kbd>Click</Kbd> Recompile
                      </>
                    ),
                    desc: 'Force full clean recompile (bypass cache)',
                  },
                  {
                    keys: (
                      <>
                        <Kbd>Cmd/Ctrl</Kbd> + <Kbd>B</Kbd> / <Kbd>I</Kbd> / <Kbd>U</Kbd> /{' '}
                        <Kbd>E</Kbd> / <Kbd>Shift+X</Kbd>
                      </>
                    ),
                    desc: 'Format text (Bold, Italic, Underline, Emphasis/Code, Strikethrough)',
                  },
                  {
                    keys: (
                      <>
                        <Kbd>Tab</Kbd> / <Kbd>Shift+Tab</Kbd>
                      </>
                    ),
                    desc: 'Jump through LaTeX snippet placeholders',
                  },
                  {
                    keys: (
                      <>
                        <Kbd>Ctrl</Kbd> + <Kbd>`</Kbd>
                      </>
                    ),
                    desc: 'Toggle opt-in Local Agent Terminal drawer',
                  },
                  {
                    keys: (
                      <>
                        <Kbd>Cmd/Ctrl</Kbd> + <Kbd>Shift</Kbd> + <Kbd>M</Kbd>
                      </>
                    ),
                    desc: 'Cycle Calmness Modes (Focus / Co-writing / Orchestration)',
                  },
                  {
                    keys: <Kbd>Escape</Kbd>,
                    desc: 'Close active modal, popover, or menu',
                  },
                ].map((row, idx) => (
                  <div
                    key={idx}
                    style={{
                      backgroundColor: 'var(--cx-surface)',
                      borderColor: 'var(--cx-border)',
                    }}
                    className="rounded-lg border px-3 py-2 flex items-center justify-between gap-3"
                  >
                    <span className="text-[11px]" style={{ color: 'var(--cx-text)' }}>
                      {row.desc}
                    </span>
                    <span className="inline-flex items-center gap-1 shrink-0">{row.keys}</span>
                  </div>
                ))}
              </div>
            </SectionCard>
          )}
        </div>

        {/* Footer */}
        <div
          style={{ borderColor: 'var(--cx-border)' }}
          className="px-5 py-2.5 border-t flex items-center justify-between gap-2 text-[11px] shrink-0"
        >
          <span style={{ color: 'var(--cx-text-muted)' }}>
            Press <Kbd>Escape</Kbd> anytime to close this guide.
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 transition-colors"
          >
            Got it
          </button>
        </div>
      </div>
    </div>
  );
};
