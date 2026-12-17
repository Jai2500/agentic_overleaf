import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  Check,
  Copy,
  FileText,
  FolderGit2,
  Loader2,
  Save,
  Sparkles,
  Trash2,
  Upload,
  X,
  AlertTriangle,
  ExternalLink,
} from 'lucide-react';
import type { DocumentFile } from '@colatex/shared';
import { apiClient, type AgentsMdSource } from '../api/client';
import { useCreateFile } from '../api/queries';
import type { ProjectYjsManager } from '../stores/yjsManager';
import { useWorkspaceStore } from '../stores/workspaceStore';

import {
  DEFAULT_AGENTS_MD_STORAGE_KEY,
  MAX_AGENTS_MD_BYTES,
  readSavedDefaultAgentsMd,
  writeSavedDefaultAgentsMd,
  clearSavedDefaultAgentsMd,
} from '../utils/agentsMdStorage';

export {
  DEFAULT_AGENTS_MD_STORAGE_KEY,
  MAX_AGENTS_MD_BYTES,
  readSavedDefaultAgentsMd,
  writeSavedDefaultAgentsMd,
  clearSavedDefaultAgentsMd,
};

export function validateAgentsMdBytes(
  bytes: Uint8Array,
): { ok: true; text: string } | { ok: false; error: string } {
  if (bytes.byteLength > MAX_AGENTS_MD_BYTES) {
    return {
      ok: false,
      error: `File exceeds the ${Math.round(MAX_AGENTS_MD_BYTES / 1024)} KB limit for AGENTS.md.`,
    };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, error: 'Selected file is not valid UTF-8 text.' };
  }
  if (text.includes('\0')) {
    return { ok: false, error: 'Binary or NUL-byte content is not allowed in AGENTS.md.' };
  }
  return { ok: true, text };
}

export const STARTER_AGENTS_MD_TEMPLATE = `# AGENTS.md — CoLaTeX Project Instructions

Follow these project rules before proposing edits to this manuscript.

## Notation & Math Conventions
- Use consistent macros defined in the preamble (do not redefine existing commands or introduce conflicting symbols).
- Keep equations numbered only when referenced via \`\\eqref{...}\` or \`\\ref{...}\`; use \`align*\` for unnumbered derivations.
- Use \`\\mathbf{x}\` for vectors, \`\\mathbf{X}\` for matrices, and \`\\mathcal{D}\` for datasets unless a section specifies otherwise.

## Citation & Claim Discipline
- Cite only keys that exist in the project's \`.bib\` files — never invent or guess citation keys.
- Ground every quantitative claim, baseline number, or ablation result in provided experimental data; flag missing numbers as \`% TODO:\` rather than fabricating them.
- Preserve existing \`\\label{...}\` identifiers so cross-references and external links never break.

## Proposal Hygiene
- Keep each proposal focused on one logical section or task with a concise, clear \`rationale\`.
- Always fetch the latest canonical revision before editing, and verify syntax/references before submitting.
- Never paste raw Git conflict markers (\`<<<<<<<\`, \`=======\`, \`>>>>>>>\`) into any \`.tex\` or \`.bib\` file.

## Protected Sections
- Do not modify author lists, affiliations, funding acknowledgements, or camera-ready formatting packages without an explicit request.
- Keep figure files under \`figures/\` untouched unless specifically asked to regenerate or replace a figure.
`;

type AgentsMdTab = 'template' | 'projects' | 'default' | 'upload';

interface AgentsMdModalProps {
  projectId: string;
  projectName: string;
  files: DocumentFile[];
  yjsManager: ProjectYjsManager | null;
  canEdit?: boolean;
  open: boolean;
  onClose: () => void;
}

