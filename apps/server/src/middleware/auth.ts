import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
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
 * Validate optional `avatar_url`: accepts `https://` (no credentials or control chars),
 * safe raster `data:image/(png|jpeg|jpg|webp|gif);base64,<b64>`, or `emoji:<glyph>`.
 * Rejects `http://` and `data:image/svg+xml` (stored XSS vector).
 */
const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export function sanitizeAvatarUrl(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new AppError(400, 'invalid_avatar_url', 'avatar_url contains invalid control characters');
  }
  if (trimmed.startsWith('https://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new AppError(400, 'invalid_avatar_url', 'avatar_url is not a valid https:// URL');
    }
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
      throw new AppError(
        400,
        'invalid_avatar_url',
        'avatar_url https:// URL must have a valid host and must not embed credentials',
      );
    }
    return parsed.toString();
  }
  if (SAFE_DATA_IMAGE_RE.test(trimmed) || trimmed.startsWith('emoji:')) {
    return trimmed;
  }
  throw new AppError(
    400,
    'invalid_avatar_url',
    'avatar_url must be a valid https:// URL, data:image/(png|jpeg|jpg|webp|gif);base64,..., or emoji:',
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

const DUMMY_SCRYPT_HASH = `scrypt:00112233445566778899aabbccddeeff:${'00'.repeat(32)}`;
const scryptAsync = promisify(scrypt);
const SCRYPT_MAX_CONCURRENT = 4;
const SCRYPT_MAX_WAITERS = 64;
let activeScryptOps = 0;
let peakActiveScryptOps = 0;
const scryptWaiters: Array<() => void> = [];

export function getPeakActiveScryptOpsForTest(): number {
  return peakActiveScryptOps;
}

export function resetPeakActiveScryptOpsForTest(): void {
  peakActiveScryptOps = activeScryptOps;
}

async function runBoundedScrypt(passphrase: string, salt: Buffer, keylen: number): Promise<Buffer> {
  if (activeScryptOps >= SCRYPT_MAX_CONCURRENT) {
    if (scryptWaiters.length >= SCRYPT_MAX_WAITERS) {
      throw new AppError(503, 'auth_busy', 'Authentication service busy; retry shortly');
    }
    await new Promise<void>((resolve) => scryptWaiters.push(resolve));
  } else {
    activeScryptOps += 1;
    if (activeScryptOps > peakActiveScryptOps) {
      peakActiveScryptOps = activeScryptOps;
    }
  }
  try {
    return (await scryptAsync(passphrase, salt, keylen)) as Buffer;
  } finally {
    const next = scryptWaiters.shift();
    if (next) {
      // Direct slot handoff: activeScryptOps stays constant so new arrivals cannot exceed SCRYPT_MAX_CONCURRENT
      next();
    } else {
      activeScryptOps -= 1;
    }
  }
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export async function hashPassphrase(passphrase: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await runBoundedScrypt(passphrase, salt, 32);
  return `scrypt:${salt.toString('hex')}:${derived.toString('hex')}`;
}

export async function verifyPassphrase(
  passphrase: string,
  storedHash: string,
): Promise<{ valid: boolean; needsUpgrade: boolean }> {
  if (storedHash.startsWith('scrypt:')) {
    const parts = storedHash.split(':');
    if (parts.length !== 3) return { valid: false, needsUpgrade: false };
    const [, saltHex, derivedHex] = parts;
    if (!saltHex || !derivedHex || saltHex.length % 2 !== 0 || derivedHex.length % 2 !== 0) {
      return { valid: false, needsUpgrade: false };
    }
    try {
      const salt = Buffer.from(saltHex, 'hex');
      const expected = Buffer.from(derivedHex, 'hex');
      const actual = await runBoundedScrypt(passphrase, salt, expected.length);
      const valid = expected.length === actual.length && timingSafeEqual(expected, actual);
      return { valid, needsUpgrade: false };
    } catch (err) {
      if (err instanceof AppError) throw err;
      return { valid: false, needsUpgrade: false };
    }
  }

  // Legacy unsalted SHA-256 hex compatibility (auto-upgraded to scrypt on valid login)
  try {
    const expected = Buffer.from(storedHash, 'hex');
    const actual = Buffer.from(hashSecret(passphrase), 'hex');
    const valid = expected.length > 0 && expected.length === actual.length && timingSafeEqual(expected, actual);
    return { valid, needsUpgrade: valid };
  } catch {
    return { valid: false, needsUpgrade: false };
  }
}

function constantTimeSecretEqual(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

export interface AuthServiceOptions {
  accessSecret?: string;
  inviteOnly?: boolean;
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
  private readonly accessSecret: string | null;
  private readonly inviteOnly: boolean;

  constructor(sqlite: SqliteStore, options?: AuthServiceOptions) {
    this.sqlite = sqlite;
    this.accessSecret = options?.accessSecret?.trim() || null;
    this.inviteOnly = Boolean(options?.inviteOnly);
  }

  /**
   * LAN-first Human sign-in / registration.
   * If a human with `handle` exists, requires a valid passphrase (blocks passwordless account
   * takeover with `403 passphrase_required`); otherwise creates a new HumanPrincipal (enforcing
   * optional `accessSecret` / `inviteOnly` gate). If `invite_code` matches a project, auto-joins as `editor`.
   */
  async createOrSignInHumanSession(
    req: RegisterHumanRequest & { access_secret?: string },
    opts?: { accessSecretHeader?: string },
  ): Promise<{ principal: Principal; token: string; joinedProjectId: string | null }> {
    const now = new Date().toISOString();

    // Pre-resolve optional invite code & access secret BEFORE revealing handle existence
    const normalizedInvite = req.invite_code ? normalizeInviteCode(req.invite_code) : '';
    const invitedEntry = normalizedInvite
      ? this.sqlite.getProjectInviteByCode(normalizedInvite)
      : null;
    const invitedProject = invitedEntry?.project ?? null;
    const invitedRole = invitedEntry?.role ?? 'editor';
    const suppliedSecret = (req.access_secret ?? opts?.accessSecretHeader ?? '').trim();
    const hasValidSecret =
      Boolean(this.accessSecret) &&
      suppliedSecret.length > 0 &&
      constantTimeSecretEqual(suppliedSecret, this.accessSecret!);
    const hasValidInvite = Boolean(invitedProject);

    // On gated servers (accessSecret / inviteOnly), if caller supplies neither passphrase
    // nor a valid access_secret/invite_code, reject immediately without leaking whether handle exists.
    if ((this.accessSecret || this.inviteOnly) && !req.passphrase && !hasValidSecret && !hasValidInvite) {
      throw new AppError(
        403,
        'access_secret_required',
        this.accessSecret
          ? 'A valid server access secret or project invite code is required to create an account'
          : 'A valid project invite code is required to create an account on this invite-only server',
      );
    }

    const existing = this.sqlite.getHumanByHandle(req.handle);
    let principal: Principal;

    if (existing) {
      if (!existing.passphrase_hash) {
        throw new AppError(
          403,
          'passphrase_required',
          'This handle already exists without a passphrase; pick a different handle or sign in with an existing session.',
        );
      }
      if (!req.passphrase) {
        throw new AppError(401, 'invalid_credentials', 'Passphrase required for existing account');
      }
      const verified = await verifyPassphrase(req.passphrase, existing.passphrase_hash);
      if (!verified.valid) {
        throw new AppError(401, 'invalid_credentials', 'Invalid handle or passphrase');
      }
      if (verified.needsUpgrade) {
        this.sqlite.updatePrincipalPassphraseHash(existing.id, await hashPassphrase(req.passphrase));
      }
      if (req.display_name && req.display_name !== existing.display_name) {
        this.sqlite.updatePrincipal(existing.id, { display_name: req.display_name });
      }
      principal = this.sqlite.getPrincipalById(existing.id) ?? existing;
    } else {
      if ((this.accessSecret || this.inviteOnly) && !hasValidSecret && !hasValidInvite) {
        if (req.passphrase) {
          // Equalize timing & error response with existing-account wrong-passphrase path to prevent handle enumeration
          await verifyPassphrase(req.passphrase, DUMMY_SCRYPT_HASH);
          throw new AppError(401, 'invalid_credentials', 'Invalid handle or passphrase');
        }
        throw new AppError(
          403,
          'access_secret_required',
          this.accessSecret
            ? 'A valid server access secret or project invite code is required to create an account'
            : 'A valid project invite code is required to create an account on this invite-only server',
        );
      }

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
        passphraseHash: req.passphrase ? await hashPassphrase(req.passphrase) : null,
      });
    }

    let joinedProjectId: string | null = null;
    if (req.invite_code) {
      if (!invitedProject) {
        throw new AppError(404, 'invalid_invite_code', 'Invite code not found');
      }
      const roleRank: Record<string, number> = {
        owner: 4,
        editor: 3,
        commenter: 2,
        viewer: 1,
      };
      const existingMember = this.sqlite.getProjectMember(invitedProject.id, principal.id);
      if (!existingMember || (roleRank[invitedRole] ?? 0) > (roleRank[existingMember.role] ?? 0)) {
        this.sqlite.upsertProjectMember(invitedProject.id, principal.id, invitedRole);
      }
      joinedProjectId = invitedProject.id;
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
   * Revoke a single session/bearer token in SQLite and return its session ID if found.
   */
  revokeSessionTokenAndReturnId(rawToken: string | null | undefined): string | null {
    if (!rawToken || !rawToken.trim()) return null;
    const tokenHash = hashSecret(rawToken.trim());
    const session = this.sqlite.getSessionByTokenHash(tokenHash);
    const revoked = this.sqlite.revokeSessionByHash(tokenHash);
    return revoked && session ? session.id : session?.revoked_at ? session.id : null;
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
          try {
            return decodeURIComponent(pair.slice(idx + 1).trim());
          } catch {
            throw new AppError(401, 'invalid_token', 'Malformed session cookie');
          }
        }
      }
    }
    if (queryToken && queryToken.trim()) {
      return queryToken.trim();
    }
    return null;
  }
}
