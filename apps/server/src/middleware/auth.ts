import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  TOKEN_PREFIXES,
  createPrefixedId,
  type AdapterKind,
  type AgentCapability,
  type AgentScopeGrant,
  type Principal,
  type RegisterAgentRequest,
  type RegisterAgentResponse,
  type RegisterHumanRequest,
} from '@colatex/shared';
import type { PrincipalWithAvatar, SqliteStore } from '../adapters/sqlite.js';
import { AppError } from '../errors.js';

export type RegisterAgentInput = RegisterAgentRequest & {
  avatar_color?: string;
  avatar_url?: string | null;
};

/**
 * Normalize a user-supplied invite code, extracting `?invite=...` or `&invite=...`
 * cleanly if the user pasted a full invite URL.
 */
export function normalizeInviteCode(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.includes('invite=')) {
    try {
      const parsed = new URL(trimmed);
      const fromUrl = parsed.searchParams.get('invite');
      if (fromUrl && fromUrl.trim()) {
        return fromUrl.trim();
      }
    } catch {
      const match = trimmed.match(/(?:^|[?&])invite=([^&#\s]+)/i);
      if (match?.[1]) {
        try {
          return decodeURIComponent(match[1]).trim();
        } catch {
          return match[1].trim();
        }
      }
    }
  }
  return trimmed;
}

/**
 * Validate optional `avatar_url`: accepts `http://`, `https://`, `data:image/`, or `emoji:<glyph>`.
 */
export function sanitizeAvatarUrl(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('data:image/') ||
    trimmed.startsWith('emoji:')
  ) {
    return trimmed;
  }
  throw new AppError(
    400,
    'invalid_avatar_url',
    'avatar_url must start with http://, https://, data:image/, or emoji:',
  );
}

export const SESSION_COOKIE_NAME = 'colatex_session';

export interface AuthContext {
  principal: Principal;
  adapter: AdapterKind;
  tokenId: string;
  tokenProjectId: string | null;
}

const AVATAR_PALETTE = [
  '#2563eb',
  '#7c3aed',
  '#059669',
  '#d97706',
  '#dc2626',
  '#0891b2',
  '#4f46e5',
  '#db2777',
];

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function pickAvatarColor(seed: string): string {
  let acc = 0;
  for (let i = 0; i < seed.length; i++) {
    acc = (acc * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[acc % AVATAR_PALETTE.length];
}

function generateRawToken(prefix: string): string {
  return `${prefix}${randomBytes(24).toString('hex')}`;
}

export class AuthService {
  private readonly sqlite: SqliteStore;

  constructor(sqlite: SqliteStore) {
    this.sqlite = sqlite;
  }

  /**
   * LAN-first Human sign-in / registration.
   * If a human with `handle` exists, verifies optional passphrase and issues a fresh session token;
   * otherwise creates a new HumanPrincipal. If `invite_code` matches a project, auto-joins as `editor`.
   */
  createOrSignInHumanSession(
    req: RegisterHumanRequest,
  ): { principal: Principal; token: string; joinedProjectId: string | null } {
    const now = new Date().toISOString();
    const existing = this.sqlite.getHumanByHandle(req.handle);
    let principal: Principal;

    if (existing) {
      if (existing.passphrase_hash && req.passphrase) {
        const expected = Buffer.from(existing.passphrase_hash, 'hex');
        const actual = Buffer.from(hashSecret(req.passphrase), 'hex');
        if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
          throw new AppError(401, 'invalid_credentials', 'Invalid passphrase for handle');
        }
      } else if (existing.passphrase_hash && !req.passphrase) {
        throw new AppError(401, 'invalid_credentials', 'Passphrase required for existing account');
      }
      if (req.display_name && req.display_name !== existing.display_name) {
        this.sqlite.updatePrincipal(existing.id, { display_name: req.display_name });
      }
      principal = this.sqlite.getPrincipalById(existing.id) ?? existing;
    } else {
      principal = {
        id: createPrefixedId('usr'),
        kind: 'human',
        handle: req.handle,
        display_name: req.display_name,
        owner_user_id: null,
        role_tag: 'editor',
        capability: 'co-editor',
        harness_hint: null,
        model_hint: null,
        avatar_color: req.avatar_color ?? pickAvatarColor(req.handle),
        status: 'active',
        created_at: now,
      };
      this.sqlite.insertPrincipal(principal, {
        passphraseHash: req.passphrase ? hashSecret(req.passphrase) : null,
      });
    }

    let joinedProjectId: string | null = null;
    if (req.invite_code) {
      const normalizedCode = normalizeInviteCode(req.invite_code);
      const project = this.sqlite.getProjectByInviteCode(normalizedCode);
      if (!project) {
        throw new AppError(404, 'invalid_invite_code', 'Invite code not found');
      }
      const existingMember = this.sqlite.getProjectMember(project.id, principal.id);
      if (!existingMember) {
        this.sqlite.upsertProjectMember(project.id, principal.id, 'editor');
      }
      joinedProjectId = project.id;
    }

    const token = generateRawToken(TOKEN_PREFIXES.SESSION);
    this.sqlite.insertSession({
      id: createPrefixedId('tok'),
      token_hash: hashSecret(token),
      token_prefix: token.slice(0, 18),
      kind: 'session',
      principal_id: principal.id,
      project_id: null,
      expires_at: null,
      revoked_at: null,
      created_at: now,
    });

    return { principal, token, joinedProjectId };
  }

  /**
   * Mint a scoped Agent Principal + `colatex_agt_...` token (SHA-256 hashed in DB).
   */
  registerAgent(
    projectId: string,
    ownerPrincipal: Principal,
    req: RegisterAgentInput,
    serverOrigin: string,
  ): RegisterAgentResponse & { principal: PrincipalWithAvatar } {
    if (ownerPrincipal.kind !== 'human') {
      throw new AppError(403, 'human_only_action', 'Only human project members can register agents');
    }

    const existing = this.sqlite.getAgentByProjectAndHandle(projectId, req.handle);
    if (existing) {
      throw new AppError(
        409,
        'handle_already_exists',
        `Agent handle @${req.handle} already exists in project ${projectId}`,
      );
    }

    // Phase 1 ships with observer | reviewer | proposer (never direct co-editor by default unless explicit)
    const capability: AgentCapability = req.capability;
    const scope: AgentScopeGrant = {
      project_id: projectId,
      allow_paths: req.scope?.allow_paths ?? ['**'],
      deny_paths: req.scope?.deny_paths ?? [],
      ...(req.scope?.allow_sections ? { allow_sections: req.scope.allow_sections } : {}),
      ...(req.scope?.co_edit_branch ? { co_edit_branch: req.scope.co_edit_branch } : {}),
      can_trigger_webhooks: req.scope?.can_trigger_webhooks ?? false,
      subscriptions: {
        mentions: req.scope?.subscriptions?.mentions ?? true,
        topics: req.scope?.subscriptions?.topics ?? [],
        paths: req.scope?.subscriptions?.paths ?? [],
        compile_diagnostics: req.scope?.subscriptions?.compile_diagnostics ?? false,
      },
    };

    const now = new Date().toISOString();
    const avatarUrl = sanitizeAvatarUrl(req.avatar_url);
    const agentPrincipal: PrincipalWithAvatar = {
      id: createPrefixedId('agt'),
      kind: 'agent',
      handle: req.handle,
      display_name: req.display_name,
      owner_user_id: ownerPrincipal.id,
      role_tag: req.role_tag ?? 'reviewer',
      capability,
      harness_hint: req.harness_hint ?? null,
      model_hint: req.model_hint ?? null,
      avatar_color: req.avatar_color?.trim() || pickAvatarColor(`agt:${projectId}:${req.handle}`),
      avatar_url: avatarUrl,
      status: 'active',
      scope,
      created_at: now,
    };

    this.sqlite.insertPrincipal(agentPrincipal, { projectId });

    const agentToken = generateRawToken(TOKEN_PREFIXES.AGENT);
    this.sqlite.insertSession({
      id: createPrefixedId('tok'),
      token_hash: hashSecret(agentToken),
      token_prefix: agentToken.slice(0, 18),
      kind: 'agent',
      principal_id: agentPrincipal.id,
      project_id: projectId,
      expires_at: null,
      revoked_at: null,
      created_at: now,
    });

    const normalizedOrigin = serverOrigin.replace(/\/+$/, '');
    const mcpUrl = `${normalizedOrigin}/mcp?project=${encodeURIComponent(projectId)}`;

    return {
      principal: agentPrincipal,
      agent_token: agentToken,
      mcp_config: {
        mcpServers: {
          [`colatex-${req.handle}`]: {
            type: 'http',
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${agentToken}`,
            },
          },
        },
      },
      cli_command: `colatex workspace open --hub ${normalizedOrigin} --project ${projectId} --token ${agentToken}`,
    };
  }

  /**
   * Revoke a single session/bearer token in SQLite so it can never be reused after logout.
   */
  revokeSessionToken(rawToken: string | null | undefined): boolean {
    if (!rawToken || !rawToken.trim()) return false;
    return this.sqlite.revokeSessionByHash(hashSecret(rawToken.trim()));
  }

  /**
   * Authenticate a raw token (Bearer or Cookie) and return an `AuthContext`.
   */
  authenticateToken(rawToken: string | null | undefined, adapter: AdapterKind): AuthContext {
    if (!rawToken || !rawToken.trim()) {
      throw new AppError(401, 'unauthorized', 'Authentication token required');
    }

    const token = rawToken.trim();
    const session = this.sqlite.getSessionByTokenHash(hashSecret(token));
    if (!session) {
      throw new AppError(401, 'invalid_token', 'Invalid or unknown authentication token');
    }
    if (session.revoked_at) {
      throw new AppError(401, 'token_revoked', 'Authentication token has been revoked');
    }
    if (session.expires_at && Date.parse(session.expires_at) <= Date.now()) {
      throw new AppError(401, 'token_expired', 'Authentication token has expired');
    }

    const principal = this.sqlite.getPrincipalById(session.principal_id);
    if (!principal) {
      throw new AppError(401, 'principal_not_found', 'Principal associated with token not found');
    }
    if (principal.status === 'revoked') {
      throw new AppError(401, 'principal_revoked', 'Principal has been revoked');
    }

    return {
      principal,
      adapter,
      tokenId: session.id,
      tokenProjectId: session.project_id,
    };
  }

  /**
   * Extract Bearer token or session cookie from HTTP headers/cookies/query.
   */
  extractTokenFromRequest(headers: {
    authorization?: string;
    cookie?: string;
  }, cookies?: Record<string, string | undefined>, queryToken?: string): string | null {
    const authHeader = headers.authorization;
    if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
      return authHeader.slice(7).trim();
    }
    if (cookies && cookies[SESSION_COOKIE_NAME]) {
      return cookies[SESSION_COOKIE_NAME] ?? null;
    }
    if (headers.cookie) {
      for (const pair of headers.cookie.split(';')) {
        const idx = pair.indexOf('=');
        if (idx === -1) continue;
        const k = pair.slice(0, idx).trim();
        if (k === SESSION_COOKIE_NAME) {
          return decodeURIComponent(pair.slice(idx + 1).trim());
        }
      }
    }
    if (queryToken && queryToken.trim()) {
      return queryToken.trim();
    }
    return null;
  }
}
