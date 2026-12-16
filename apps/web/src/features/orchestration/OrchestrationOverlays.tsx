import React from 'react';
import {
  MessagesSquare,
  FileText,
  Code2,
  X,
  Keyboard,
} from 'lucide-react';
import type { OrchestrationCompanionTab } from '../../stores/workspaceStore';
import { ORCHESTRATION_SHORTCUT_REFERENCE } from './useOrchestrationShortcuts';

interface OrchestrationCompanionHeaderProps {
  activeTab: OrchestrationCompanionTab;
  onSelectTab: (tab: OrchestrationCompanionTab) => void;
  onClose: () => void;
}

export const OrchestrationCompanionHeader: React.FC<OrchestrationCompanionHeaderProps> = ({
  activeTab,
  onSelectTab,
  onClose,
}) => {
  const tabs: Array<{
    id: OrchestrationCompanionTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    title: string;
  }> = [
    {
      id: 'discussion',
      label: 'Discussion',
      icon: MessagesSquare,
      title: 'Coupled Discussion & Thread Summary (d)',
    },
    {
      id: 'pdf',
      label: 'PDF / Diff',
      icon: FileText,
      title: 'Live PDF & Visual Diff Preview (p)',
    },
    {
      id: 'editor',
      label: 'Editor',
      icon: Code2,
      title: 'Live LaTeX Editor Peek (e)',
    },
  ];

  return (
    <div
      style={{
        backgroundColor: 'var(--cx-surface)',
        borderColor: 'var(--cx-border)',
      }}
      className="h-9 px-2 border-b flex items-center justify-between gap-1.5 shrink-0 select-none"
    >
      <div
        className="inline-flex items-center rounded-md bg-gray-100 p-0.5 text-[11px]"
        role="tablist"
        aria-label="Context Companion Tabs"
      >
        {tabs.map((t) => {
          const Icon = t.icon;
          const active = activeTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              title={t.title}
              onClick={() => onSelectTab(t.id)}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded font-medium whitespace-nowrap transition-colors ${
                active
                  ? 'bg-white text-gray-900 shadow-2xs'
                  : 'text-gray-500 hover:text-gray-800'
              }`}
            >
              <Icon className="w-3 h-3 shrink-0" />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        onClick={onClose}
        className="p-1 rounded hover:bg-gray-100 text-gray-500 hover:text-gray-800 transition-colors"
        aria-label="Collapse companion pane"
        title="Collapse companion pane"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
};

export const OrchestrationShortcutsModal: React.FC<{
  open: boolean;
  canEdit: boolean;
  onClose: () => void;
}> = ({ open, canEdit, onClose }) => {
  if (!open) return null;

  const items = ORCHESTRATION_SHORTCUT_REFERENCE.filter((s) => canEdit || !s.editorOnly);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Orchestration Keyboard Shortcuts"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          backgroundColor: 'var(--cx-surface)',
          borderColor: 'var(--cx-border)',
          color: 'var(--cx-text)',
        }}
        className="w-full max-w-md rounded-2xl border shadow-xl overflow-hidden"
      >
        <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between">
          <div className="inline-flex items-center gap-2 text-xs font-semibold">
            <Keyboard className="w-4 h-4 text-indigo-600" />
            <span>Orchestration Keyboard Shortcuts</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-gray-100 text-gray-500"
            aria-label="Close shortcuts"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 divide-y divide-gray-100 text-xs">
          {items.map((row) => (
            <div key={row.keys} className="py-1.5 flex items-center justify-between gap-4">
              <span className="text-gray-700">{row.label}</span>
              <kbd className="px-2 py-0.5 rounded border border-gray-300 bg-gray-50 font-mono text-[11px] text-gray-800 shrink-0">
                {row.keys}
              </kbd>
            </div>
          ))}
        </div>

        <div className="px-4 py-2.5 bg-gray-50 border-t border-gray-200 text-[11px] text-gray-500">
          Shortcuts automatically pause while typing in inputs, discussions, or the LaTeX editor.
        </div>
      </div>
    </div>
  );
};
