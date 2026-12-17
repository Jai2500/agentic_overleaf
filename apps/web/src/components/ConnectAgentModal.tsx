import React, { useState } from 'react';
import {
  X,
  Bot,
  Copy,
  Check,
  Terminal,
  Cpu,
  Globe,
  Shield,
  KeyRound,
  GitBranch,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import type { AgentCapability, Principal, RegisterAgentResponse } from '@colatex/shared';
import { useRegisterAgent } from '../api/queries';
import {
  AGENT_COLOR_SWATCHES,
  AGENT_EMOJI_PRESETS,
  AGENT_HARNESS_OPTIONS,
  DEFAULT_HARNESS_AVATAR_URLS,
  PrincipalBadge,
  getDefaultHarnessAvatarUrl,
  isDefaultHarnessAvatarUrl,
  type PrincipalWithAvatar,
} from './PrincipalBadge';
import { shellQuote } from '../utils/security';

interface ConnectAgentModalProps {
  projectId: string;
  projectName: string;
  open: boolean;
  onClose: () => void;
}

type HarnessTab = 'mcp' | 'cli' | 'rest';

/**
 * Builds a 1-line read-only `git clone` command using HTTP Basic Auth
 * (`colatex:<token>@<host>`) for live canonical manuscript & figure sync.
 */
export function buildGitCloneCommand(
  origin: string,
  projectId: string,
  token: string,
): string {
  const trimmedOrigin = origin.trim() || 'http://127.0.0.1:8443';
  const safeProjectId = encodeURIComponent(projectId.trim());
  const safeToken = encodeURIComponent(token.trim());
  let cloneUrl: string;
  try {
    const parsed = new URL(trimmedOrigin);
    cloneUrl = `${parsed.protocol}//colatex:${safeToken}@${parsed.host}/git/${safeProjectId}.git`;
  } catch {
    const normalized = trimmedOrigin.replace(/\/+$/, '');
    const match = /^(https?:)\/\/(.+)$/i.exec(normalized);
    if (match) {
      cloneUrl = `${match[1]}//colatex:${safeToken}@${match[2]}/git/${safeProjectId}.git`;
    } else {
      cloneUrl = `http://colatex:${safeToken}@${normalized}/git/${safeProjectId}.git`;
    }
  }
  return `git clone ${shellQuote(cloneUrl)}`;
}

export type McpCliHarness = 'claude-code' | 'antigravity' | 'codex';

export function buildClaudeCodeMcpCommand(
  origin: string,
  projectId: string,
  token: string,
): string {
  const mcpUrl = `${origin}/mcp?project=${encodeURIComponent(projectId)}`;
  return `claude mcp remove colatex 2>/dev/null || true; claude mcp add --transport http colatex ${shellQuote(mcpUrl)} --header ${shellQuote(`Authorization: Bearer ${token}`)}`;
}

export function buildAntigravityMcpCommand(
  origin: string,
  projectId: string,
  token: string,
): string {
  const mcpUrl = `${origin}/mcp?project=${encodeURIComponent(projectId)}`;
  return `agy mcp add --type http --header ${shellQuote(`Authorization: Bearer ${token}`)} colatex ${shellQuote(mcpUrl)}`;
}

export function buildCodexMcpCommand(
  origin: string,
  projectId: string,
  token: string,
): string {
  const mcpUrl = `${origin}/mcp?project=${encodeURIComponent(projectId)}`;
  return `export COLATEX_AGENT_TOKEN=${shellQuote(token)}; codex mcp remove colatex 2>/dev/null || true; codex mcp add colatex --url ${shellQuote(mcpUrl)} --bearer-token-env-var COLATEX_AGENT_TOKEN`;
}

export function normalizeMcpCliHarness(harnessHint?: string | null): McpCliHarness {
  const normalized = (harnessHint ?? '').trim().toLowerCase();
  if (normalized === 'antigravity' || normalized === 'agy') return 'antigravity';
  if (normalized === 'codex') return 'codex';
  return 'claude-code';
}

export function getHarnessMcpCliConfig(
  harnessHint: string | null | undefined,
  origin: string,
  projectId: string,
  token: string,
): { id: McpCliHarness; label: string; command: string } {
  const id = normalizeMcpCliHarness(harnessHint);
  if (id === 'antigravity') {
    return {
      id,
      label: 'Antigravity (agy) 1-Line CLI Setup',
      command: buildAntigravityMcpCommand(origin, projectId, token),
    };
  }
  if (id === 'codex') {
    return {
      id,
      label: 'Codex CLI 1-Line Setup',
      command: buildCodexMcpCommand(origin, projectId, token),
    };
  }
  return {
    id: 'claude-code',
    label: 'Claude Code 1-Line CLI Setup',
    command: buildClaudeCodeMcpCommand(origin, projectId, token),
  };
}

const MCP_CLI_HARNESS_PILLS: ReadonlyArray<{ id: McpCliHarness; label: string }> = [
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'antigravity', label: 'Antigravity (agy)' },
  { id: 'codex', label: 'Codex CLI' },
];

