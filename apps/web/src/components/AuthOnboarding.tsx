import React, { Suspense, useRef, useState } from 'react';
import {
  BookOpen,
  Plus,
  Link2,
  Check,
  ArrowRight,
  FolderOpen,
  LogOut,
  Users,
  Copy,
  Upload,
  FileArchive,
  Loader2,
  X,
  HelpCircle,
} from 'lucide-react';
import type { Principal } from '@colatex/shared';
import {
  ApiClientError,
  apiClient,
  deriveProjectNameFromZipFilename,
  extractInviteCode,
  type ProjectSummary,
} from '../api/client';
import { useCreateProject, useImportProjectZip, useProjects } from '../api/queries';
import { PrincipalAvatar } from './PrincipalBadge';
import { ThemePicker } from './ThemePicker';

const HelpGuideModal = React.lazy(() =>
  import('./HelpGuideModal').then((m) => ({ default: m.HelpGuideModal })),
);

interface AuthOnboardingProps {
  principal: Principal | null;
  onAuthenticated: (principal: Principal, joinedProjectId?: string | null) => void;
  onSelectProject: (projectId: string) => void;
  onSignOut: () => void | Promise<void>;
}

function slugifyHandle(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  return cleaned || `author-${Math.floor(Math.random() * 900 + 100)}`;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isZipFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.zip')) return true;
  return (
    file.type === 'application/zip' ||
    file.type === 'application/x-zip-compressed' ||
    file.type === 'multipart/x-zip'
  );
}

const AVATAR_PALETTE = [
  '#4F46E5',
  '#0F766E',
  '#B45309',
  '#BE185D',
  '#1D4ED8',
  '#047857',
  '#7C3AED',
];