export const AgentsMdModal: React.FC<AgentsMdModalProps> = ({
  projectId,
  projectName,
  files,
  yjsManager,
  canEdit = false,
  open,
  onClose,
}) => {
  const openFile = useWorkspaceStore((s) => s.openFile);
  const createFile = useCreateFile(projectId);

  const existingAgentsFile = useMemo(
    () => files.find((f) => !f.deleted_at && f.path === 'AGENTS.md') ?? null,
    [files],
  );

  const [activeTab, setActiveTab] = useState<AgentsMdTab>('template');
  const [templateText, setTemplateText] = useState<string>(STARTER_AGENTS_MD_TEMPLATE);

  // Copy from Another Project state
  const [sources, setSources] = useState<AgentsMdSource[]>([]);
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);

  // My Saved Default state
  const [savedDefaultText, setSavedDefaultText] = useState<string>('');
  const [defaultDraft, setDefaultDraft] = useState<string>('');
  const [savingDefault, setSavingDefault] = useState(false);
  const [defaultStatusMsg, setDefaultStatusMsg] = useState<string | null>(null);

  // Upload .md file state
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [uploadedContent, setUploadedContent] = useState<string>('');
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  // Shared submit / replace confirmation state
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setConfirmReplace(false);
    setDefaultStatusMsg(null);
    const stored = readSavedDefaultAgentsMd() ?? '';
    setSavedDefaultText(stored);
    setDefaultDraft(stored);

    let cancelled = false;
    setSourcesLoading(true);
    setSourcesError(null);
    apiClient
      .listAgentsMdSources()
      .then((res) => {
        if (cancelled) return;
        const others = res.sources.filter((s) => s.project_id !== projectId);
        setSources(others);
        setSelectedSourceId((prev) =>
          prev && others.some((o) => o.project_id === prev)
            ? prev
            : others[0]?.project_id ?? null,
        );
      })
      .catch((err) => {
        if (!cancelled) {
          setSourcesError(
            err instanceof Error ? err.message : 'Unable to load AGENTS.md from other projects',
          );
        }
      })
      .finally(() => {
        if (!cancelled) setSourcesLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, projectId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const selectedSource =
    sources.find((s) => s.project_id === selectedSourceId) ?? sources[0] ?? null;

  const activeContent = (() => {
    switch (activeTab) {
      case 'template':
        return templateText;
      case 'projects':
        return selectedSource?.content ?? '';
      case 'default':
        return defaultDraft;
      case 'upload':
        return uploadedContent;
    }
  })();

  const handleOpenExisting = () => {
    if (!existingAgentsFile) return;
    openFile(existingAgentsFile.id);
    onClose();
  };

  const handleSaveCurrentAsDefault = async () => {
    if (!existingAgentsFile) return;
    setSavingDefault(true);
    setError(null);
    setDefaultStatusMsg(null);
    try {
      let currentText = yjsManager?.getFileText(existingAgentsFile.id) ?? '';
      if (!currentText) {
        const res = await apiClient.readFile(projectId, 'AGENTS.md');
        currentText = res.content ?? '';
      }
      if (!currentText.trim()) {
        setError('Current project AGENTS.md is empty — write rules in it before saving as default.');
        return;
      }
      writeSavedDefaultAgentsMd(currentText);
      setSavedDefaultText(currentText);
      setDefaultDraft(currentText);
      setDefaultStatusMsg(`Saved "${projectName}" AGENTS.md as your personal default.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to read current AGENTS.md');
    } finally {
      setSavingDefault(false);
    }
  };

  const handleSaveDefaultDraft = () => {
    setError(null);
    if (
      defaultDraft.includes('\0') ||
      new TextEncoder().encode(defaultDraft).byteLength > MAX_AGENTS_MD_BYTES
    ) {
      setError(
        `Default AGENTS.md cannot contain NUL bytes or exceed ${Math.round(MAX_AGENTS_MD_BYTES / 1024)} KB.`,
      );
      return;
    }
    writeSavedDefaultAgentsMd(defaultDraft);
    setSavedDefaultText(defaultDraft.trim() ? defaultDraft : '');
    setDefaultStatusMsg(
      defaultDraft.trim() ? 'Saved personal default AGENTS.md.' : 'Cleared saved default.',
    );
  };

  const handleClearDefault = () => {
    clearSavedDefaultAgentsMd();
    setSavedDefaultText('');
    setDefaultDraft('');
    setDefaultStatusMsg('Cleared your saved default AGENTS.md.');
  };

  const handleFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    try {
      if (file.size > MAX_AGENTS_MD_BYTES) {
        setError(
          `File exceeds the ${Math.round(MAX_AGENTS_MD_BYTES / 1024)} KB limit for AGENTS.md.`,
        );
        return;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const validated = validateAgentsMdBytes(bytes);
      if (!validated.ok) {
        setError(validated.error);
        return;
      }
      setUploadedFileName(file.name);
      setUploadedContent(validated.text);
      setConfirmReplace(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to read selected file');
    } finally {
      if (uploadInputRef.current) uploadInputRef.current.value = '';
    }
  };

  const handleApplyContent = async () => {
    if (!canEdit) {
      setError('Only project editors or owners can create or update AGENTS.md.');
      return;
    }
    if (!activeContent.trim()) {
      setError('Select or enter AGENTS.md content first.');
      return;
    }
    if (
      activeContent.includes('\0') ||
      new TextEncoder().encode(activeContent).byteLength > MAX_AGENTS_MD_BYTES
    ) {
      setError(
        `AGENTS.md must be valid UTF-8 text without NUL bytes and at most ${Math.round(MAX_AGENTS_MD_BYTES / 1024)} KB.`,
      );
      return;
    }
    setError(null);

    if (existingAgentsFile) {
      if (!confirmReplace) {
        setConfirmReplace(true);
        return;
      }
      if (!yjsManager || yjsManager.isDestroyed()) {
        setError('Live document sync is unavailable. Please reconnect and try again.');
        return;
      }
      setApplying(true);
      try {
        const synced = await yjsManager.waitForFileSync(existingAgentsFile.id, 4000);
        if (!mountedRef.current || !openRef.current || yjsManager.isDestroyed()) {
          return;
        }
        if (!synced) {
          setError(
            'Could not finish syncing AGENTS.md from the server before replacing. Open AGENTS.md in the editor and try again.',
          );
          return;
        }
        const managed = yjsManager.getOrOpenFileDoc(existingAgentsFile.id);
        managed.ydoc.transact(() => {
          if (managed.ytext.length > 0) {
            managed.ytext.delete(0, managed.ytext.length);
          }
          managed.ytext.insert(0, activeContent);
        }, 'agents-md-replace');
        openFile(existingAgentsFile.id);
        onClose();
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : 'Failed to update AGENTS.md');
        }
      } finally {
        if (mountedRef.current) {
          setApplying(false);
          setConfirmReplace(false);
        }
      }
      return;
    }

    setApplying(true);
    try {
      const created = await createFile.mutateAsync({
        path: 'AGENTS.md',
        kind: 'text',
        mime_type: 'text/markdown',
        initial_content: activeContent,
      });
      openFile(created.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create AGENTS.md');
    } finally {
      setApplying(false);
    }
  };

  const switchTab = (next: AgentsMdTab) => {
    setActiveTab(next);
    setConfirmReplace(false);
    setError(null);
  };

  const primaryCtaLabel = (() => {
    if (applying) return existingAgentsFile ? 'Updating AGENTS.md...' : 'Creating AGENTS.md...';
    if (existingAgentsFile) {
      return confirmReplace ? 'Confirm Replace AGENTS.md' : 'Replace AGENTS.md';
    }
    if (activeTab === 'projects') return 'Copy & Create AGENTS.md';
    if (activeTab === 'default') return 'Use My Default';
    if (activeTab === 'upload') return 'Import & Create AGENTS.md';
    return 'Create AGENTS.md';
  })();

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Project AGENTS.md Instructions"
        style={{
          backgroundColor: 'var(--cx-surface)',
          borderColor: 'var(--cx-border-strong)',
          color: 'var(--cx-text)',
        }}
        className="w-full max-w-2xl max-h-[86vh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden"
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
              <Bot className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold truncate">
                AGENTS.md · Project Agent Rules
              </h2>
              <p className="text-[11px] truncate" style={{ color: 'var(--cx-text-muted)' }}>
                Canonical instructions read automatically by connected MCP &amp; CLI agents for{' '}
                <strong>{projectName}</strong>.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {existingAgentsFile && (
              <button
                type="button"
                onClick={handleOpenExisting}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] font-medium hover:bg-gray-100 transition-colors"
                style={{
                  borderColor: 'var(--cx-border-strong)',
                  color: 'var(--cx-text)',
                }}
              >
                <ExternalLink className="w-3 h-3" />
                Open in Editor
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close AGENTS.md dialog"
              className="p-1.5 rounded-md hover:bg-gray-100 transition-colors"
              style={{ color: 'var(--cx-text-muted)' }}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Status banner when AGENTS.md already exists */}
        {existingAgentsFile && (
          <div
            style={{
              backgroundColor: 'var(--cx-surface-subtle)',
              borderColor: 'var(--cx-border)',
            }}
            className="px-5 py-2 border-b flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0"
          >
            <span className="inline-flex items-center gap-1.5">
              <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
              <span>
                This project already has a versioned <code className="font-mono font-semibold">AGENTS.md</code>.
              </span>
            </span>
            <button
              type="button"
              disabled={savingDefault}
              onClick={() => void handleSaveCurrentAsDefault()}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-indigo-200 bg-indigo-50 text-indigo-800 text-[10.5px] font-medium hover:bg-indigo-100 disabled:opacity-50"
            >
              <Save className="w-3 h-3" />
              {savingDefault ? 'Saving...' : 'Save Current as My Default'}
            </button>
          </div>
        )}

        {/* 4 Tabs */}
        <div
          style={{
            backgroundColor: 'var(--cx-surface-subtle)',
            borderColor: 'var(--cx-border)',
          }}
          className="px-5 pt-2 border-b flex items-center gap-1 overflow-x-auto shrink-0"
          role="tablist"
        >
          {(
            [
              { id: 'template', label: 'Starter Template', icon: Sparkles },
              { id: 'projects', label: 'Copy from Project', icon: FolderGit2 },
              { id: 'default', label: 'My Saved Default', icon: Save },
              { id: 'upload', label: 'Upload .md File', icon: Upload },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => switchTab(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition-colors whitespace-nowrap ${
                  active
                    ? 'border-indigo-600 text-indigo-700'
                    : 'border-transparent text-gray-500 hover:text-gray-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {tab.label}
                {tab.id === 'projects' && sources.length > 0 && (
                  <span className="text-[10px] font-mono px-1.5 py-0.2 rounded-full bg-gray-200/70 text-gray-700">
                    {sources.length}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-3">
          {error && (
            <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {defaultStatusMsg && (
            <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-800 flex items-center gap-2">
              <Check className="w-4 h-4 shrink-0" />
              <span>{defaultStatusMsg}</span>
            </div>
          )}

          {activeTab === 'template' && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span style={{ color: 'var(--cx-text-muted)' }}>
                  Academic LaTeX starter covering notation, citations, proposal hygiene, and protected sections.
                </span>
                <button
                  type="button"
                  onClick={() => setTemplateText(STARTER_AGENTS_MD_TEMPLATE)}
                  className="text-[11px] font-medium text-indigo-700 hover:underline shrink-0"
                >
                  Reset template
                </button>
              </div>
              <textarea
                value={templateText}
                onChange={(e) => {
                  setTemplateText(e.target.value);
                  setConfirmReplace(false);
                }}
                rows={14}
                style={{
                  backgroundColor: 'var(--cx-editor-bg)',
                  color: 'var(--cx-editor-fg)',
                  borderColor: 'var(--cx-border-strong)',
                }}
                className="w-full rounded-xl border p-3 font-mono text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
              />
            </div>
          )}

          {activeTab === 'projects' && (
            <div className="space-y-3">
              {sourcesLoading ? (
                <div
                  className="flex items-center justify-center gap-2 py-10 text-xs"
                  style={{ color: 'var(--cx-text-muted)' }}
                >
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Loading AGENTS.md from your other projects...
                </div>
              ) : sourcesError ? (
                <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                  {sourcesError}
                </div>
              ) : sources.length === 0 ? (
                <div
                  style={{
                    backgroundColor: 'var(--cx-surface-subtle)',
                    borderColor: 'var(--cx-border)',
                  }}
                  className="rounded-xl border border-dashed p-8 text-center space-y-1.5"
                >
                  <FolderGit2
                    className="w-7 h-7 mx-auto opacity-50"
                    style={{ color: 'var(--cx-text-muted)' }}
                  />
                  <p className="text-xs font-medium">No other projects have an AGENTS.md yet</p>
                  <p className="text-[11px]" style={{ color: 'var(--cx-text-muted)' }}>
                    Create one from the Starter Template, My Saved Default, or upload a local{' '}
                    <code className="font-mono">.md</code> file.
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-5 gap-3">
                  <div className="sm:col-span-2 space-y-1.5 max-h-72 overflow-y-auto pr-1">
                    {sources.map((src) => {
                      const active = selectedSource?.project_id === src.project_id;
                      return (
                        <button
                          key={src.project_id}
                          type="button"
                          onClick={() => {
                            setSelectedSourceId(src.project_id);
                            setConfirmReplace(false);
                          }}
                          style={{
                            backgroundColor: active
                              ? 'color-mix(in srgb, var(--cx-accent) 12%, var(--cx-surface))'
                              : 'var(--cx-surface-subtle)',
                            borderColor: active ? 'var(--cx-accent)' : 'var(--cx-border)',
                          }}
                          className="w-full text-left rounded-lg border p-2.5 space-y-1 transition-colors"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold truncate">
                              {src.project_name}
                            </span>
                            <Copy className="w-3 h-3 opacity-50 shrink-0" />
                          </div>
                          <p
                            className="text-[10.5px] line-clamp-2 leading-snug"
                            style={{ color: 'var(--cx-text-muted)' }}
                          >
                            {src.content_preview}
                          </p>
                          <div
                            className="text-[10px] font-mono opacity-75"
                            style={{ color: 'var(--cx-text-muted)' }}
                          >
                            Updated {new Date(src.updated_at).toLocaleDateString()}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                  <div className="sm:col-span-3 flex flex-col min-h-0">
                    <div
                      className="text-[10.5px] font-semibold uppercase tracking-wide mb-1"
                      style={{ color: 'var(--cx-text-muted)' }}
                    >
                      Preview · {selectedSource?.project_name}
                    </div>
                    <pre
                      style={{
                        backgroundColor: 'var(--cx-editor-bg)',
                        color: 'var(--cx-editor-fg)',
                        borderColor: 'var(--cx-border-strong)',
                      }}
                      className="flex-1 max-h-72 overflow-auto rounded-xl border p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words"
                    >
                      {selectedSource?.content ?? ''}
                    </pre>
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === 'default' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span style={{ color: 'var(--cx-text-muted)' }}>
                  Stored locally in your browser (<code className="font-mono">localStorage</code>) for quick reuse across new papers.
                </span>
                <div className="flex items-center gap-1.5">
                  {existingAgentsFile && (
                    <button
                      type="button"
                      disabled={savingDefault}
                      onClick={() => void handleSaveCurrentAsDefault()}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-indigo-200 bg-indigo-50 text-indigo-800 text-[11px] font-medium hover:bg-indigo-100 disabled:opacity-50"
                    >
                      <Save className="w-3 h-3" />
                      Save Current Project&apos;s AGENTS.md
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleSaveDefaultDraft}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium hover:bg-gray-100"
                    style={{ borderColor: 'var(--cx-border-strong)' }}
                  >
                    <Check className="w-3 h-3" />
                    Save Default
                  </button>
                  {savedDefaultText && (
                    <button
                      type="button"
                      onClick={handleClearDefault}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-red-200 text-red-600 text-[11px] font-medium hover:bg-red-50"
                      title="Clear saved default"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>

              <textarea
                value={defaultDraft}
                onChange={(e) => {
                  setDefaultDraft(e.target.value);
                  setConfirmReplace(false);
                }}
                placeholder="Paste your lab's standard AGENTS.md here and click Save Default, or save from an existing project..."
                rows={13}
                style={{
                  backgroundColor: 'var(--cx-editor-bg)',
                  color: 'var(--cx-editor-fg)',
                  borderColor: 'var(--cx-border-strong)',
                }}
                className="w-full rounded-xl border p-3 font-mono text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
              />
            </div>
          )}

          {activeTab === 'upload' && (
            <div className="space-y-3">
              <div
                style={{
                  backgroundColor: 'var(--cx-surface-subtle)',
                  borderColor: 'var(--cx-border-strong)',
                }}
                className="rounded-xl border border-dashed p-5 flex flex-col items-center justify-center gap-2 text-center"
              >
                <FileText className="w-6 h-6 text-indigo-600" />
                <div className="text-xs font-medium">
                  {uploadedFileName
                    ? `Loaded: ${uploadedFileName}`
                    : 'Choose a local Markdown or text file (.md, .txt)'}
                </div>
                <button
                  type="button"
                  onClick={() => uploadInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700"
                >
                  <Upload className="w-3.5 h-3.5" />
                  {uploadedFileName ? 'Choose Another File' : 'Select .md File'}
                </button>
                <input
                  ref={uploadInputRef}
                  type="file"
                  accept=".md,.txt,text/markdown,text/plain"
                  onChange={(e) => void handleFilePick(e)}
                  className="hidden"
                />
              </div>

              {uploadedContent && (
                <textarea
                  value={uploadedContent}
                  onChange={(e) => {
                    setUploadedContent(e.target.value);
                    setConfirmReplace(false);
                  }}
                  rows={10}
                  style={{
                    backgroundColor: 'var(--cx-editor-bg)',
                    color: 'var(--cx-editor-fg)',
                    borderColor: 'var(--cx-border-strong)',
                  }}
                  className="w-full rounded-xl border p-3 font-mono text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
                />
              )}
            </div>
          )}

          {existingAgentsFile && confirmReplace && (
            <div className="rounded-lg bg-amber-50 border border-amber-300 px-3 py-2 text-xs text-amber-900 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              <span>
                <strong>Confirm replacement:</strong> This will overwrite the contents of your
                existing <code className="font-mono">AGENTS.md</code> in the live editor (you can
                always undo with <kbd className="font-mono">Ctrl+Z</kbd> / Revision History).
              </span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{ borderColor: 'var(--cx-border)' }}
          className="px-5 py-3 border-t flex items-center justify-between gap-2 shrink-0"
        >
          <span className="text-[11px]" style={{ color: 'var(--cx-text-muted)' }}>
            Stored as canonical <code className="font-mono">AGENTS.md</code> in the project tree.
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-lg border text-xs font-medium hover:bg-gray-100 transition-colors"
              style={{ borderColor: 'var(--cx-border-strong)' }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!canEdit || applying || !activeContent.trim()}
              onClick={() => void handleApplyContent()}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-white text-xs font-medium disabled:opacity-40 transition-colors ${
                existingAgentsFile && confirmReplace
                  ? 'bg-amber-600 hover:bg-amber-700'
                  : 'bg-indigo-600 hover:bg-indigo-700'
              }`}
            >
              <Check className="w-3.5 h-3.5" />
              {primaryCtaLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
