import React, { useEffect, useState } from 'react';
import { Bot, Sparkles } from 'lucide-react';
import type { Principal } from '@colatex/shared';

export type PrincipalWithAvatar = Principal & {
  avatar_url?: string | null;
};

export const AGENT_COLOR_SWATCHES = [
  { label: 'Terracotta', hex: '#D97757' },
  { label: 'Indigo', hex: '#4F46E5' },
  { label: 'Emerald', hex: '#059669' },
  { label: 'Cyan', hex: '#0891B2' },
  { label: 'Violet', hex: '#7C3AED' },
  { label: 'Rose', hex: '#E11D48' },
] as const;

export const AGENT_EMOJI_PRESETS = ['🤖', '✨', '🔬', '📝', '🧠', '⚡'] as const;

export const DEFAULT_HARNESS_AVATAR_URLS = {
  'claude-code':
    'https://thumb.wikimedia.org/wikipedia/commons/thumb/5/58/Claude-ai-icon.svg/1280px-Claude-ai-icon.svg.png?utm_source=commons.wikimedia.org&utm_campaign=index&utm_content=thumbnail',
  codex:
    'https://thumb.wikimedia.org/wikipedia/commons/thumb/1/13/ChatGPT-Logo.png/1280px-ChatGPT-Logo.png?utm_source=commons.wikimedia.org&utm_campaign=index&utm_content=thumbnail',
  antigravity:
    'https://antigravity.google/assets/image/brand/antigravity-icon__full-color.png',
} as const;

export function getDefaultHarnessAvatarUrl(harnessHint?: string | null): string | null {
  const normalized = harnessHint?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'claude-code' || normalized === 'claude') {
    return DEFAULT_HARNESS_AVATAR_URLS['claude-code'];
  }
  if (normalized === 'codex' || normalized === 'openai') {
    return DEFAULT_HARNESS_AVATAR_URLS.codex;
  }
  if (normalized === 'antigravity' || normalized === 'agy') {
    return DEFAULT_HARNESS_AVATAR_URLS.antigravity;
  }
  return null;
}

export function isDefaultHarnessAvatarUrl(avatarUrl?: string | null): boolean {
  const trimmed = avatarUrl?.trim();
  if (!trimmed) return false;
  return (Object.values(DEFAULT_HARNESS_AVATAR_URLS) as readonly string[]).includes(trimmed);
}

export const AGENT_HARNESS_OPTIONS = [
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'antigravity', label: 'Antigravity (agy)' },
  { value: 'codex', label: 'Codex CLI' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'cli', label: 'Local CLI / Aider' },
  { value: 'custom', label: 'Custom Script / LangGraph' },
] as const;

export type ParsedAvatar =
  | { kind: 'image'; src: string }
  | { kind: 'emoji'; emoji: string }
  | { kind: 'glyph' };

export const MAX_AVATAR_HTTPS_URL_LENGTH = 2_048;
export const MAX_AVATAR_DATA_URI_LENGTH = 65_536;

const RASTER_DATA_URI_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i;

export function parseAvatarUrl(avatarUrl?: string | null): ParsedAvatar {
  const trimmed = avatarUrl?.trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) return { kind: 'glyph' };

  if (/^https:\/\//i.test(trimmed)) {
    if (trimmed.length > MAX_AVATAR_HTTPS_URL_LENGTH) return { kind: 'glyph' };
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' && parsed.hostname && !parsed.username && !parsed.password) {
        return { kind: 'image', src: parsed.toString() };
      }
    } catch {
      return { kind: 'glyph' };
    }
    return { kind: 'glyph' };
  }

  if (trimmed.length <= MAX_AVATAR_DATA_URI_LENGTH) {
    const dataMatch = RASTER_DATA_URI_RE.exec(trimmed);
    if (dataMatch && dataMatch[1].replace(/\s+/g, '').length > 0) {
      return { kind: 'image', src: trimmed };
    }
  }

  if (trimmed.startsWith('emoji:')) {
    const emoji = trimmed.slice('emoji:'.length).trim();
    if (emoji && emoji.length <= 32) return { kind: 'emoji', emoji };
  }
  return { kind: 'glyph' };
}