export const ConnectAgentModal: React.FC<ConnectAgentModalProps> = ({
  projectId,
  projectName,
  open,
  onClose,
}) => {
  const registerAgent = useRegisterAgent(projectId);

  const [displayName, setDisplayName] = useState('Claude Co-Author');
  const [handle, setHandle] = useState('claude-co-author');
  const [handleCustomized, setHandleCustomized] = useState(false);
  const [roleTag, setRoleTag] = useState('');
  const [capability, setCapability] = useState<AgentCapability>('proposer');
  const [harnessHint, setHarnessHint] = useState('claude-code');
  const [cliSnippetHarness, setCliSnippetHarness] = useState<McpCliHarness>('claude-code');
  const [avatarColor, setAvatarColor] = useState<string>(AGENT_COLOR_SWATCHES[0].hex);
  const [avatarUrl, setAvatarUrl] = useState<string>(DEFAULT_HARNESS_AVATAR_URLS['claude-code']);
  const [customImageDraft, setCustomImageDraft] = useState<string>('');
  const [allowPaths, setAllowPaths] = useState('**');
  const [denyPaths, setDenyPaths] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [previewSetup, setPreviewSetup] = useState(false);
  const [activeTab, setActiveTab] = useState<HarnessTab>('mcp');
  const [minted, setMinted] = useState<RegisterAgentResponse | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const defaultBrandUrl = getDefaultHarnessAvatarUrl(harnessHint);

  const handleHarnessChange = (nextHarness: string) => {
    setHarnessHint(nextHarness);
    if (
      nextHarness === 'claude-code' ||
      nextHarness === 'antigravity' ||
      nextHarness === 'codex'
    ) {
      setCliSnippetHarness(nextHarness);
    }
    const trimmed = avatarUrl.trim();
    if (!trimmed || trimmed === 'emoji:🤖' || isDefaultHarnessAvatarUrl(trimmed)) {
      setAvatarUrl(getDefaultHarnessAvatarUrl(nextHarness) ?? 'emoji:🤖');
      setCustomImageDraft('');
    }
  };
  const previewOwner: Principal = {
    id: 'preview_owner',
    kind: 'human',
    handle: 'you',
    display_name: 'You',
    avatar_color: '#4F46E5',
    owner_user_id: null,
    role_tag: null,
    capability: null,
    status: 'active',
    created_at: '',
  };
  const previewAgent: PrincipalWithAvatar = {
    id: 'preview_agent',
    kind: 'agent',
    handle: handle.trim() || 'agent',
    display_name: displayName.trim() || 'Your Agent',
    avatar_color: avatarColor,
    avatar_url: avatarUrl.trim() || null,
    owner_user_id: 'preview_owner',
    capability,
    role_tag: roleTag.trim() || null,
    harness_hint: harnessHint || null,
    status: 'active',
    created_at: '',
  };
  const previewPrincipalsById = new Map<string, Principal>([['preview_owner', previewOwner]]);

  const origin =
    typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8443';
  const tokenDisplay = minted?.agent_token ?? 'colatex_agt_<MINT_TOKEN_ABOVE>';

  const encodedProjectId = encodeURIComponent(projectId);
  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        colatex: {
          type: 'http',
          url: `${origin}/mcp?project=${encodedProjectId}`,
          headers: {
            Authorization: `Bearer ${tokenDisplay}`,
          },
        },
      },
    },
    null,
    2,
  );

  const activeCliConfig = getHarnessMcpCliConfig(
    cliSnippetHarness,
    origin,
    projectId,
    tokenDisplay,
  );
  const cliCmd = activeCliConfig.command;

  const mcpStdioCmd = `npm run colatex -- mcp-stdio --hub ${shellQuote(origin)} --project ${shellQuote(projectId)} --token ${shellQuote(tokenDisplay)}`;

  const gitCloneCmd = buildGitCloneCommand(origin, projectId, tokenDisplay);

  const cliWorktreeCmd = `npm run colatex -- workspace open --hub ${shellQuote(origin)} --project ${shellQuote(projectId)} --token ${shellQuote(tokenDisplay)} --dir ./colatex-work\ncd ./colatex-work\n# Launch any agent (claude, codex, opencode, aider) — .colatex/HARNESS.md, CLAUDE.md, and .mcp.json are ready (project AGENTS.md is tracked & versioned)!`;

  const restSnippet = `# Subscribe to live events (SSE)\ncurl -N -H ${shellQuote(`Authorization: Bearer ${tokenDisplay}`)} \\\n  ${shellQuote(`${origin}/api/v1/projects/${encodedProjectId}/events/sse`)}\n\n# Submit an isolated Proposal (REST)\ncurl -X POST -H ${shellQuote(`Authorization: Bearer ${tokenDisplay}`)} \\\n  -H 'Content-Type: application/json' \\\n  -d '{"title":"Clarify Eq. 1","rationale":"Define variable N explicitly","edits":[{"path":"main.tex","hunks":[{"start_line":10,"end_line":10,"expected_text":"...","replacement_text":"..."}]}]}' \\\n  ${shellQuote(`${origin}/api/v1/projects/${encodedProjectId}/proposals`)}`;

  const handleMint = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await registerAgent.mutateAsync({
        handle: handle.trim(),
        display_name: displayName.trim(),
        role_tag: roleTag.trim() || capability,
        capability,
        harness_hint: harnessHint || null,
        avatar_color: avatarColor,
        avatar_url: avatarUrl.trim() || null,
        scope: {
          allow_paths: allowPaths
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          deny_paths: denyPaths
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        },
      });
      setMinted(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to register agent');
    }
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // ignore
    }
  };

  const showSetupCommands = Boolean(minted) || previewSetup;

  return (
    <div className="fixed inset-0 z-50 bg-black/55 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl border border-gray-200 shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-gray-200 gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <div
              className="w-7 h-7 rounded-lg border flex items-center justify-center shrink-0"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--cx-accent) 14%, var(--cx-surface))',
                borderColor: 'color-mix(in srgb, var(--cx-accent) 38%, var(--cx-border))',
              }}
            >
              <Bot className="w-4 h-4 text-indigo-600" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-gray-900 truncate">
                Connect an External Agent to &ldquo;{projectName}&rdquo;
              </h2>
              <p className="text-[11px] text-gray-500">
                Harness-agnostic: works with Claude Code, Antigravity, Codex, OpenCode, Aider, or custom scripts.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <div
              style={{
                backgroundColor: 'var(--cx-surface-subtle)',
                borderColor: 'var(--cx-border)',
              }}
              className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-lg border"
              title="Live attribution badge preview"
            >
              <PrincipalBadge
                principal={previewAgent}
                principalsById={previewPrincipalsById}
                size="xs"
                showRole={Boolean(roleTag.trim())}
              />
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-1 rounded-md text-gray-400 hover:text-gray-700 hover:bg-gray-100"
              aria-label="Close connect agent modal"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {/* Step 1: Identity & Permissions */}
          <form onSubmit={(e) => void handleMint(e)} className="space-y-4">
            {/* Primary Row: Agent Name + Tool / Harness */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-medium text-gray-700 mb-1">
                  Agent Name
                </label>
                <input
                  value={displayName}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    setDisplayName(nextName);
                    if (!handleCustomized) {
                      setHandle(
                        nextName
                          .toLowerCase()
                          .replace(/[^a-z0-9._-]+/g, '-')
                          .replace(/^-+|-+$/g, ''),
                      );
                    }
                  }}
                  required
                  className="w-full rounded-lg border border-gray-300 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-gray-700 mb-1">
                  Tool / Harness
                </label>
                <select
                  value={harnessHint}
                  onChange={(e) => handleHarnessChange(e.target.value)}
                  className="w-full rounded-lg border border-gray-300 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  {AGENT_HARNESS_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Permissions */}
            <div className="space-y-1.5">
              <span className="block text-[11px] font-medium text-gray-700">Permissions</span>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {(
                  [
                    {
                      cap: 'observer' as const,
                      title: 'Observer',
                      desc: 'Read-only access to manuscript & diagnostics',
                    },
                    {
                      cap: 'reviewer' as const,
                      title: 'Reviewer',
                      desc: 'Read + inline comments + Discussion Board',
                    },
                    {
                      cap: 'proposer' as const,
                      title: 'Proposer (Recommended)',
                      desc: 'Isolated Git-backed Proposals; never edits live text',
                    },
                  ] as const
                ).map((opt) => {
                  const selected = capability === opt.cap;
                  return (
                    <label
                      key={opt.cap}
                      style={
                        selected
                          ? {
                              backgroundColor:
                                'color-mix(in srgb, var(--cx-accent) 14%, var(--cx-surface))',
                              borderColor: 'var(--cx-accent)',
                              color: 'var(--cx-text)',
                            }
                          : {
                              backgroundColor: 'var(--cx-surface)',
                              borderColor: 'var(--cx-border-strong)',
                              color: 'var(--cx-text)',
                            }
                      }
                      className="p-2.5 rounded-lg border cursor-pointer transition-colors"
                    >
                      <div className="flex items-center gap-1.5">
                        <input
                          type="radio"
                          name="capability"
                          checked={selected}
                          onChange={() => setCapability(opt.cap)}
                          className="text-indigo-600"
                        />
                        <span
                          className="text-xs font-semibold"
                          style={{ color: 'var(--cx-text)' }}
                        >
                          {opt.title}
                        </span>
                      </div>
                      <p
                        className="text-[11px] mt-1 leading-snug"
                        style={{ color: 'var(--cx-text-secondary)' }}
                      >
                        {opt.desc}
                      </p>
                    </label>
                  );
                })}
              </div>
            </div>

            {/* Collapsible Advanced Options */}
            <div
              style={{
                borderColor: 'var(--cx-border)',
                backgroundColor: advancedOpen ? 'var(--cx-surface-subtle)' : 'transparent',
              }}
              className="rounded-xl border overflow-hidden"
            >
              <button
                type="button"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
                className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left text-[11px] font-medium text-gray-600 hover:text-gray-900 hover:bg-gray-50 transition-colors"
              >
                <span className="inline-flex items-center gap-1.5">
                  {advancedOpen ? (
                    <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>Advanced options</span>
                  <span className="text-[10.5px] font-normal text-gray-400">
                    — Customize @handle, icon, label &amp; file scope
                  </span>
                </span>
                <span className="font-mono text-[10px] text-gray-400 shrink-0">
                  @{handle.trim() || 'agent'}
                </span>
              </button>

              {advancedOpen && (
                <div className="px-3 pb-3 pt-2 space-y-3 border-t border-gray-200">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium text-gray-700 mb-1">
                        @Handle
                      </label>
                      <input
                        value={handle}
                        onChange={(e) => {
                          setHandleCustomized(true);
                          setHandle(e.target.value);
                        }}
                        required
                        className="w-full rounded-lg border border-gray-300 bg-[var(--cx-surface)] text-[var(--cx-text)] px-2.5 py-1.5 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-gray-700 mb-1">
                        Custom label <span className="font-normal text-gray-400">(optional, cosmetic only)</span>
                      </label>
                      <input
                        value={roleTag}
                        onChange={(e) => setRoleTag(e.target.value)}
                        placeholder="e.g., copyeditor, citation-checker"
                        className="w-full rounded-lg border border-gray-300 bg-[var(--cx-surface)] text-[var(--cx-text)] placeholder:text-[var(--cx-text-muted)] px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                  </div>

                  {/* Appearance: Color Swatches + Badge Icon/Emoji + Custom Image URL */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-start">
                    <div className="space-y-1">
                      <span className="block text-[10px] font-medium text-gray-500">Avatar Color</span>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {AGENT_COLOR_SWATCHES.map((swatch) => {
                          const active = avatarColor.toLowerCase() === swatch.hex.toLowerCase();
                          return (
                            <button
                              key={swatch.hex}
                              type="button"
                              onClick={() => setAvatarColor(swatch.hex)}
                              title={`${swatch.label} (${swatch.hex})`}
                              aria-label={`Select ${swatch.label} avatar color`}
                              aria-pressed={active}
                              style={{ backgroundColor: swatch.hex }}
                              className={`w-5 h-5 rounded-md transition-transform ${
                                active
                                  ? 'ring-2 ring-offset-1 ring-gray-900 scale-110'
                                  : 'opacity-80 hover:opacity-100 hover:scale-105'
                              }`}
                            />
                          );
                        })}
                      </div>
                    </div>

                    <div className="space-y-1">
                      <span className="block text-[10px] font-medium text-gray-500">Badge Icon / Emoji</span>
                      <div className="flex items-center gap-1 flex-wrap">
                        {defaultBrandUrl && (
                          <button
                            type="button"
                            onClick={() => {
                              setAvatarUrl(defaultBrandUrl);
                              setCustomImageDraft('');
                            }}
                            title="Use official harness brand icon"
                            aria-label="Use harness brand icon"
                            aria-pressed={avatarUrl.trim() === defaultBrandUrl}
                            style={
                              avatarUrl.trim() === defaultBrandUrl
                                ? {
                                    borderColor: avatarColor,
                                    backgroundColor: 'rgba(255, 255, 255, 0.96)',
                                    boxShadow: `0 0 0 1px ${avatarColor}`,
                                  }
                                : {
                                    borderColor: 'var(--cx-border)',
                                    backgroundColor: 'rgba(255, 255, 255, 0.96)',
                                  }
                            }
                            className="w-6 h-6 rounded-md border p-0.5 flex items-center justify-center transition-colors shrink-0"
                          >
                            <img
                              src={defaultBrandUrl}
                              alt="Brand icon"
                              className="w-full h-full object-contain"
                            />
                          </button>
                        )}
                        {AGENT_EMOJI_PRESETS.map((emoji) => {
                          const token = `emoji:${emoji}`;
                          const active = avatarUrl.trim() === token;
                          return (
                            <button
                              key={emoji}
                              type="button"
                              onClick={() => {
                                setAvatarUrl(token);
                                setCustomImageDraft('');
                              }}
                              aria-label={`Use ${emoji} avatar`}
                              aria-pressed={active}
                              style={
                                active
                                  ? {
                                      borderColor: avatarColor,
                                      backgroundColor: `color-mix(in srgb, ${avatarColor} 16%, var(--cx-surface))`,
                                    }
                                  : {
                                      borderColor: 'var(--cx-border)',
                                      backgroundColor: 'var(--cx-surface)',
                                    }
                              }
                              className="w-6 h-6 rounded-md border text-xs flex items-center justify-center transition-colors"
                            >
                              {emoji}
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          onClick={() => {
                            setAvatarUrl('');
                            setCustomImageDraft('');
                          }}
                          title="Use default harness glyph"
                          style={
                            !avatarUrl.trim()
                              ? {
                                  borderColor: avatarColor,
                                  backgroundColor: `color-mix(in srgb, ${avatarColor} 16%, var(--cx-surface))`,
                                  color: avatarColor,
                                }
                              : {
                                  borderColor: 'var(--cx-border)',
                                  backgroundColor: 'var(--cx-surface)',
                                }
                          }
                          className="px-1.5 h-6 rounded-md border text-[10px] font-medium text-gray-600"
                        >
                          Glyph
                        </button>
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label className="block text-[10px] font-medium text-gray-500">
                        Custom Image URL <span className="opacity-70">(optional)</span>
                      </label>
                      <input
                        value={customImageDraft}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setCustomImageDraft(nextVal);
                          setAvatarUrl(nextVal.trim() || defaultBrandUrl || '');
                        }}
                        placeholder="https://... or data:image/..."
                        className="w-full rounded-md border border-gray-300 bg-[var(--cx-surface)] text-[var(--cx-text)] placeholder:text-[var(--cx-text-muted)] px-2 py-1 text-[11px] font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                  </div>

                  {/* File Path Scope */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium text-gray-700 mb-1">
                        Allowed Paths (glob, comma-sep)
                      </label>
                      <input
                        value={allowPaths}
                        onChange={(e) => setAllowPaths(e.target.value)}
                        className="w-full rounded-lg border border-gray-300 bg-[var(--cx-surface)] text-[var(--cx-text)] px-2.5 py-1.5 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-gray-700 mb-1">
                        Denied Paths
                      </label>
                      <input
                        value={denyPaths}
                        onChange={(e) => setDenyPaths(e.target.value)}
                        placeholder="Optional, e.g. figures/**, refs.bib"
                        className="w-full rounded-lg border border-gray-300 bg-[var(--cx-surface)] text-[var(--cx-text)] placeholder:text-[var(--cx-text-muted)] px-2.5 py-1.5 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div
              className="flex flex-wrap items-center justify-between gap-3 border rounded-lg px-3 py-2 text-[11px]"
              style={{
                backgroundColor: 'var(--cx-surface-subtle)',
                borderColor: 'var(--cx-border-strong)',
                color: 'var(--cx-text-secondary)',
              }}
            >
              <span className="inline-flex items-center gap-1.5 min-w-0 flex-1">
                <Shield className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                <span>
                  Guardrails active: mandatory rationale, max 5 open proposals, max 6 turns/thread, no direct merge.
                </span>
              </span>
              <button
                type="submit"
                disabled={registerAgent.isPending}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 disabled:opacity-50 shrink-0"
              >
                <KeyRound className="w-3.5 h-3.5" />
                {registerAgent.isPending ? 'Minting...' : minted ? 'Mint Another Token' : 'Generate Scoped Token'}
              </button>
            </div>

            {error && (
              <div
                className="rounded-lg border px-3 py-2 text-xs"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--clash-accent) 14%, var(--cx-surface))',
                  borderColor: 'color-mix(in srgb, var(--clash-accent) 45%, var(--cx-border))',
                  color: 'var(--cx-text)',
                }}
              >
                {error}
              </div>
            )}

            {minted && (
              <div
                className="rounded-lg border px-3 py-2 text-xs flex items-center justify-between gap-2"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--success-accent) 14%, var(--cx-surface))',
                  borderColor: 'color-mix(in srgb, var(--success-accent) 45%, var(--cx-border))',
                  color: 'var(--cx-text)',
                }}
              >
                <div className="truncate">
                  <span className="font-semibold">Token minted (shown once): </span>
                  <code className="font-mono">{minted.agent_token}</code>
                </div>
                <button
                  type="button"
                  onClick={() => void copyText('token', minted.agent_token)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-700 text-white text-[11px] shrink-0"
                >
                  {copiedKey === 'token' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  {copiedKey === 'token' ? 'Copied' : 'Copy Token'}
                </button>
              </div>
            )}
          </form>

          {/* Step 2: 3-Tab Harness Connection Config (shown after minting, or on preview toggle) */}
          {!showSetupCommands ? (
            <div
              style={{
                backgroundColor: 'var(--cx-surface-subtle)',
                borderColor: 'var(--cx-border)',
                color: 'var(--cx-text-secondary)',
              }}
              className="rounded-xl border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
            >
              <span>
                After creating the agent, copy-paste setup commands for MCP, Git, CLI, and REST will appear here.
              </span>
              <button
                type="button"
                onClick={() => setPreviewSetup(true)}
                className="text-[11px] font-medium text-indigo-700 hover:underline whitespace-nowrap shrink-0"
              >
                Preview setup commands
              </button>
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2 border-b border-gray-200">
                <div className="flex items-center gap-1">
                  {(
                    [
                      { id: 'mcp' as const, label: 'MCP Streamable HTTP / stdio', icon: Cpu },
                      { id: 'cli' as const, label: 'Local CLI Git Worktree', icon: Terminal },
                      { id: 'rest' as const, label: 'REST + SSE API', icon: Globe },
                    ] as const
                  ).map((tab) => {
                    const Icon = tab.icon;
                    const active = activeTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setActiveTab(tab.id)}
                        className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition-colors ${
                          active
                            ? 'border-indigo-600 text-indigo-700'
                            : 'border-transparent text-gray-500 hover:text-gray-800'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                        {tab.label}
                      </button>
                    );
                  })}
                </div>
                {!minted && (
                  <button
                    type="button"
                    onClick={() => setPreviewSetup(false)}
                    className="text-[11px] text-gray-500 hover:text-gray-800 px-2 py-1 shrink-0"
                  >
                    Hide preview
                  </button>
                )}
              </div>

            {activeTab === 'mcp' && (
              <div className="space-y-3">
                <div
                  className="rounded-lg border px-3 py-2 text-[11px] leading-relaxed"
                  style={{
                    backgroundColor:
                      'color-mix(in srgb, var(--success-accent) 12%, var(--cx-surface-subtle))',
                    borderColor:
                      'color-mix(in srgb, var(--success-accent) 42%, var(--cx-border))',
                    borderLeftWidth: '3px',
                    borderLeftColor: 'var(--success-accent)',
                    color: 'var(--cx-text)',
                  }}
                >
                  <strong>Zero-Install Full Parity (No local CLI or daemon required):</strong>{' '}
                  Streamable HTTP MCP agents can read manuscripts, submit isolated Proposals, upload
                  isolated figures via <code className="font-mono font-semibold">upload_proposed_asset</code>,
                  compile &amp; verify proposals directly on the Hub via{' '}
                  <code className="font-mono font-semibold">compile_proposal</code>, and participate in
                  Discussions from anywhere.
                </div>
                <div className="relative rounded-xl bg-slate-900 text-slate-100 p-3 font-mono text-[11px] space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400 font-sans">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-slate-200">{activeCliConfig.label}</span>
                      <div
                        className="inline-flex items-center rounded-md bg-slate-800 p-0.5 border border-slate-700"
                        role="group"
                        aria-label="Select MCP CLI harness"
                      >
                        {MCP_CLI_HARNESS_PILLS.map((pill) => {
                          const active = cliSnippetHarness === pill.id;
                          return (
                            <button
                              key={pill.id}
                              type="button"
                              onClick={() => setCliSnippetHarness(pill.id)}
                              className={`px-1.5 py-0.5 rounded text-[10px] font-medium transition-colors ${
                                active
                                  ? 'bg-indigo-600 text-white'
                                  : 'text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              {pill.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void copyText('mcp-cli', cliCmd)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-white shrink-0"
                    >
                      {copiedKey === 'mcp-cli' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      {copiedKey === 'mcp-cli' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <div className="break-all leading-relaxed">{cliCmd}</div>
                </div>

                <div className="relative rounded-xl bg-slate-900 text-slate-100 p-3.5 font-mono text-[11px]">
                  <div className="flex items-center justify-between mb-1.5 text-[10px] text-slate-400 font-sans">
                    <span>.mcp.json — Claude Code / Antigravity / Cursor / Codex / OpenCode</span>
                    <button
                      type="button"
                      onClick={() => void copyText('mcp-json', mcpJson)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-white"
                    >
                      {copiedKey === 'mcp-json' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      {copiedKey === 'mcp-json' ? 'Copied' : 'Copy JSON'}
                    </button>
                  </div>
                  <pre className="overflow-x-auto leading-relaxed">{mcpJson}</pre>
                </div>

                <div
                  className="rounded-xl border p-3 space-y-2"
                  style={{
                    backgroundColor: 'var(--cx-surface-subtle)',
                    borderColor: 'var(--cx-border-strong)',
                    color: 'var(--cx-text)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div
                      className="flex items-center gap-1.5 text-[11px] font-semibold"
                      style={{ color: 'var(--cx-text)' }}
                    >
                      <GitBranch className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                      <span>
                        Want a local read-only copy of all <code className="font-mono">.tex</code> files &amp; figures?
                      </span>
                    </div>
                    <span
                      className="text-[10px] font-mono shrink-0"
                      style={{ color: 'var(--cx-text-muted)' }}
                    >
                      git clone (Read-Only Live Sync)
                    </span>
                  </div>
                  <div className="relative rounded-lg bg-slate-900 text-slate-100 p-2.5 font-mono text-[11px]">
                    <div className="flex items-center justify-between mb-1 text-[10px] text-slate-400 font-sans">
                      <span>Read-Only Git Smart HTTP</span>
                      <button
                        type="button"
                        onClick={() => void copyText('git-clone-mcp', gitCloneCmd)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-white"
                      >
                        {copiedKey === 'git-clone-mcp' ? (
                          <Check className="w-3 h-3 text-emerald-400" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                        {copiedKey === 'git-clone-mcp' ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <div className="break-all leading-relaxed">{gitCloneCmd}</div>
                  </div>
                  <p
                    className="text-[11px] leading-snug"
                    style={{ color: 'var(--cx-text-secondary)' }}
                  >
                    Run <code className="font-mono font-semibold" style={{ color: 'var(--cx-text)' }}>git pull</code> anytime to fetch the
                    latest live canonical edits &amp; figures. Direct <code className="font-mono" style={{ color: 'var(--cx-text)' }}>git push</code>{' '}
                    to <code className="font-mono" style={{ color: 'var(--cx-text)' }}>main</code> is disabled — push to{' '}
                    <code className="font-mono font-semibold" style={{ color: 'var(--cx-text)' }}>HEAD:refs/for/proposal</code> (or submit via MCP) to send edits &amp; figures back safely as isolated Proposals.
                  </p>
                </div>

                <div className="relative rounded-xl bg-slate-900 text-slate-100 p-3 font-mono text-[11px]">
                  <div className="flex items-center justify-between mb-1 text-[10px] text-slate-400 font-sans">
                    <span>Legacy stdio MCP Bridge</span>
                    <button
                      type="button"
                      onClick={() => void copyText('mcp-stdio', mcpStdioCmd)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-white"
                    >
                      {copiedKey === 'mcp-stdio' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      {copiedKey === 'mcp-stdio' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <div className="break-all">{mcpStdioCmd}</div>
                </div>
              </div>
            )}

            {activeTab === 'cli' && (
              <div className="space-y-2.5">
                <div
                  className="rounded-lg border px-3 py-2 text-[11px] leading-relaxed"
                  style={{
                    backgroundColor:
                      'color-mix(in srgb, var(--cx-accent) 12%, var(--cx-surface-subtle))',
                    borderColor:
                      'color-mix(in srgb, var(--cx-accent) 42%, var(--cx-border))',
                    borderLeftWidth: '3px',
                    borderLeftColor: 'var(--cx-accent)',
                    color: 'var(--cx-text)',
                  }}
                >
                  Auto-generates <code className="font-mono font-semibold">.colatex/HARNESS.md</code>,{' '}
                  <code className="font-mono font-semibold">CLAUDE.md</code>, and{' '}
                  <code className="font-mono font-semibold">.mcp.json</code> inside{' '}
                  <code className="font-mono">./colatex-work</code> (while keeping your project&apos;s{' '}
                  <code className="font-mono font-semibold">AGENTS.md</code> synced &amp; versioned) — simply{' '}
                  <code className="font-mono">cd ./colatex-work</code> and launch{' '}
                  <code className="font-mono">claude</code>, <code className="font-mono">codex</code>,{' '}
                  <code className="font-mono">opencode</code>, or <code className="font-mono">aider</code>.
                  The agent can inspect diagnostics/comments and publish isolated proposals completely by itself.
                </div>
                <div className="relative rounded-xl bg-slate-900 text-slate-100 p-3.5 font-mono text-[11px]">
                  <div className="flex items-center justify-between mb-1.5 text-[10px] text-slate-400 font-sans">
                    <span>Adapter B: Self-Driving Isolated Worktree + .colatex/ Sidecars</span>
                    <button
                      type="button"
                      onClick={() => void copyText('cli', cliWorktreeCmd)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-white"
                    >
                      {copiedKey === 'cli' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      {copiedKey === 'cli' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <pre className="overflow-x-auto whitespace-pre-wrap leading-relaxed">
                    {cliWorktreeCmd}
                  </pre>
                </div>

                <div className="relative rounded-xl bg-slate-900 text-slate-100 p-3.5 font-mono text-[11px] space-y-1.5">
                  <div className="flex items-center justify-between text-[10px] text-slate-400 font-sans">
                    <span className="inline-flex items-center gap-1.5">
                      <GitBranch className="w-3 h-3 text-indigo-400" />
                      Zero-CLI Option: git clone (Read-Only Live Sync)
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyText('git-clone-cli', gitCloneCmd)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-white"
                    >
                      {copiedKey === 'git-clone-cli' ? (
                        <Check className="w-3 h-3 text-emerald-400" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                      {copiedKey === 'git-clone-cli' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <div className="break-all leading-relaxed">{gitCloneCmd}</div>
                  <p className="text-[10.5px] text-slate-400 font-sans leading-snug pt-0.5">
                    <code className="font-mono text-slate-200">git pull</code> always syncs the latest live
                    canonical edits &amp; binary figures; submit edits back safely as Proposals via MCP (
                    <code className="font-mono text-slate-200">create_proposal</code>) or{' '}
                    <code className="font-mono text-slate-200">colatex propose</code>.
                  </p>
                </div>
              </div>
            )}

            {activeTab === 'rest' && (
              <div className="relative rounded-xl bg-slate-900 text-slate-100 p-3.5 font-mono text-[11px]">
                <div className="flex items-center justify-between mb-1.5 text-[10px] text-slate-400 font-sans">
                  <span>Adapter C: Open HTTP REST + Resumable SSE Event Stream</span>
                  <button
                    type="button"
                    onClick={() => void copyText('rest', restSnippet)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-white"
                  >
                    {copiedKey === 'rest' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                    {copiedKey === 'rest' ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <pre className="overflow-x-auto whitespace-pre-wrap leading-relaxed">
                  {restSnippet}
                </pre>
              </div>
            )}
          </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-gray-200 bg-gray-50 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg bg-gray-900 text-white text-xs font-medium hover:bg-gray-800"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
