import { useEffect } from 'react';
import { isShortcutTargetEditable } from './triageQueue';

export interface OrchestrationShortcutHandlers {
  enabled: boolean;
  canEdit: boolean;
  hasAgents: boolean;
  onNextItem: () => void;
  onPrevItem: () => void;
  onAccept: () => void;
  onDiscuss: () => void;
  onReject: () => void;
  onOpenClashResolver: () => void;
  onTogglePdfCompanion: () => void;
  onToggleEditorCompanion: () => void;
  onJumpToCoWritingEditor: () => void;
  onToggleDiffLens: () => void;
  onToggleDiffLayout: () => void;
  onPrevFile: () => void;
  onNextFile: () => void;
  onMarkFileReviewed: () => void;
  onSwitchNavTab: (tab: 'queue' | 'sections' | 'fleet') => void;
  onToggleShortcutHelp: () => void;
  onEscape: () => void;
}

export const ORCHESTRATION_SHORTCUT_REFERENCE: ReadonlyArray<{
  keys: string;
  label: string;
  editorOnly?: boolean;
}> = [
  { keys: 'j / k', label: 'Next / previous item in Triage Queue' },
  { keys: 'a', label: 'Accept selected proposal', editorOnly: true },
  { keys: 'd', label: 'Focus linked Discussion composer' },
  { keys: 'x', label: 'Reject selected proposal', editorOnly: true },
  { keys: 'c', label: 'Open 3-Way Clash Resolver', editorOnly: true },
  { keys: 'p', label: 'Toggle PDF / Visual Diff companion' },
  { keys: 'e / Shift+E', label: 'Peek Live Editor / jump to Co-Writing' },
  { keys: 'l / s', label: 'Toggle Merge Lens / Split vs Unified diff' },
  { keys: '[ / ]', label: 'Previous / next file in proposal' },
  { keys: 'v', label: 'Mark active file Reviewed and advance' },
  { keys: '1 / 2 / 3', label: 'Switch left nav: Queue / Sections / Fleet' },
  { keys: '?', label: 'Show / hide keyboard shortcuts' },
];

export function useOrchestrationShortcuts(handlers: OrchestrationShortcutHandlers): void {
  useEffect(() => {
    if (!handlers.enabled) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Escape') {
        handlers.onEscape();
        return;
      }
      if (isShortcutTargetEditable(e.target)) return;

      const key = e.key;
      if (key === 'j' || key === 'ArrowDown') {
        e.preventDefault();
        handlers.onNextItem();
      } else if (key === 'k' || key === 'ArrowUp') {
        e.preventDefault();
        handlers.onPrevItem();
      } else if (key === 'a' && handlers.canEdit) {
        e.preventDefault();
        handlers.onAccept();
      } else if (key === 'd') {
        e.preventDefault();
        handlers.onDiscuss();
      } else if (key === 'x' && handlers.canEdit) {
        e.preventDefault();
        handlers.onReject();
      } else if (key === 'c' && handlers.canEdit) {
        e.preventDefault();
        handlers.onOpenClashResolver();
      } else if (key === 'p') {
        e.preventDefault();
        handlers.onTogglePdfCompanion();
      } else if (key === 'E' && e.shiftKey) {
        e.preventDefault();
        handlers.onJumpToCoWritingEditor();
      } else if (key === 'e') {
        e.preventDefault();
        handlers.onToggleEditorCompanion();
      } else if (key === 'l') {
        e.preventDefault();
        handlers.onToggleDiffLens();
      } else if (key === 's') {
        e.preventDefault();
        handlers.onToggleDiffLayout();
      } else if (key === '[') {
        e.preventDefault();
        handlers.onPrevFile();
      } else if (key === ']') {
        e.preventDefault();
        handlers.onNextFile();
      } else if (key === 'v') {
        e.preventDefault();
        handlers.onMarkFileReviewed();
      } else if (key === '1') {
        e.preventDefault();
        handlers.onSwitchNavTab('queue');
      } else if (key === '2') {
        e.preventDefault();
        handlers.onSwitchNavTab('sections');
      } else if (key === '3' && handlers.hasAgents) {
        e.preventDefault();
        handlers.onSwitchNavTab('fleet');
      } else if (key === '?') {
        e.preventDefault();
        handlers.onToggleShortcutHelp();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handlers]);
}