export function getPrincipalAvatarUrl(
  principal: Principal | null | undefined,
): string | null {
  if (!principal) return null;
  const raw = (principal as PrincipalWithAvatar).avatar_url;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

interface PrincipalBadgeProps {
  principal?: PrincipalWithAvatar | null;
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
  avatarUrl?: string | null;
  harnessHint?: string | null;
  size?: 'xs' | 'sm';
  title?: string;
}> = ({
  kind,
  displayName,
  color = '#4F46E5',
  avatarUrl = null,
  harnessHint = null,
  size = 'sm',
  title,
}) => {
  const [imgError, setImgError] = useState(false);

  const effectiveAvatarUrl =
    avatarUrl?.trim()
      ? avatarUrl.trim()
      : kind === 'agent'
        ? getDefaultHarnessAvatarUrl(harnessHint)
        : null;

  useEffect(() => {
    setImgError(false);
  }, [effectiveAvatarUrl]);

  const parsed = parseAvatarUrl(effectiveAvatarUrl);
  const initials = displayName
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');

  const dim = size === 'xs' ? 'w-5 h-5 text-[9px]' : 'w-6 h-6 text-[10px]';
  const iconDim = size === 'xs' ? 'w-3 h-3' : 'w-3.5 h-3.5';

  if (kind === 'agent') {
    const tintBg = `color-mix(in srgb, ${color} 16%, var(--cx-surface, #ffffff))`;
    const tintBorder = `color-mix(in srgb, ${color} 55%, var(--cx-border, #d1d5db))`;

    if (parsed.kind === 'image' && !imgError) {
      return (
        <span
          title={title ?? displayName}
          style={{ borderColor: tintBorder, backgroundColor: 'rgba(255, 255, 255, 0.95)' }}
          className={`inline-flex items-center justify-center ${dim} rounded-lg border overflow-hidden shrink-0 p-0.5`}
        >
          <img
            src={parsed.src}
            alt={displayName}
            referrerPolicy="no-referrer"
            onError={() => setImgError(true)}
            className="w-full h-full object-contain"
          />
        </span>
      );
    }

    if (parsed.kind === 'emoji') {
      return (
        <span
          title={title ?? displayName}
          style={{ backgroundColor: tintBg, borderColor: tintBorder }}
          className={`inline-flex items-center justify-center ${dim} rounded-lg border shrink-0 leading-none select-none ${
            size === 'xs' ? 'text-[11px]' : 'text-[13px]'
          }`}
        >
          {parsed.emoji}
        </span>
      );
    }

    const useSparkles =
      !harnessHint || harnessHint === 'antigravity' || harnessHint === 'cursor';

    return (
      <span
        title={title ?? displayName}
        style={{ backgroundColor: tintBg, borderColor: tintBorder, color }}
        className={`inline-flex items-center justify-center ${dim} rounded-lg border font-semibold shrink-0 relative`}
      >
        {useSparkles ? (
          <Sparkles className={iconDim} />
        ) : (
          <Bot className={iconDim} />
        )}
      </span>
    );
  }

  if (parsed.kind === 'image' && !imgError) {
    return (
      <span
        title={title ?? displayName}
        className={`inline-flex items-center justify-center ${dim} rounded-full overflow-hidden shrink-0 ring-2 ring-white`}
      >
        <img
          src={parsed.src}
          alt={displayName}
          referrerPolicy="no-referrer"
          onError={() => setImgError(true)}
          className="w-full h-full object-cover"
        />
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
  const color = principal?.avatar_color || '#4F46E5';
  const avatarUrl = getPrincipalAvatarUrl(principal);
  const agentTag = principal?.harness_hint?.trim() || 'AGENT';

  return (
    <span className="inline-flex items-center gap-1.5 min-w-0">
      <PrincipalAvatar
        kind={kind}
        displayName={principal?.display_name ?? fallbackId ?? 'User'}
        color={color}
        avatarUrl={avatarUrl}
        harnessHint={principal?.harness_hint}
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
      {kind === 'agent' && (
        <span
          style={{
            backgroundColor: `color-mix(in srgb, ${color} 14%, var(--cx-surface, #ffffff))`,
            borderColor: `color-mix(in srgb, ${color} 45%, var(--cx-border, #d1d5db))`,
            color,
          }}
          className="shrink-0 font-mono text-[9px] font-semibold uppercase tracking-wide px-1.5 py-0.2 rounded border leading-tight"
          title={`External Agent (${agentTag})`}
        >
          {agentTag}
        </span>
      )}
      {showRole && principal?.kind === 'agent' && principal.capability && (
        <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">
          {principal.capability}
        </span>
      )}
    </span>
  );
};
