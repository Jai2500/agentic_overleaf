import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  FileText,
  FileCode2,
  Image as ImageIcon,
  Plus,
  Upload,
  Pencil,
  Trash2,
  ListTree,
  Check,
  X,
  Folder,
  FolderOpen,
  ChevronRight,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  Bot,
} from 'lucide-react';
import { parseLatexOutline, type LatexSection } from '@colatex/latex-merge';
import type { DocumentFile, ProjectMemberRole, Proposal } from '@colatex/shared';
import { apiClient } from '../api/client';
import { useCreateFile, useDeleteFile, useRenameFile } from '../api/queries';
import { getRoleCapabilities } from '../stores/permissions';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useOutlineTextStore } from '../stores/outlineTextStore';
import {
  buildFileTree,
  collectFolderPaths,
  getAncestorFolderPaths,
  type FileTreeNode,
} from './fileTree';

interface LeftNavPaneProps {
  projectId: string;
  files: DocumentFile[];
  activeText?: string;
  proposals: Proposal[];
  width: number;
  currentUserRole?: ProjectMemberRole;
  onOpenAgentsMd?: () => void;
}

export const LeftNavPane: React.FC<LeftNavPaneProps> = React.memo(({
  projectId,
  files,
  activeText: activeTextProp,
  proposals,
  width,
  currentUserRole,
  onOpenAgentsMd,
}) => {
  const { canEdit } = getRoleCapabilities(currentUserRole);
  const activeFileId = useWorkspaceStore((s) => s.activeFileId);
  const storeOutlineText = useOutlineTextStore((s) =>
    s.fileId && s.fileId === activeFileId ? s.text : '',
  );
  const activeText = activeTextProp ?? storeOutlineText;
  const openFile = useWorkspaceStore((s) => s.openFile);
  const jumpToEditorLine = useWorkspaceStore((s) => s.jumpToEditorLine);
  const calmnessMode = useWorkspaceStore((s) => s.calmnessMode);

  const createFile = useCreateFile(projectId);
  const renameFile = useRenameFile(projectId);
  const deleteFile = useDeleteFile(projectId);

  const [creatingFile, setCreatingFile] = useState(false);
  const [newPath, setNewPath] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renamePath, setRenamePath] = useState('');
  const [uploading, setUploading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set());
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const newFileInputRef = useRef<HTMLInputElement | null>(null);

  const visibleFiles = useMemo(
    () =>
      files
        .filter((f) => !f.deleted_at)
        .sort((a, b) => a.path.localeCompare(b.path)),
    [files],
  );

  const activeFile = visibleFiles.find((f) => f.id === activeFileId) ?? null;
  const agentsMdFile = useMemo(
    () => visibleFiles.find((f) => f.path === 'AGENTS.md') ?? null,
    [visibleFiles],
  );

  useEffect(() => {
    if (!activeFile) return;
    const ancestors = getAncestorFolderPaths(activeFile.path);
    if (ancestors.length === 0) return;
    setCollapsedFolders((prev) => {
      let changed = false;
      for (const folder of ancestors) {
        if (prev.has(folder)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Set(prev);
      for (const folder of ancestors) {
        next.delete(folder);
      }
      return next;
    });
  }, [activeFileId, activeFile?.path]);

  const outline = useMemo<LatexSection[]>(() => {
    if (!activeFile || !activeFile.path.endsWith('.tex') || !activeText) {
      return [];
    }
    return parseLatexOutline(activeText, activeFile.path);
  }, [activeFile, activeText]);

  const openProposalCountByPath = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of proposals) {
      if (p.status !== 'open' && p.status !== 'draft') continue;
      for (const path of p.files_touched) {
        counts.set(path, (counts.get(path) ?? 0) + 1);
      }
    }
    return counts;
  }, [proposals]);

  const fileTree = useMemo(
    () => buildFileTree(visibleFiles, openProposalCountByPath),
    [visibleFiles, openProposalCountByPath],
  );

  const allFolderPaths = useMemo(() => collectFolderPaths(fileTree), [fileTree]);
  const hasFolders = allFolderPaths.length > 0;
  const allFoldersCollapsed =
    hasFolders && allFolderPaths.every((folderPath) => collapsedFolders.has(folderPath));

  const toggleFolder = (folderPath: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderPath)) {
        next.delete(folderPath);
      } else {
        next.add(folderPath);
      }
      return next;
    });
  };

  const toggleCollapseAllFolders = () => {
    if (allFoldersCollapsed) {
      setCollapsedFolders(new Set());
    } else {
      setCollapsedFolders(new Set(allFolderPaths));
    }
  };

  const openNewFileInput = (prefill = '') => {
    setCreatingFile(true);
    setNewPath(prefill);
    setFileError(null);
    requestAnimationFrame(() => {
      const input = newFileInputRef.current;
      if (input) {
        input.focus();
        const len = input.value.length;
        input.setSelectionRange(len, len);
      }
    });
  };

  const handleCreateFile = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newPath.trim();
    if (!cleaned) return;
    setFileError(null);
    try {
      const mimeType = cleaned.endsWith('.bib')
        ? 'application/x-bibtex'
        : cleaned.endsWith('.tex')
          ? 'text/x-tex'
          : 'text/plain';
      const created = await createFile.mutateAsync({
        path: cleaned,
        kind: 'text',
        mime_type: mimeType,
        initial_content: cleaned.endsWith('.tex')
          ? `% ${cleaned}\n\\section{New Section}\n\n`
          : '',
      });
      setNewPath('');
      setCreatingFile(false);
      openFile(created.id);
    } catch (err) {
      setFileError(err instanceof Error ? err.message : 'Failed to create file');
    }
  };

  const handleRenameSubmit = async (fileId: string) => {
    if (!renamePath.trim()) {
      setRenamingId(null);
      return;
    }
    setFileError(null);
    try {
      await renameFile.mutateAsync({ fileId, input: { new_path: renamePath.trim() } });
      setRenamingId(null);
    } catch (err) {
      setFileError(err instanceof Error ? err.message : 'Failed to rename file');
    }
  };

  const handleDelete = async (file: DocumentFile) => {
    setFileError(null);
    try {
      await deleteFile.mutateAsync(file.id);
    } catch (err) {
      setFileError(err instanceof Error ? err.message : 'Failed to delete file');
    }
  };

  const handleUploadBlob = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    setFileError(null);
    try {
      const blob = await apiClient.uploadBlob(projectId, file);
      const targetPath = file.name.includes('/') ? file.name : `figures/${file.name}`;
      await createFile.mutateAsync({
        path: targetPath,
        kind: 'binary',
        mime_type: blob.mime_type || file.type || 'application/octet-stream',
        blob_sha256: blob.sha256,
        size_bytes: blob.size_bytes ?? file.size,
      });
    } catch (err) {
      setFileError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploading(false);
      if (uploadInputRef.current) uploadInputRef.current.value = '';
    }
  };

  const renderFileIcon = (file: DocumentFile) => {
    if (file.kind === 'binary') return <ImageIcon className="w-3.5 h-3.5 text-emerald-600 shrink-0" />;
    if (file.path === 'AGENTS.md') return <Bot className="w-3.5 h-3.5 text-indigo-600 shrink-0" />;
    if (file.path.endsWith('.bib')) return <FileCode2 className="w-3.5 h-3.5 text-amber-600 shrink-0" />;
    return <FileText className="w-3.5 h-3.5 text-indigo-600 shrink-0" />;
  };

  const renderIndentGuides = (depth: number) => {
    if (depth <= 0) return null;
    const guides: React.ReactNode[] = [];
    for (let i = 0; i < depth; i += 1) {
      guides.push(
        <span
          key={i}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 w-px"
          style={{
            left: `${14 + i * 14}px`,
            backgroundColor: 'var(--cx-border)',
          }}
        />,
      );
    }
    return guides;
  };

  const renderTreeNodes = (nodes: readonly FileTreeNode[], depth: number): React.ReactNode =>
    nodes.map((node) => {
      if (node.type === 'folder') {
        const isCollapsed = collapsedFolders.has(node.path);
        return (
          <div key={`folder:${node.path}`}>
            <div
              role="button"
              tabIndex={0}
              aria-expanded={!isCollapsed}
              onClick={() => toggleFolder(node.path)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  toggleFolder(node.path);
                }
              }}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              title={`${node.path}/ (${node.fileCount} file${node.fileCount === 1 ? '' : 's'})`}
              className="relative group flex items-center justify-between gap-1.5 pr-2 py-1 rounded-md text-xs cursor-pointer text-gray-700 hover:bg-gray-100 transition-colors"
            >
              {renderIndentGuides(depth)}
              <div className="flex items-center gap-1 min-w-0">
                {isCollapsed ? (
                  <ChevronRight className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                )}
                {isCollapsed ? (
                  <Folder className="w-3.5 h-3.5 text-amber-600/90 shrink-0" />
                ) : (
                  <FolderOpen className="w-3.5 h-3.5 text-amber-600/90 shrink-0" />
                )}
                <span className="truncate font-mono text-[11.5px] font-medium text-gray-800">
                  {node.name}
                </span>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {isCollapsed && calmnessMode !== 'focus' && node.proposalCount > 0 && (
                  <span
                    className="px-1.5 py-0.2 rounded-full bg-indigo-100 text-indigo-700 text-[10px] font-semibold"
                    title={`${node.proposalCount} open proposal(s) inside ${node.path}/`}
                  >
                    {node.proposalCount}P
                  </span>
                )}
                {canEdit && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setCollapsedFolders((prev) => {
                        if (!prev.has(node.path)) return prev;
                        const next = new Set(prev);
                        next.delete(node.path);
                        return next;
                      });
                      openNewFileInput(`${node.path}/`);
                    }}
                    className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-0.5 rounded hover:bg-gray-200 text-gray-500 hover:text-gray-800 transition-opacity"
                    title={`New file in ${node.path}/`}
                    aria-label={`New file in ${node.path}`}
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                )}
              </div>
            </div>

            {!isCollapsed && node.children.length > 0 && (
              <div className="space-y-0.5">{renderTreeNodes(node.children, depth + 1)}</div>
            )}
          </div>
        );
      }

      const { file, proposalCount } = node;
      const isActive = file.id === activeFileId;

      if (renamingId === file.id) {
        return (
          <div
            key={file.id}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            className="relative flex items-center gap-1 pr-1.5 py-1 bg-white rounded border border-indigo-300"
          >
            {renderIndentGuides(depth)}
            <input
              value={renamePath}
              onChange={(e) => setRenamePath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleRenameSubmit(file.id);
                if (e.key === 'Escape') setRenamingId(null);
              }}
              className="flex-1 min-w-0 text-xs font-mono text-gray-900 bg-transparent focus:outline-none"
              autoFocus
            />
            <button
              type="button"
              onClick={() => void handleRenameSubmit(file.id)}
              className="text-emerald-600 hover:text-emerald-800"
            >
              <Check className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setRenamingId(null)}
              className="text-gray-400 hover:text-gray-600"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      }

      return (
        <div
          key={file.id}
          onClick={() => openFile(file.id)}
          style={{ paddingLeft: `${8 + depth * 14}px` }}
          title={file.path}
          className={`relative group flex items-center justify-between gap-1.5 pr-2 py-1.5 rounded-md text-xs cursor-pointer transition-colors ${
            isActive
              ? 'bg-indigo-50 text-indigo-900 font-medium'
              : 'text-gray-700 hover:bg-gray-100'
          }`}
        >
          {renderIndentGuides(depth)}
          <div className="flex items-center gap-1.5 min-w-0">
            {renderFileIcon(file)}
            <span className="truncate font-mono text-[11.5px]">{node.name}</span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {calmnessMode !== 'focus' && proposalCount > 0 && (
              <span
                className="px-1.5 py-0.2 rounded-full bg-indigo-100 text-indigo-700 text-[10px] font-semibold"
                title={`${proposalCount} open proposal(s)`}
              >
                {proposalCount}P
              </span>
            )}
            {canEdit && (
              <>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setRenamingId(file.id);
                    setRenamePath(file.path);
                  }}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-0.5 rounded hover:bg-gray-200 text-gray-500"
                  title="Rename file"
                >
                  <Pencil className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleDelete(file);
                  }}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-0.5 rounded hover:bg-red-100 text-gray-500 hover:text-red-600"
                  title="Delete file"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </>
            )}
          </div>
        </div>
      );
    });

  return (
    <aside
      style={{ width: `${width}px` }}
      className="bg-[#FBFBFC] flex flex-col h-full shrink-0 select-none overflow-hidden"
    >
      {/* Files Section */}
      <div className="flex flex-col flex-1 min-h-0">
        <div className="flex items-center justify-between px-3 h-9 border-b border-gray-200/80">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 flex items-center gap-1.5">
            <Folder className="w-3.5 h-3.5" />
            Files
          </span>
          <div className="flex items-center gap-1">
            {onOpenAgentsMd && (agentsMdFile || canEdit) && (
              <button
                type="button"
                onClick={() => {
                  if (agentsMdFile) {
                    openFile(agentsMdFile.id);
                  } else if (canEdit) {
                    onOpenAgentsMd();
                  }
                }}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono font-medium transition-colors ${
                  agentsMdFile
                    ? 'text-indigo-700 hover:bg-indigo-50'
                    : 'text-gray-600 hover:bg-gray-200/70'
                }`}
                title={
                  agentsMdFile
                    ? 'Open project AGENTS.md instructions'
                    : 'Create AGENTS.md project rules for agents'
                }
              >
                <Bot className="w-3 h-3 shrink-0" />
                <span>{agentsMdFile ? 'AGENTS' : '+ AGENTS.md'}</span>
              </button>
            )}
            {hasFolders && (
              <button
                type="button"
                onClick={toggleCollapseAllFolders}
                className="p-1 rounded hover:bg-gray-200/70 text-gray-600"
                title={allFoldersCollapsed ? 'Expand all folders' : 'Collapse all folders'}
                aria-label={allFoldersCollapsed ? 'Expand all folders' : 'Collapse all folders'}
              >
                {allFoldersCollapsed ? (
                  <ChevronsUpDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronsDownUp className="w-3.5 h-3.5" />
                )}
              </button>
            )}
            {canEdit && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    if (creatingFile) {
                      setCreatingFile(false);
                    } else {
                      openNewFileInput('');
                    }
                  }}
                  className="p-1 rounded hover:bg-gray-200/70 text-gray-600"
                  title="New .tex / .bib file"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => uploadInputRef.current?.click()}
                  disabled={uploading}
                  className="p-1 rounded hover:bg-gray-200/70 text-gray-600 disabled:opacity-40"
                  title="Upload figure or binary asset"
                >
                  <Upload className="w-3.5 h-3.5" />
                </button>
              </>
            )}
            <input
              ref={uploadInputRef}
              type="file"
              onChange={(e) => void handleUploadBlob(e)}
              className="hidden"
            />
          </div>
        </div>

        {creatingFile && (
          <form onSubmit={(e) => void handleCreateFile(e)} className="p-2 border-b border-gray-200 bg-white space-y-1.5">
            <input
              ref={newFileInputRef}
              value={newPath}
              onChange={(e) => setNewPath(e.target.value)}
              placeholder="sections/method.tex"
              className="w-full rounded border border-gray-300 px-2 py-1 text-xs font-mono text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              autoFocus
            />
            <div className="flex justify-end gap-1">
              <button
                type="button"
                onClick={() => setCreatingFile(false)}
                className="px-2 py-0.5 text-[11px] text-gray-500 hover:text-gray-800"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!newPath.trim() || createFile.isPending}
                className="px-2 py-0.5 rounded bg-indigo-600 text-white text-[11px] font-medium hover:bg-indigo-700"
              >
                Add
              </button>
            </div>
          </form>
        )}

        {fileError && (
          <div className="px-3 py-1.5 text-[11px] bg-red-50 text-red-700 border-b border-red-100">
            {fileError}
          </div>
        )}

        <div className="flex-1 overflow-y-auto py-1.5 px-1.5 space-y-0.5">
          {renderTreeNodes(fileTree, 0)}
        </div>
      </div>

      {/* Live Parsed LaTeX Outline */}
      <div className="h-[42%] border-t border-gray-200 flex flex-col min-h-[140px]">
        <div className="flex items-center justify-between px-3 h-8 border-b border-gray-200/70">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 flex items-center gap-1.5">
            <ListTree className="w-3.5 h-3.5" />
            Outline
          </span>
          <span className="text-[10px] text-gray-400">{outline.length} sections</span>
        </div>

        <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
          {outline.length === 0 ? (
            <p className="text-[11px] text-gray-400 px-2 py-3">
              {activeFile?.path.endsWith('.tex')
                ? 'No \\section{} headings found yet.'
                : 'Open a .tex file to see its live outline.'}
            </p>
          ) : (
            outline.map((sec) => {
              const indent = Math.max(0, sec.level - 2) * 12;
              return (
                <button
                  key={sec.section_id}
                  type="button"
                  onClick={() => activeFile && jumpToEditorLine(activeFile.path, sec.start_line, 1)}
                  style={{ paddingLeft: `${8 + indent}px` }}
                  className="w-full text-left pr-2 py-1 rounded-md text-xs text-gray-700 hover:bg-gray-100 hover:text-indigo-700 flex items-center justify-between gap-2 transition-colors"
                >
                  <span className="truncate">{sec.title}</span>
                  <span className="text-[10px] font-mono text-gray-400 shrink-0">
                    L{sec.start_line}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </aside>
  );
});
