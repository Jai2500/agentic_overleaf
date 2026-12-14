import React from 'react';
import {
  Bot,
  Plus,
  PauseCircle,
  PlayCircle,
  Ban,
  ShieldAlert,
} from 'lucide-react';
import type { Principal, Project } from '@colatex/shared';
import { useUpdateAgent, useUpdateProjectPolicy } from '../api/queries';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { PrincipalBadge } from '../components/PrincipalBadge';

interface AgentsPanelProps {
  project: Project;
  principals: Principal[];
  principalsById: Map<string, Principal>;
}

export const AgentsPanel: React.FC<AgentsPanelProps> = ({
  project,
  principals,
  principalsById,
}) => {
  const setConnectAgentModalOpen = useWorkspaceStore((s) => s.setConnectAgentModalOpen);
  const updateAgent = useUpdateAgent(project.id);
  const updatePolicy = useUpdateProjectPolicy(project.id);

  const agents = principals.filter((p) => p.kind === 'agent');
  const globalPaused = project.policy.agents_paused;

  return (
    <div className="flex flex-col h-full">
      {/* Global Kill-Switch & Connect Header */}
      <div className="p-3 border-b border-gray-200 space-y-2 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-gray-900">Connected Agents</span>
          <button
            type="button"
            onClick={() => setConnectAgentModalOpen(true)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-600 text-white text-[11px] font-medium hover:bg-indigo-700"
          >
            <Plus className="w-3 h-3" />
            Connect Agent
          </button>
        </div>

        <button
          type="button"
          disabled={updatePolicy.isPending}
          onClick={() =>
            void updatePolicy.mutateAsync({ agents_paused: !globalPaused })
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

                {!isRevoked && (
                  <div className="flex items-center gap-1.5 pt-1 border-t border-gray-100">
                    <button
                      type="button"
                      disabled={updateAgent.isPending}
                      onClick={() =>
                        void updateAgent.mutateAsync({
                          agentId: agent.id,
                          input: { status: isPaused ? 'active' : 'paused' },
                        })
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
                        void updateAgent.mutateAsync({
                          agentId: agent.id,
                          input: { status: 'revoked' },
                        })
                      }
                      className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-200 text-[11px] text-red-700 hover:bg-red-50"
                    >
                      <Ban className="w-3 h-3" />
                      Revoke Token
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