export const AuthOnboarding: React.FC<AuthOnboardingProps> = ({
  principal,
  onAuthenticated,
  onSelectProject,
  onSignOut,
}) => {
  const initialInvite =
    typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('invite') ?? ''
      : '';

  const [displayName, setDisplayName] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [inviteCode, setInviteCode] = useState(initialInvite);
  const [showAccessSecret, setShowAccessSecret] = useState(false);
  const [accessSecret, setAccessSecret] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);

  const [newProjectName, setNewProjectName] = useState('');
  const [template, setTemplate] = useState<'article' | 'neurips' | 'blank'>('article');
  const [joinCode, setJoinCode] = useState(initialInvite);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copiedCodeId, setCopiedCodeId] = useState<string | null>(null);

  const [zipFile, setZipFile] = useState<File | null>(null);
  const [zipProjectName, setZipProjectName] = useState('');
  const [zipDragActive, setZipDragActive] = useState(false);
  const [zipError, setZipError] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const zipInputRef = useRef<HTMLInputElement | null>(null);

  const projectsQuery = useProjects(Boolean(principal));
  const createProject = useCreateProject();
  const importProjectZip = useImportProjectZip();

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!displayName.trim()) return;
    setSigningIn(true);
    setAuthError(null);
    try {
      const color = AVATAR_PALETTE[displayName.trim().length % AVATAR_PALETTE.length];
      const extractedInvite = extractInviteCode(inviteCode);
      const res = await apiClient.createSession({
        handle: slugifyHandle(displayName.trim()),
        display_name: displayName.trim(),
        ...(passphrase.trim() ? { passphrase: passphrase.trim() } : {}),
        ...(extractedInvite ? { invite_code: extractedInvite } : {}),
        ...(accessSecret.trim() ? { access_secret: accessSecret.trim() } : {}),
        avatar_color: color,
      });
      onAuthenticated(res.principal, res.joined_project_id ?? null);
    } catch (err) {
      if (
        err instanceof ApiClientError &&
        (err.code === 'access_secret_required' ||
          /access.?secret|passcode|invite.?only/i.test(err.message))
      ) {
        setShowAccessSecret(true);
      }
      setAuthError(err instanceof Error ? err.message : 'Unable to sign in');
    } finally {
      setSigningIn(false);
    }
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newProjectName.trim()) return;
    setProjectError(null);
    try {
      const project = await createProject.mutateAsync({
        name: newProjectName.trim(),
        default_engine: 'pdflatex',
        default_proposal_visibility: 'team_visible',
        template,
      });
      setNewProjectName('');
      onSelectProject(project.id);
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : 'Failed to create project');
    }
  };

  const handleJoinProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const extracted = extractInviteCode(joinCode);
    if (!extracted) return;
    setProjectError(null);
    try {
      const project = await apiClient.joinProject(extracted);
      setJoinCode('');
      await projectsQuery.refetch();
      onSelectProject(project.id);
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : 'Invalid invite code');
    }
  };

  const handleSelectZipFile = (file: File | null) => {
    setZipError(null);
    if (!file) {
      setZipFile(null);
      setZipProjectName('');
      return;
    }
    if (!isZipFile(file)) {
      setZipError('Please choose a valid .zip archive (e.g., an Overleaf or LaTeX export).');
      return;
    }
    setZipFile(file);
    setZipProjectName(deriveProjectNameFromZipFilename(file.name));
  };

  const handleImportZip = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!zipFile) return;
    setZipError(null);
    try {
      const resolvedName =
        zipProjectName.trim() || deriveProjectNameFromZipFilename(zipFile.name);
      const res = await importProjectZip.mutateAsync({
        file: zipFile,
        projectName: resolvedName,
      });
      setZipFile(null);
      setZipProjectName('');
      if (zipInputRef.current) {
        zipInputRef.current.value = '';
      }
      onSelectProject(res.project.id);
    } catch (err) {
      setZipError(err instanceof Error ? err.message : 'Failed to import .zip project');
    }
  };

  const copyInviteLink = async (project: ProjectSummary) => {
    const url = project.invite_code
      ? `${window.location.origin}/?project=${encodeURIComponent(project.id)}&invite=${encodeURIComponent(project.invite_code)}`
      : `${window.location.origin}/?project=${encodeURIComponent(project.id)}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(project.id);
      setTimeout(() => setCopiedId(null), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const copyInviteCode = async (project: ProjectSummary) => {
    if (!project.invite_code) return;
    try {
      await navigator.clipboard.writeText(project.invite_code);
      setCopiedCodeId(project.id);
      setTimeout(() => setCopiedCodeId(null), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  // Step 1: LAN Sign-in screen
  if (!principal) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F8F9FA] p-6 relative">
        <div className="absolute top-4 right-4 flex items-center gap-1.5">
          <ThemePicker />
          <button
            type="button"
            onClick={() => setHelpOpen(true)}
            className="inline-flex items-center gap-1 px-2 py-1.5 rounded-md border border-gray-200 bg-white text-xs font-medium text-gray-600 hover:bg-gray-50 hover:text-gray-900 transition-colors"
            title="How to use CoLaTeX (?)"
            aria-label="How to use CoLaTeX"
          >
            <HelpCircle className="w-3.5 h-3.5" />
            <span>Guide</span>
          </button>
        </div>
        <div className="w-full max-w-md bg-white rounded-2xl border border-gray-200 shadow-xs p-8 space-y-6">
          <div className="space-y-2">
            <div className="inline-flex items-center gap-2 text-indigo-700 font-semibold text-xs uppercase tracking-wider">
              <BookOpen className="w-4 h-4" />
              CoLaTeX Studio
            </div>
            <h1
              className="text-2xl font-semibold text-gray-900 tracking-tight"
              style={{ fontFamily: 'var(--font-serif)' }}
            >
              Collaborative Academic LaTeX
            </h1>
            <p className="text-sm text-gray-600 leading-relaxed">
              Real-time co-authoring with local TeX compilation and clean proposal reviews. Enter
              your display name to join this LAN workspace.
            </p>
          </div>

          <form onSubmit={(e) => void handleSignIn(e)} className="space-y-4">
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-gray-700">Display Name</label>
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="e.g., Alice Chen"
                required
                autoFocus
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-gray-700">
                Passphrase <span className="text-gray-400 font-normal">(optional)</span>
              </label>
              <input
                type="password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                autoComplete="current-password"
                placeholder="Set or enter your account passphrase"
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              />
              <p className="text-[11px] text-gray-500 leading-snug">
                Recommended: set a passphrase so you can sign back in on other devices.
              </p>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-gray-700">
                Invite Code <span className="text-gray-400 font-normal">(optional)</span>
              </label>
              <input
                type="text"
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                placeholder="Paste invite code (inv_...) or invite link"
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              />
            </div>

            {showAccessSecret ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="block text-xs font-medium text-gray-700">
                    Server Access Passcode
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setShowAccessSecret(false);
                      setAccessSecret('');
                    }}
                    className="text-[11px] text-gray-400 hover:text-gray-600"
                  >
                    Hide
                  </button>
                </div>
                <input
                  type="password"
                  value={accessSecret}
                  onChange={(e) => setAccessSecret(e.target.value)}
                  autoComplete="off"
                  placeholder="Enter hub server access passcode"
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                />
              </div>
            ) : (
              <div>
                <button
                  type="button"
                  onClick={() => setShowAccessSecret(true)}
                  className="text-[11px] text-indigo-700 hover:underline font-medium"
                >
                  Have a server access passcode?
                </button>
              </div>
            )}

            {authError && (
              <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {authError}
              </div>
            )}

            <button
              type="submit"
              disabled={!displayName.trim() || signingIn}
              className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-gray-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-gray-800 disabled:opacity-50 transition-colors"
            >
              {signingIn ? 'Entering Workspace...' : 'Continue to Projects'}
              <ArrowRight className="w-4 h-4" />
            </button>
          </form>
        </div>
        {helpOpen && (
          <Suspense fallback={null}>
            <HelpGuideModal open onClose={() => setHelpOpen(false)} />
          </Suspense>
        )}
      </div>
    );
  }

  // Step 2: Project Switcher
  const projects = projectsQuery.data ?? [];

  return (
    <div className="min-h-screen bg-[#F8F9FA] flex flex-col">
      <header className="bg-white border-b border-gray-200 px-6 h-14 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <BookOpen className="w-5 h-5 text-indigo-600" />
          <span
            className="text-lg font-semibold text-gray-900"
            style={{ fontFamily: 'var(--font-serif)' }}
          >
            CoLaTeX
          </span>
          <span className="text-xs text-gray-400">/</span>
          <span className="text-xs font-medium text-gray-600">Manuscripts</span>
        </div>

        <div className="flex items-center gap-3">
          <ThemePicker />
          <button
            type="button"
            onClick={() => setHelpOpen(true)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-gray-200 text-xs font-medium text-gray-600 hover:bg-gray-50 hover:text-gray-900 transition-colors"
            title="How to use CoLaTeX (?)"
            aria-label="How to use CoLaTeX"
          >
            <HelpCircle className="w-3.5 h-3.5" />
            <span>Guide</span>
          </button>
          <div className="flex items-center gap-2 text-xs text-gray-700">
            <PrincipalAvatar
              kind="human"
              displayName={principal.display_name}
              color={principal.avatar_color}
              size="sm"
            />
            <span className="font-medium">{principal.display_name}</span>
          </div>
          <button
            type="button"
            onClick={onSignOut}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-gray-200 text-xs text-gray-600 hover:bg-gray-50"
          >
            <LogOut className="w-3.5 h-3.5" />
            Sign out
          </button>
        </div>
      </header>

      <main className="max-w-5xl w-full mx-auto px-6 py-8 grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Project List */}
        <section className="lg:col-span-2 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-gray-900">Your Manuscripts</h2>
            <span className="text-xs text-gray-500">
              {projects.length} project{projects.length === 1 ? '' : 's'}
            </span>
          </div>

          {projectsQuery.isLoading ? (
            <div className="bg-white rounded-xl border border-gray-200 p-8 text-center text-xs text-gray-500">
              Loading projects...
            </div>
          ) : projects.length === 0 ? (
            <div className="bg-white rounded-xl border border-dashed border-gray-300 p-10 text-center space-y-2">
              <FolderOpen className="w-8 h-8 text-gray-300 mx-auto" />
              <p className="text-sm font-medium text-gray-800">No manuscripts yet</p>
              <p className="text-xs text-gray-500">
                Create a new LaTeX project on the right or join a co-author with an invite link.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {projects.map((project) => (
                <div
                  key={project.id}
                  className="bg-white rounded-xl border border-gray-200 hover:border-indigo-300 transition-colors p-4 flex items-center justify-between gap-4"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <button
                      type="button"
                      onClick={() => onSelectProject(project.id)}
                      className="text-left min-w-0 w-full"
                    >
                      <h3 className="text-sm font-semibold text-gray-900 truncate hover:text-indigo-700">
                        {project.name}
                      </h3>
                      <p className="text-xs text-gray-500 mt-0.5 font-mono">
                        {project.id} · {project.default_engine} · updated{' '}
                        {new Date(project.updated_at).toLocaleDateString()}
                      </p>
                    </button>
                    {project.invite_code && (
                      <div className="flex items-center gap-1.5 text-[11px]">
                        <span className="text-gray-500">Invite code:</span>
                        <button
                          type="button"
                          onClick={() => void copyInviteCode(project)}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-gray-100 border border-gray-200 font-mono text-[10px] text-gray-800 hover:border-indigo-300"
                          title="Copy invite code (inv_...)"
                        >
                          <span>{project.invite_code}</span>
                          {copiedCodeId === project.id ? (
                            <Check className="w-2.5 h-2.5 text-emerald-600" />
                          ) : (
                            <Copy className="w-2.5 h-2.5 text-gray-500" />
                          )}
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void copyInviteLink(project)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-200 text-xs text-gray-700 hover:bg-gray-50"
                      title="Copy LAN/WAN invite link"
                    >
                      {copiedId === project.id ? (
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                      ) : (
                        <Link2 className="w-3.5 h-3.5" />
                      )}
                      {copiedId === project.id ? 'Copied' : 'Invite Link'}
                    </button>
                    <button
                      type="button"
                      onClick={() => onSelectProject(project.id)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700"
                    >
                      Open
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Create / Join Sidebar */}
        <aside className="space-y-4">
          <form
            onSubmit={(e) => void handleCreateProject(e)}
            className="bg-white rounded-xl border border-gray-200 p-5 space-y-3.5"
          >
            <div className="flex items-center gap-2 text-sm font-semibold text-gray-900">
              <Plus className="w-4 h-4 text-indigo-600" />
              New Manuscript
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-gray-700">Project Title</label>
              <input
                type="text"
                value={newProjectName}
                onChange={(e) => setNewProjectName(e.target.value)}
                placeholder="e.g., neural_scaling_2026"
                required
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-gray-700">Template</label>
              <select
                value={template}
                onChange={(e) => setTemplate(e.target.value as 'article' | 'neurips' | 'blank')}
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-xs bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              >
                <option value="article">Standard Academic Article (main.tex + refs.bib)</option>
                <option value="neurips">Conference Paper (NeurIPS/ICML layout)</option>
                <option value="blank">Minimal Blank LaTeX</option>
              </select>
            </div>
            <button
              type="submit"
              disabled={!newProjectName.trim() || createProject.isPending}
              className="w-full rounded-lg bg-gray-900 text-white py-2 text-xs font-medium hover:bg-gray-800 disabled:opacity-50"
            >
              {createProject.isPending ? 'Creating...' : 'Create Manuscript'}
            </button>
          </form>

          <form
            onSubmit={(e) => void handleImportZip(e)}
            className="rounded-xl border p-5 space-y-3.5"
            style={{
              backgroundColor: 'var(--cx-surface)',
              borderColor: 'var(--cx-border)',
              color: 'var(--cx-text)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-gray-900">
                <Upload className="w-4 h-4 text-indigo-600" />
                Import .zip Project
              </div>
              <span className="text-[10px] font-mono text-gray-500">Overleaf / TeX</span>
            </div>

            <input
              ref={zipInputRef}
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              onChange={(e) => {
                const picked = e.target.files?.[0] ?? null;
                handleSelectZipFile(picked);
              }}
            />

            <div
              role="button"
              tabIndex={0}
              onClick={() => zipInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  zipInputRef.current?.click();
                }
              }}
              onDragEnter={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setZipDragActive(true);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!zipDragActive) setZipDragActive(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setZipDragActive(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setZipDragActive(false);
                const dropped = e.dataTransfer.files?.[0] ?? null;
                handleSelectZipFile(dropped);
              }}
              className="rounded-lg border border-dashed px-3 py-4 text-center cursor-pointer transition-colors"
              style={{
                backgroundColor: zipDragActive
                  ? 'color-mix(in srgb, var(--cx-accent) 12%, var(--cx-surface-subtle))'
                  : 'var(--cx-surface-subtle)',
                borderColor: zipDragActive ? 'var(--cx-accent)' : 'var(--cx-border-strong)',
              }}
            >
              {zipFile ? (
                <div className="flex items-center justify-between gap-2 text-left">
                  <div className="flex items-center gap-2 min-w-0">
                    <FileArchive className="w-4 h-4 shrink-0 text-indigo-600" />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-gray-900 truncate">{zipFile.name}</p>
                      <p className="text-[11px] text-gray-500 font-mono">
                        {formatFileSize(zipFile.size)}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSelectZipFile(null);
                      if (zipInputRef.current) zipInputRef.current.value = '';
                    }}
                    className="p-1 rounded text-gray-500 hover:text-gray-800 hover:bg-gray-200/70 shrink-0"
                    title="Remove selected .zip"
                    aria-label="Remove selected zip file"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : (
                <div className="space-y-1">
                  <FileArchive className="w-5 h-5 mx-auto text-gray-400" />
                  <p className="text-xs font-medium text-gray-800">
                    Drop a <code className="font-mono">.zip</code> archive or click to browse
                  </p>
                  <p className="text-[11px] text-gray-500">
                    Imports `.tex`, `.bib`, styles, and figures cleanly
                  </p>
                </div>
              )}
            </div>

            {zipFile && (
              <div className="space-y-1">
                <label className="text-xs font-medium text-gray-700">Project Name</label>
                <input
                  type="text"
                  value={zipProjectName}
                  onChange={(e) => setZipProjectName(e.target.value)}
                  placeholder="Imported Project"
                  required
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  style={{
                    backgroundColor: 'var(--cx-surface)',
                    borderColor: 'var(--cx-border-strong)',
                    color: 'var(--cx-text)',
                  }}
                />
              </div>
            )}

            {zipError && (
              <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
                {zipError}
              </div>
            )}

            <button
              type="submit"
              disabled={!zipFile || !zipProjectName.trim() || importProjectZip.isPending}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-indigo-600 text-white py-2 text-xs font-medium hover:bg-indigo-700 disabled:opacity-50 transition-colors"
            >
              {importProjectZip.isPending ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  Importing ZIP...
                </>
              ) : (
                <>
                  <Upload className="w-3.5 h-3.5" />
                  Import &amp; Open Project
                </>
              )}
            </button>
          </form>

          <form
            onSubmit={(e) => void handleJoinProject(e)}
            className="bg-white rounded-xl border border-gray-200 p-5 space-y-3"
          >
            <div className="flex items-center gap-2 text-sm font-semibold text-gray-900">
              <Users className="w-4 h-4 text-emerald-600" />
              Join via Invite Code
            </div>
            <input
              type="text"
              value={joinCode}
              onChange={(e) => setJoinCode(e.target.value)}
              placeholder="Paste invite code (inv_...) or invite link"
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
            <button
              type="submit"
              disabled={!joinCode.trim()}
              className="w-full rounded-lg border border-gray-300 text-gray-800 py-2 text-xs font-medium hover:bg-gray-50 disabled:opacity-50"
            >
              Join Project
            </button>
          </form>

          {projectError && (
            <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
              {projectError}
            </div>
          )}
        </aside>
      </main>
      {helpOpen && (
        <Suspense fallback={null}>
          <HelpGuideModal open onClose={() => setHelpOpen(false)} />
        </Suspense>
      )}
    </div>
  );
};
