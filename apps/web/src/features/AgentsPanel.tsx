import React, { useState } from 'react';
import {
  Bot,
  Plus,
  PauseCircle,
  PlayCircle,
  Ban,
  ShieldAlert,
  Pencil,
  Check,
  X,
} from 'lucide-react';
import type { Principal, Project, ProjectMemberRole } from '@colatex/shared';
import { useUpdateAgent, useUpdateProjectPolicy } from '../api/queries';
import { getRoleCapabilities } from '../stores/permissions';
import { useWorkspaceStore } from '../stores/workspaceStore';
import {
  AGENT_COLOR_SWATCHES,
  AGENT_EMOJI_PRESETS,
  AGENT_HARNESS_OPTIONS,
  PrincipalBadge,
  getDefaultHarnessAvatarUrl,
  getPrincipalAvatarUrl,
  isDefaultHarnessAvatarUrl,
  type PrincipalWithAvatar,
} from '../components/PrincipalBadge';

interface AgentsPanelProps {
  project: Project;
  currentPrincipal?: Principal;
  currentUserRole?: ProjectMemberRole;
  principals: Principal[];
  principalsById: Map<string, Principal>;
}

export const AgentsPanel: React.FC<AgentsPanelProps> = React.memo(({
  project,
  currentPrincipal,
  currentUserRole,
  principals,
  principalsById,
}) => {
  const { isOwner, canManagePolicy, canManageAgents } = getRoleCapabilities(currentUserRole);
  const setConnectAgentModalOpen = useWorkspaceStore((s) => s.setConnectAgentModalOpen);
  const updateAgent = useUpdateAgent(project.id);
  const updatePolicy = useUpdateProjectPolicy(project.id);

  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editColor, setEditColor] = useState<string>(AGENT_COLOR_SWATCHES[0].hex);
  const [editAvatarUrl, setEditAvatarUrl] = useState('');
  const [editRoleTag, setEditRoleTag] = useState('');
  const [editHarnessHint, setEditHarnessHint] = useState('');
  const [editError, setEditError] = useState<string | null>(null);

  const agents = principals.filter((p) => p.kind === 'agent');
  const globalPaused = project.policy.agents_paused;

  const startEditing = (agent: Principal) => {
    setEditError(null);
    setEditingAgentId(agent.id);
    setEditName(agent.display_name);
    setEditColor(agent.avatar_color || AGENT_COLOR_SWATCHES[0].hex);
    setEditAvatarUrl(getPrincipalAvatarUrl(agent) ?? '');
    setEditRoleTag(agent.role_tag ?? '');
    setEditHarnessHint(agent.harness_hint ?? '');
  };

  const handleEditHarnessChange = (nextHarness: string) => {
    setEditHarnessHint(nextHarness);
    const trimmed = editAvatarUrl.trim();
    if (!trimmed || trimmed === 'emoji:🤖' || isDefaultHarnessAvatarUrl(trimmed)) {
      setEditAvatarUrl(getDefaultHarnessAvatarUrl(nextHarness) ?? '');
    }
  };

  const handleSaveIdentity = async (agentId: string) => {
    if (!editName.trim()) return;
    setEditError(null);
    try {
      await updateAgent.mutateAsync({
        agentId,
        input: {
          display_name: editName.trim(),
          avatar_color: editColor,
          avatar_url: editAvatarUrl.trim() || null,
          role_tag: editRoleTag.trim() || undefined,
          harness_hint: editHarnessHint.trim() || null,
        },
      });
      setEditingAgentId(null);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Failed to update agent identity');
    }
  };

  return (
    <div className="flex flex-col h-full">
      {/* Global Kill-Switch & Connect Header */}
      <div className="p-3 border-b border-gray-200 space-y-2 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-gray-900">Connected Agents</span>
          {canManageAgents && (
            <button
              type="button"
              onClick={() => setConnectAgentModalOpen(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-600 text-white text-[11px] font-medium hover:bg-indigo-700"
            >
              <Plus className="w-3 h-3" />
              Connect Agent
            </button>
          )}
        </div>

        {canManagePolicy && (
          <button
            type="button"
            disabled={updatePolicy.isPending}
            onClick={() =>
              void updatePolicy
                .mutateAsync({ agents_paused: !globalPaused })
                .catch(() => {})
            }
            className={`w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium transition-colors ${
              globalPaused
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800 hover:bg-emerald-100'
                : 'bg-red-50 border-red-200 text-red-700 hover:bg-red-100'
            }`}
          >
            {globalPaused ? (
              <>
                <PlayCircle className="w-3.5 h-3.5" />
                Resume All Project Agents
              </>
            ) : (
              <>
                <ShieldAlert className="w-3.5 h-3.5" />
                Global Kill-Switch: Pause All Agents
              </>
            )}
          </button>
        )}
      </div>

      {/* Agent Roster */}
      <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
        {agents.length === 0 ? (
          <div className="text-center py-10 text-xs text-gray-500 space-y-2">
            <Bot className="w-7 h-7 text-gray-300 mx-auto" />
            <p className="font-medium text-gray-700">Zero agents connected</p>
            <p className="text-[11px] text-gray-400">
              Connect Claude Code, Antigravity, Codex, OpenCode, or local CLI scripts via scoped tokens.
            </p>
          </div>
        ) : (
          agents.map((agent) => {
            const isPaused = agent.status === 'paused';
            const isRevoked = agent.status === 'revoked';
            const isEditing = editingAgentId === agent.id;
            const editDefaultBrandUrl = getDefaultHarnessAvatarUrl(editHarnessHint);
            const editIsImageUrl =
              /^(?:https:\/\/|data:image\/(?:png|jpeg|jpg|webp|gif);base64,)/i.test(
                editAvatarUrl.trim(),
              ) && !isDefaultHarnessAvatarUrl(editAvatarUrl);
            const previewEditedAgent: PrincipalWithAvatar = {
              ...agent,
              display_name: editName.trim() || agent.display_name,
              avatar_color: editColor,
              avatar_url: editAvatarUrl.trim() || null,
              role_tag: editRoleTag.trim() || null,
              harness_hint: editHarnessHint.trim() || null,
            };

            return (
              <div
                key={agent.id}
                className={`rounded-xl border p-3 space-y-2 bg-white ${
                  isRevoked
                    ? 'border-gray-200 opacity-60'
                    : isPaused || globalPaused
                      ? 'border-amber-200 bg-amber-50/30'
                      : 'border-gray-200'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <PrincipalBadge
                    principal={agent}
                    principalsById={principalsById}
                    size="sm"
                    showRole
                  />
                  <span
                    className={`text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded-full ${
                      isRevoked
                        ? 'bg-gray-100 text-gray-500'
                        : isPaused || globalPaused
                          ? 'bg-amber-100 text-amber-800'
                          : 'bg-emerald-50 text-emerald-700'
                    }`}
                  >
                    {isRevoked ? 'revoked' : globalPaused ? 'paused (global)' : agent.status}
                  </span>
                </div>

                <div className="text-[11px] text-gray-500 flex flex-wrap gap-x-3 gap-y-0.5 font-mono">
                  <span>@{agent.handle}</span>
                  {agent.harness_hint && <span>harness:{agent.harness_hint}</span>}
                  {agent.role_tag && <span>role:{agent.role_tag}</span>}
                </div>

                {agent.scope && (
                  <div className="text-[10px] text-gray-500 font-mono bg-gray-50 rounded px-2 py-1">
                    allow: {agent.scope.allow_paths.join(', ')}
                    {agent.scope.deny_paths.length > 0 && (
                      <> · deny: {agent.scope.deny_paths.join(', ')}</>
                    )}
                  </div>
                )}

                {!isRevoked &&
                  canManageAgents &&
                  (isOwner ||
                    (currentPrincipal !== undefined &&
                      agent.owner_user_id === currentPrincipal.id)) && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-gray-100">
                    <button
                      type="button"
                      onClick={() => (isEditing ? setEditingAgentId(null) : startEditing(agent))}
                      className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] transition-colors ${
                        isEditing
                          ? 'bg-indigo-50 border-indigo-300 text-indigo-800 font-medium'
                          : 'border-gray-200 text-gray-700 hover:bg-gray-50'
                      }`}
                    >
                      <Pencil className="w-3 h-3" />
                      {isEditing ? 'Editing' : 'Edit Identity'}
                    </button>
                    <button
                      type="button"
                      disabled={updateAgent.isPending}
                      onClick={() =>
                        void updateAgent
                          .mutateAsync({
                            agentId: agent.id,
                            input: { status: isPaused ? 'active' : 'paused' },
                          })
                          .catch(() => {})
                      }
                      className="inline-flex items-center gap-1 px-2 py-1 rounded border border-gray-200 text-[11px] text-gray-700 hover:bg-gray-50"
                    >
                      {isPaused ? (
                        <>
                          <PlayCircle className="w-3 h-3 text-emerald-600" />
                          Resume
                        </>
                      ) : (
                        <>
                          <PauseCircle className="w-3 h-3 text-amber-600" />
                          Pause
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={updateAgent.isPending}
                      onClick={() =>
                        void updateAgent
                          .mutateAsync({
                            agentId: agent.id,
                            input: { status: 'revoked' },
                          })
                          .catch(() => {})
                      }
                      className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-200 text-[11px] text-red-700 hover:bg-red-50"
                    >
                      <Ban className="w-3 h-3" />
                      Revoke Token
                    </button>
                  </div>
                )}

                {!isRevoked && isEditing && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleSaveIdentity(agent.id);
                    }}
                    style={{
                      backgroundColor: 'var(--cx-surface-subtle)',
                      borderColor: 'var(--cx-border-strong)',
                    }}
                    className="rounded-lg border p-2.5 space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-500">
                        Live Identity Preview
                      </span>
                      <div
                        style={{
                          backgroundColor: 'var(--cx-surface)',
                          borderColor: 'var(--cx-border)',
                        }}
                        className="px-2 py-0.5 rounded border max-w-full overflow-hidden"
                      >
                        <PrincipalBadge
                          principal={previewEditedAgent}
                          principalsById={principalsById}
                          size="xs"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-2">
                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                          Display Name
                        </label>
                        <input
                          value={editName}
                          onChange={(e) => setEditName(e.target.value)}
                          required
                          className="w-full rounded-md border border-gray-300 bg-white px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                        />
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                            Harness Badge
                          </label>
                          <select
                            value={editHarnessHint}
                            onChange={(e) => handleEditHarnessChange(e.target.value)}
                            className="w-full rounded-md border border-gray-300 bg-white px-2 py-1 text-[11px] focus:outline-none focus:ring-2 focus:ring-indigo-500"
                          >
                            <option value="">Default (AGENT)</option>
                            {AGENT_HARNESS_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                            Role Tag
                          </label>
                          <input
                            value={editRoleTag}
                            onChange={(e) => setEditRoleTag(e.target.value)}
                            placeholder="reviewer / coauthor"
                            className="w-full rounded-md border border-gray-300 bg-white px-2 py-1 text-[11px] focus:outline-none focus:ring-2 focus:ring-indigo-500"
                          />
                        </div>
                      </div>

                      <div>
                        <span className="block text-[10px] font-medium text-gray-600 mb-1">
                          Color &amp; Emoji
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {AGENT_COLOR_SWATCHES.map((swatch) => {
                            const active = editColor.toLowerCase() === swatch.hex.toLowerCase();
                            return (
                              <button
                                key={swatch.hex}
                                type="button"
                                onClick={() => setEditColor(swatch.hex)}
                                title={swatch.label}
                                style={{ backgroundColor: swatch.hex }}
                                className={`w-4 h-4 rounded transition-transform ${
                                  active
                                    ? 'ring-2 ring-offset-1 ring-gray-900 scale-110'
                                    : 'opacity-80 hover:opacity-100'
                                }`}
                              />
                            );
                          })}
                          <span className="w-px h-4 bg-gray-300 mx-0.5" />
                          {editDefaultBrandUrl && (
                            <button
                              type="button"
                              onClick={() => setEditAvatarUrl(editDefaultBrandUrl)}
                              title="Use official harness brand icon"
                              aria-label="Use harness brand icon"
                              aria-pressed={editAvatarUrl.trim() === editDefaultBrandUrl}
                              style={
                                editAvatarUrl.trim() === editDefaultBrandUrl
                                  ? {
                                      borderColor: editColor,
                                      backgroundColor: 'rgba(255, 255, 255, 0.96)',
                                      boxShadow: `0 0 0 1px ${editColor}`,
                                    }
                                  : {
                                      borderColor: 'var(--cx-border)',
                                      backgroundColor: 'rgba(255, 255, 255, 0.96)',
                                    }
                              }
                              className="w-5 h-5 rounded border p-0.5 flex items-center justify-center shrink-0"
                            >
                              <img
                                src={editDefaultBrandUrl}
                                alt="Brand icon"
                                className="w-full h-full object-contain"
                              />
                            </button>
                          )}
                          {AGENT_EMOJI_PRESETS.map((emoji) => {
                            const token = `emoji:${emoji}`;
                            const active = editAvatarUrl.trim() === token;
                            return (
                              <button
                                key={emoji}
                                type="button"
                                onClick={() => setEditAvatarUrl(token)}
                                style={
                                  active
                                    ? { borderColor: editColor, backgroundColor: 'var(--cx-surface)' }
                                    : { borderColor: 'var(--cx-border)', backgroundColor: 'var(--cx-surface)' }
                                }
                                className="w-5 h-5 rounded border text-[11px] flex items-center justify-center"
                              >
                                {emoji}
                              </button>
                            );
                          })}
                          <button
                            type="button"
                            onClick={() => setEditAvatarUrl('')}
                            className="px-1.5 h-5 rounded border border-gray-300 bg-white text-[10px] text-gray-600"
                          >
                            Glyph
                          </button>
                        </div>
                      </div>

                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                          Custom Image URL (optional)
                        </label>
                        <input
                          value={editIsImageUrl ? editAvatarUrl : ''}
                          onChange={(e) => setEditAvatarUrl(e.target.value)}
                          placeholder="https://... or data:image/..."
                          className="w-full rounded-md border border-gray-300 bg-white px-2 py-1 text-[11px] font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500"
                        />
                      </div>
                    </div>

                    {editError && (
                      <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1">
                        {editError}
                      </div>
                    )}

                    <div className="flex items-center justify-end gap-1.5 pt-1">
                      <button
                        type="button"
                        onClick={() => setEditingAgentId(null)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] text-gray-600 hover:text-gray-900"
                      >
                        <X className="w-3 h-3" />
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={!editName.trim() || updateAgent.isPending}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-600 text-white text-[11px] font-medium hover:bg-indigo-700 disabled:opacity-50"
                      >
                        <Check className="w-3 h-3" />
                        {updateAgent.isPending ? 'Saving...' : 'Save Identity'}
                      </button>
                    </div>
                  </form>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
});
