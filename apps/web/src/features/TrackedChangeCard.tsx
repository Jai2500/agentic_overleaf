import React from 'react';
import { AlertTriangle, Check, X, MapPin } from 'lucide-react';
import type { ResolvedTrackedChange } from '../editor/trackChanges';
import { PrincipalAvatar } from '../components/PrincipalBadge';

interface TrackedChangeCardProps {
  change: ResolvedTrackedChange;
  isActive: boolean;
  canEdit?: boolean;
  showConnectorLine?: boolean;
  onSelect: () => void;
  onJumpToLine: () => void;
  onAccept: () => void;
  onReject: () => void;
}

export const TrackedChangeCard: React.FC<TrackedChangeCardProps> = ({
  change,
  isActive,
  canEdit = false,
  showConnectorLine = false,
  onSelect,
  onJumpToLine,
  onAccept,
  onReject,
}) => {
  const isStale = Boolean(change.staleAfterMerge) || Boolean(change.targetTextMismatched);

  const kindMeta = isStale
    ? {
        label: 'Stale',
        badgeCls: 'bg-amber-50 text-amber-800 border-amber-300',
        accentColor: '#d97706',
      }
    : change.kind === 'insert'
      ? {
          label: 'Inserted',
          badgeCls: 'bg-emerald-50 text-emerald-800 border-emerald-200',
          accentColor: '#10b981',
        }
      : change.kind === 'delete'
        ? {
            label: 'Deleted',
            badgeCls: 'bg-red-50 text-red-700 border-red-200',
            accentColor: '#ef4444',
          }
        : {
            label: 'Replaced',
            badgeCls: 'bg-indigo-50 text-indigo-800 border-indigo-200',
            accentColor: '#4f46e5',
          };

  return (
    <div
      onClick={onSelect}
      style={{
        borderLeftColor: kindMeta.accentColor,
      }}
      className={`relative rounded-xl border border-l-3 bg-white p-2.5 space-y-2 transition-all cursor-pointer ${
        isActive
          ? 'border-emerald-500 ring-1 ring-emerald-300/60 shadow-sm'
          : 'border-gray-200 hover:border-gray-300'
      }`}
    >
      {showConnectorLine && (
        <span
          aria-hidden="true"
          style={{ backgroundColor: kindMeta.accentColor }}
          className="pointer-events-none absolute -left-3 top-3.5 w-2.5 h-0.5 rounded-full opacity-70"
        />
      )}

      {/* Header: Author + Kind Badge + Line Pill */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <PrincipalAvatar
            kind="human"
            displayName={change.authorName}
            color={change.authorColor}
            size="xs"
          />
          <span className="text-[11px] font-medium text-gray-900 truncate">
            {change.authorName}
          </span>
          <span
            className={`text-[9px] font-semibold uppercase tracking-wide px-1.5 py-0.2 rounded border shrink-0 ${kindMeta.badgeCls}`}
          >
            {kindMeta.label}
          </span>
        </div>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onJumpToLine();
          }}
          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-gray-100 border border-gray-200 font-mono text-[10px] text-gray-600 hover:text-indigo-700 hover:border-indigo-300 shrink-0"
          title={`Jump to ${change.filePath}:${change.line}`}
        >
          <MapPin className="w-2.5 h-2.5" />
          Ln {change.line}
        </button>
      </div>

      {isStale && (
        <div className="rounded-lg bg-amber-50 border border-amber-200 px-2 py-1.5 text-[10.5px] text-amber-800 flex items-start gap-1.5 leading-snug">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>
            <strong>Target text changed after merge.</strong> Review the updated source before
            discarding this suggestion so newly merged text isn&apos;t overwritten.
          </span>
        </div>
      )}

      {/* Preview Snippet */}
      <div
        style={{
          backgroundColor: 'var(--cx-surface-subtle)',
          borderColor: 'var(--cx-border)',
        }}
        className="rounded-lg border px-2 py-1.5 font-mono text-[11px] leading-snug break-words space-y-1"
      >
        {change.deletedText && (
          <div className="line-through text-red-700 bg-red-50/80 px-1 py-0.5 rounded-xs">
            {change.deletedText.length > 140
              ? `${change.deletedText.slice(0, 140)}…`
              : change.deletedText}
          </div>
        )}
        {change.insertedText && (
          <div className="underline decoration-emerald-500 text-emerald-800 bg-emerald-50/80 px-1 py-0.5 rounded-xs">
            {change.insertedText.length > 140
              ? `${change.insertedText.slice(0, 140)}…`
              : change.insertedText}
          </div>
        )}
      </div>

      {/* 1-Click Accept / Reject Actions */}
      <div className="flex items-center justify-between gap-2 pt-0.5">
        <span className="text-[10px] text-gray-400">
          {new Date(change.updatedAt).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          })}
        </span>
        {canEdit && (
          <div className="flex items-center gap-1.5">
            {isStale ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onReject();
                }}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-amber-300 bg-amber-50 text-amber-800 hover:bg-red-50 hover:text-red-700 hover:border-red-200 text-[10.5px] font-medium transition-colors"
                title="Discard stale tracked change without modifying canonical source"
              >
                <X className="w-3 h-3" />
                Discard
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onAccept();
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-600 text-white text-[10.5px] font-medium hover:bg-emerald-700 transition-colors"
                  title="Accept tracked change into LaTeX source"
                >
                  <Check className="w-3 h-3" />
                  Accept
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onReject();
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-gray-200 bg-white text-gray-700 hover:bg-red-50 hover:text-red-700 hover:border-red-200 text-[10.5px] font-medium transition-colors"
                  title="Reject tracked change"
                >
                  <X className="w-3 h-3" />
                  Reject
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
