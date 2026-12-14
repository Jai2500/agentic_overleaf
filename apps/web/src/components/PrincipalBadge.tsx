import React from 'react';
import { Sparkles } from 'lucide-react';
import type { Principal } from '@colatex/shared';

interface PrincipalBadgeProps {
  principal?: Principal | null;
  principalsById?: Map<string, Principal>;
  fallbackId?: string;
  size?: 'xs' | 'sm';
  showRole?: boolean;
}

export function formatPrincipalLabel(
  principal: Principal | null | undefined,
  principalsById?: Map<string, Principal>,
  fallbackId?: string,
): string {
  if (!principal) return fallbackId ?? 'Unknown';
  if (principal.kind === 'agent') {
    const owner = principal.owner_user_id ? principalsById?.get(principal.owner_user_id) : null;
    return owner ? `${principal.display_name} · ${owner.display_name}` : `${principal.display_name} · Agent`;
  }
  return principal.display_name;
}

export const PrincipalAvatar: React.FC<{
  kind: 'human' | 'agent';
  displayName: string;
  color?: string;
  size?: 'xs' | 'sm';
  title?: string;
}> = ({ kind, displayName, color = '#4F46E5', size = 'sm', title }) => {
  const initials = displayName
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');

  const dim = size === 'xs' ? 'w-5 h-5 text-[9px]' : 'w-6 h-6 text-[10px]';

  if (kind === 'agent') {
    return (
      <span
        title={title ?? displayName}
        className={`inline-flex items-center justify-center ${dim} rounded-md border border-slate-300 bg-slate-100 text-slate-700 font-semibold shrink-0 relative`}
      >
        <Sparkles className={size === 'xs' ? 'w-2.5 h-2.5 text-indigo-600' : 'w-3 h-3 text-indigo-600'} />
      </span>
    );
  }

  return (
    <span
      title={title ?? displayName}
      style={{ backgroundColor: color }}
      className={`inline-flex items-center justify-center ${dim} rounded-full text-white font-semibold shrink-0 ring-2 ring-white`}
    >
      {initials || 'U'}
    </span>
  );
};

export const PrincipalBadge: React.FC<PrincipalBadgeProps> = ({
  principal,
  principalsById,
  fallbackId,
  size = 'sm',
  showRole = false,
}) => {
  const label = formatPrincipalLabel(principal, principalsById, fallbackId);
  const kind = principal?.kind ?? 'human';

  return (
    <span className="inline-flex items-center gap-1.5 min-w-0">
      <PrincipalAvatar
        kind={kind}
        displayName={principal?.display_name ?? fallbackId ?? 'User'}
        color={principal?.avatar_color}
        size={size}
        title={label}
      />
      <span
        className={`truncate ${
          size === 'xs' ? 'text-[11px]' : 'text-xs'
        } font-medium ${kind === 'agent' ? 'text-slate-700' : 'text-gray-900'}`}
      >
        {label}
      </span>
      {showRole && principal?.kind === 'agent' && principal.capability && (
        <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">
          {principal.capability}
        </span>
      )}
    </span>
  );
};
