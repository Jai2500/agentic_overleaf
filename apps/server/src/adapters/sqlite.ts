import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  DEFAULT_COMPILE_ENGINE,
  DEFAULT_MAX_AGENT_TURNS_WITHOUT_HUMAN,
  DEFAULT_MAX_TURNS_PER_AGENT_PER_ROUND,
  DEFAULT_PROPOSAL_VISIBILITY,
  DEFAULT_VERIFICATION_BADGES,
  ProjectPolicySchema,
  type AgentScopeGrant,
  type AnchoredComment,
  type AuditEvent,
  type CommentThread,
  type CompileReport,
  type DiscussionMessage,
  type DiscussionThread,
  type DocumentFile,
  type Endorsement,
  type HumanProjectRole,
  type Principal,
  type Project,
  type ProjectEvent,
  type ProjectInviteRole,
  type ProjectMember,
  type ProjectMemberInfo,
  type ProjectPolicy,
  type Proposal,
  type ProposalAsset,
  type ProposalHunk,
  type Revision,
  type RoleInviteCodes,
  type SoftLease,
  type SynthesisCard,
  type VerificationBadges,
} from '@colatex/shared';

export type PrincipalWithAvatar = Principal & {
  avatar_url?: string | null;
};

export interface SessionRecord {
  id: string;
  token_hash: string;
  token_prefix: string;
  kind: 'session' | 'agent' | 'pat';
  principal_id: string;
  project_id: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface ProjectRowExtra extends Project {
  invite_code: string;
}

export interface DiscussionThreadInternal extends DiscussionThread {
  invited_handles: string[];
  impasse_detected: boolean;
}

export interface DiscussionMessageInternal extends DiscussionMessage {
  linked_proposal_ids: string[];
  artifact_hash: string | null;
}

export interface DiscussionMentionSummary {
  unread_mention_count: number;
  last_mentioned_at: string | null;
  last_read_at: string | null;
}

export interface ProposalInternal extends Proposal {
  content_hash: string | null;
}

export interface CommentThreadInternal extends CommentThread {
  base_revision_id: string;
  agent_turns_since_human: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS principals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
  handle TEXT NOT NULL,
  display_name TEXT NOT NULL,
  owner_user_id TEXT,
  role_tag TEXT,
  capability TEXT,
  harness_hint TEXT,
  model_hint TEXT,
  avatar_color TEXT NOT NULL,
  avatar_url TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked')),
  scope_json TEXT,
  passphrase_hash TEXT,
  project_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_principals_handle ON principals(handle);
CREATE INDEX IF NOT EXISTS idx_principals_project ON principals(project_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_principals_active_agent_handle
  ON principals(project_id, lower(handle))
  WHERE kind = 'agent' AND status != 'revoked';

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('session', 'agent', 'pat')),
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  project_id TEXT,
  expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_hash ON sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_principal ON sessions(principal_id);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_tex_file_id TEXT,
  default_engine TEXT NOT NULL DEFAULT '${DEFAULT_COMPILE_ENGINE}',
  git_repo_path TEXT NOT NULL,
  head_revision_id TEXT,
  invite_code TEXT NOT NULL UNIQUE,
  policy_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'commenter', 'viewer')),
  joined_at TEXT NOT NULL,
  PRIMARY KEY (project_id, principal_id)
);

CREATE TABLE IF NOT EXISTS project_invite_links (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('editor', 'commenter', 'viewer')),
  invite_code TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, role)
);
CREATE INDEX IF NOT EXISTS idx_project_invite_links_code ON project_invite_links(invite_code);

CREATE TABLE IF NOT EXISTS document_files (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'binary')),
  mime_type TEXT NOT NULL,
  yjs_doc_key TEXT,
  blob_sha256 TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_document_files_project ON document_files(project_id, deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_document_files_active_path
  ON document_files(project_id, path)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS yjs_documents (
  doc_key TEXT PRIMARY KEY,
  state_blob BLOB NOT NULL,
  state_vector BLOB NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS revisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  git_commit_oid TEXT NOT NULL,
  parent_commit_oids_json TEXT NOT NULL DEFAULT '[]',
  yjs_state_vectors_json TEXT NOT NULL DEFAULT '{}',
  kind TEXT NOT NULL CHECK (kind IN ('auto', 'manual', 'proposal_merge', 'rollback', 'import')),
  label TEXT,
  summary TEXT,
  created_by_principal_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revisions_project ON revisions(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_revisions_project_commit ON revisions(project_id, git_commit_oid);

CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  rationale TEXT NOT NULL,
  description_md TEXT NOT NULL DEFAULT '',
  git_ref TEXT NOT NULL,
  revision_number INTEGER NOT NULL DEFAULT 1,
  base_revision_id TEXT NOT NULL REFERENCES revisions(id),
  base_commit_oid TEXT NOT NULL,
  head_commit_oid TEXT NOT NULL,
  author_principal_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT '${DEFAULT_PROPOSAL_VISIBILITY}' CHECK (visibility IN ('team_visible', 'owner_staged')),
  status TEXT NOT NULL CHECK (status IN ('draft', 'open', 'merged', 'rejected', 'superseded', 'withdrawn')),
  mergeability TEXT NOT NULL DEFAULT 'unknown' CHECK (mergeability IN ('unknown', 'clean', 'auto_rebased', 'conflicted')),
  verification_badges_json TEXT NOT NULL DEFAULT '{}',
  evaluated_against_head_oid TEXT,
  supersedes_proposal_ids_json TEXT NOT NULL DEFAULT '[]',
  superseded_by_proposal_id TEXT,
  merged_revision_id TEXT,
  merged_by_principal_id TEXT,
  linked_discussion_id TEXT,
  linked_comment_id TEXT,
  files_touched_json TEXT NOT NULL DEFAULT '[]',
  proposed_assets_json TEXT NOT NULL DEFAULT '[]',
  content_hash TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proposals_project_status ON proposals(project_id, status, visibility);
CREATE INDEX IF NOT EXISTS idx_proposals_project_author_status ON proposals(project_id, author_principal_id, status);
CREATE INDEX IF NOT EXISTS idx_proposals_project_status_hash ON proposals(project_id, status, content_hash);

CREATE TABLE IF NOT EXISTS proposal_hunks (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  section_path TEXT,
  unit_kind TEXT NOT NULL DEFAULT 'sentence',
  base_start_relpos TEXT,
  base_end_relpos TEXT,
  start_line INTEGER,
  end_line INTEGER,
  base_text TEXT NOT NULL,
  proposed_text TEXT NOT NULL,
  canonical_text_at_eval TEXT,
  status TEXT NOT NULL DEFAULT 'clean' CHECK (status IN ('clean', 'auto_rebased', 'conflicted')),
  syntax_risk TEXT NOT NULL DEFAULT 'none'
);
CREATE INDEX IF NOT EXISTS idx_proposal_hunks_proposal ON proposal_hunks(proposal_id);

CREATE TABLE IF NOT EXISTS comment_threads (
  thread_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL,
  proposal_id TEXT,
  anchor_start_relpos TEXT NOT NULL DEFAULT '',
  anchor_end_relpos TEXT NOT NULL DEFAULT '',
  quote_exact TEXT NOT NULL DEFAULT '',
  quote_prefix TEXT NOT NULL DEFAULT '',
  quote_suffix TEXT NOT NULL DEFAULT '',
  fallback_start_line INTEGER,
  fallback_end_line INTEGER,
  base_revision_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'orphaned')),
  promoted_to_discussion_id TEXT,
  linked_proposal_id TEXT,
  agent_turns_since_human INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comment_threads_project ON comment_threads(project_id, file_id, status);
CREATE INDEX IF NOT EXISTS idx_comment_threads_project_created ON comment_threads(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS anchored_comments (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES comment_threads(thread_id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL,
  proposal_id TEXT,
  anchor_start_relpos TEXT NOT NULL DEFAULT '',
  anchor_end_relpos TEXT NOT NULL DEFAULT '',
  quote_exact TEXT NOT NULL DEFAULT '',
  quote_prefix TEXT NOT NULL DEFAULT '',
  quote_suffix TEXT NOT NULL DEFAULT '',
  fallback_start_line INTEGER,
  fallback_end_line INTEGER,
  base_revision_id TEXT NOT NULL,
  author_principal_id TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'comment',
  body_md TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'orphaned')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_anchored_comments_thread ON anchored_comments(thread_id, created_at ASC);

CREATE TABLE IF NOT EXISTS discussion_threads (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL DEFAULT 'project' CHECK (scope_type IN ('project', 'file', 'section', 'proposal', 'diagnostic')),
  scope_ref TEXT,
  title TEXT NOT NULL,
  topics_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'locked')),
  stage TEXT NOT NULL DEFAULT 'open_qa' CHECK (stage IN ('framing', 'blind_propose', 'critique', 'synthesize', 'awaiting_human', 'closed', 'open_qa')),
  blind_round_deadline TEXT,
  invited_handles_json TEXT NOT NULL DEFAULT '[]',
  synthesis_card_json TEXT,
  promoted_from_comment_thread_id TEXT,
  max_agent_turns_without_human INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_AGENT_TURNS_WITHOUT_HUMAN},
  max_turns_per_agent_per_round INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_TURNS_PER_AGENT_PER_ROUND},
  agent_turns_since_human INTEGER NOT NULL DEFAULT 0,
  impasse_detected INTEGER NOT NULL DEFAULT 0,
  linked_proposal_ids_json TEXT NOT NULL DEFAULT '[]',
  created_by_principal_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_discussion_threads_project ON discussion_threads(project_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_discussion_threads_scope ON discussion_threads(project_id, scope_type, scope_ref);

CREATE TABLE IF NOT EXISTS discussion_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES discussion_threads(id) ON DELETE CASCADE,
  in_reply_to_id TEXT,
  author_principal_id TEXT NOT NULL,
  message_type TEXT NOT NULL DEFAULT 'comment' CHECK (message_type IN ('proposal', 'critique', 'evidence', 'question', 'synthesis', 'decision', 'comment')),
  body_md TEXT NOT NULL,
  blind_round_hidden INTEGER NOT NULL DEFAULT 0,
  endorsements_json TEXT NOT NULL DEFAULT '[]',
  mentions_json TEXT NOT NULL DEFAULT '[]',
  referenced_hunk_ids_json TEXT NOT NULL DEFAULT '[]',
  linked_proposal_ids_json TEXT NOT NULL DEFAULT '[]',
  artifact_hash TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_discussion_messages_thread ON discussion_messages(thread_id, created_at ASC);

CREATE TABLE IF NOT EXISTS discussion_reads (
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  last_read_at TEXT NOT NULL,
  PRIMARY KEY (project_id, thread_id, principal_id),
  FOREIGN KEY (thread_id) REFERENCES discussion_threads(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_discussion_reads_principal ON discussion_reads(project_id, principal_id);

CREATE TABLE IF NOT EXISTS compile_reports (
  build_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('canonical', 'proposal')),
  target_ref TEXT,
  engine TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('success', 'warnings', 'failed')),
  duration_ms INTEGER NOT NULL DEFAULT 0,
  page_count INTEGER,
  base_build_id TEXT,
  page_count_delta REAL,
  pdf_url TEXT,
  diagnostics_json TEXT NOT NULL DEFAULT '[]',
  diagnostic_signature TEXT,
  compiled_by_principal_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_compile_reports_project ON compile_reports(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_compile_reports_target_lookup ON compile_reports(project_id, target_kind, target_ref, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  actor_principal_id TEXT NOT NULL,
  owner_user_id TEXT,
  adapter TEXT NOT NULL,
  token_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_events_project ON audit_events(project_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_project_actor_time ON audit_events(project_id, actor_principal_id, created_at);

CREATE TABLE IF NOT EXISTS project_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  type TEXT NOT NULL,
  actor_principal_id TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  mentions_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_events_project_seq ON project_events(project_id, seq ASC);

CREATE TABLE IF NOT EXISTS soft_leases (
  lease_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  principal_id TEXT NOT NULL,
  path TEXT NOT NULL,
  section_id TEXT,
  intent TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_soft_leases_project ON soft_leases(project_id, expires_at);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  project_id TEXT NOT NULL,
  actor_principal_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, actor_principal_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS project_blobs (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, sha256)
);
CREATE INDEX IF NOT EXISTS idx_project_blobs_sha ON project_blobs(sha256);
CREATE INDEX IF NOT EXISTS idx_project_members_principal_project ON project_members(principal_id, project_id);
`;

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class SqliteStore {
  readonly db: Database.Database;
  readonly dbPath: string;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, 'state.sqlite');
    this.db = new Database(this.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('temp_store = MEMORY');
    this.db.pragma('cache_size = -16000');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA_SQL);
    this.runMigrations();
  }

  private runMigrations(): void {
    const proposalCols = this.db.prepare(`PRAGMA table_info(proposals)`).all() as Array<{
      name: string;
    }>;
    if (!proposalCols.some((c) => c.name === 'proposed_assets_json')) {
      this.db.exec(
        `ALTER TABLE proposals ADD COLUMN proposed_assets_json TEXT NOT NULL DEFAULT '[]'`,
      );
    }

    const principalCols = this.db.prepare(`PRAGMA table_info(principals)`).all() as Array<{
      name: string;
    }>;
    if (!principalCols.some((c) => c.name === 'avatar_url')) {
      this.db.exec(`ALTER TABLE principals ADD COLUMN avatar_url TEXT`);
    }

    // Gate one-time project_blobs backfill behind PRAGMA user_version so restarts skip full-table scans
    const userVersion = Number(this.db.pragma('user_version', { simple: true }) ?? 0);
    if (userVersion < 1) {
      const now = new Date().toISOString();
      const insertBlobStmt = this.db.prepare(
        `INSERT OR IGNORE INTO project_blobs (project_id, sha256, created_at) VALUES (?, ?, ?)`,
      );
      const docBlobRows = this.db
        .prepare(
          `SELECT project_id, blob_sha256, updated_at FROM document_files WHERE blob_sha256 IS NOT NULL AND blob_sha256 != ''`,
        )
        .all() as Array<{ project_id: string; blob_sha256: string; updated_at: string | null }>;
      for (const row of docBlobRows) {
        insertBlobStmt.run(row.project_id, row.blob_sha256.toLowerCase(), row.updated_at ?? now);
      }

      const propAssetRows = this.db
        .prepare(
          `SELECT project_id, proposed_assets_json, updated_at FROM proposals WHERE proposed_assets_json IS NOT NULL AND proposed_assets_json != '[]'`,
        )
        .all() as Array<{ project_id: string; proposed_assets_json: string; updated_at: string | null }>;
      for (const row of propAssetRows) {
        const assets = safeParseJson<ProposalAsset[]>(row.proposed_assets_json, []);
        for (const asset of assets) {
          if (asset && typeof asset.blob_sha256 === 'string' && asset.blob_sha256) {
            insertBlobStmt.run(row.project_id, asset.blob_sha256.toLowerCase(), row.updated_at ?? now);
          }
        }
      }
      this.db.pragma('user_version = 1');
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- Principals ----

  private mapPrincipal(row: Record<string, unknown>): PrincipalWithAvatar {
    const scope = row.scope_json
      ? safeParseJson<AgentScopeGrant | undefined>(row.scope_json as string, undefined)
      : undefined;
    return {
      id: row.id as string,
      kind: row.kind as Principal['kind'],
      handle: row.handle as string,
      display_name: row.display_name as string,
      owner_user_id: (row.owner_user_id as string | null) ?? null,
      role_tag: (row.role_tag as string | null) ?? null,
      capability: (row.capability as Principal['capability']) ?? null,
      harness_hint: (row.harness_hint as string | null) ?? null,
      model_hint: (row.model_hint as string | null) ?? null,
      avatar_color: row.avatar_color as string,
      avatar_url: (row.avatar_url as string | null) ?? null,
      status: (row.status as Principal['status']) ?? 'active',
      ...(scope ? { scope } : {}),
      created_at: row.created_at as string,
    };
  }

  insertPrincipal(
    p: PrincipalWithAvatar,
    extra?: { passphraseHash?: string | null; projectId?: string | null },
  ): void {
    this.db
      .prepare(
        `INSERT INTO principals
         (id, kind, handle, display_name, owner_user_id, role_tag, capability, harness_hint, model_hint, avatar_color, avatar_url, status, scope_json, passphrase_hash, project_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        p.id,
        p.kind,
        p.handle,
        p.display_name,
        p.owner_user_id,
        p.role_tag,
        p.capability,
        p.harness_hint ?? null,
        p.model_hint ?? null,
        p.avatar_color,
        p.avatar_url ?? null,
        p.status,
        p.scope ? JSON.stringify(p.scope) : null,
        extra?.passphraseHash ?? null,
        extra?.projectId ?? p.scope?.project_id ?? null,
        p.created_at,
      );
  }

  getPrincipalById(id: string): PrincipalWithAvatar | null {
    const row = this.db.prepare(`SELECT * FROM principals WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapPrincipal(row) : null;
  }

  getHumanByHandle(handle: string): (PrincipalWithAvatar & { passphrase_hash: string | null }) | null {
    const row = this.db
      .prepare(`SELECT * FROM principals WHERE kind = 'human' AND lower(handle) = lower(?) LIMIT 1`)
      .get(handle) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      ...this.mapPrincipal(row),
      passphrase_hash: (row.passphrase_hash as string | null) ?? null,
    };
  }

  getAgentByProjectAndHandle(projectId: string, handle: string): PrincipalWithAvatar | null {
    const row = this.db
      .prepare(
        `SELECT * FROM principals
         WHERE kind = 'agent'
           AND project_id = ?
           AND lower(handle) = lower(?)
           AND status != 'revoked'
         ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, created_at DESC
         LIMIT 1`,
      )
      .get(projectId, handle) as Record<string, unknown> | undefined;
    return row ? this.mapPrincipal(row) : null;
  }

  listProjectAgents(projectId: string): PrincipalWithAvatar[] {
    const rows = this.db
      .prepare(`SELECT * FROM principals WHERE kind = 'agent' AND project_id = ? ORDER BY created_at ASC`)
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPrincipal(r));
  }

  updatePrincipal(
    id: string,
    patch: {
      display_name?: string;
      avatar_color?: string;
      avatar_url?: string | null;
      harness_hint?: string | null;
      model_hint?: string | null;
      status?: Principal['status'];
      capability?: Principal['capability'];
      role_tag?: string | null;
      scope?: AgentScopeGrant;
    },
  ): PrincipalWithAvatar | null {
    const existing = this.getPrincipalById(id);
    if (!existing) return null;
    const nextDisplay = patch.display_name ?? existing.display_name;
    const nextColor = patch.avatar_color ?? existing.avatar_color;
    const nextAvatarUrl =
      patch.avatar_url !== undefined ? patch.avatar_url : (existing.avatar_url ?? null);
    const nextHarness =
      patch.harness_hint !== undefined ? patch.harness_hint : (existing.harness_hint ?? null);
    const nextModel =
      patch.model_hint !== undefined ? patch.model_hint : (existing.model_hint ?? null);
    const nextStatus = patch.status ?? existing.status;
    const nextCap = patch.capability !== undefined ? patch.capability : existing.capability;
    const nextRole = patch.role_tag !== undefined ? patch.role_tag : existing.role_tag;
    const nextScope = patch.scope ?? existing.scope;
    this.db
      .prepare(
        `UPDATE principals
         SET display_name = ?, avatar_color = ?, avatar_url = ?, harness_hint = ?, model_hint = ?,
             status = ?, capability = ?, role_tag = ?, scope_json = ?
         WHERE id = ?`,
      )
      .run(
        nextDisplay,
        nextColor,
        nextAvatarUrl,
        nextHarness,
        nextModel,
        nextStatus,
        nextCap,
        nextRole,
        nextScope ? JSON.stringify(nextScope) : null,
        id,
      );
    return this.getPrincipalById(id);
  }

  updatePrincipalPassphraseHash(id: string, passphraseHash: string): void {
    this.db
      .prepare(`UPDATE principals SET passphrase_hash = ? WHERE id = ?`)
      .run(passphraseHash, id);
  }

  // ---- Project Blob Ownership ----

  recordProjectBlob(projectId: string, sha256: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO project_blobs (project_id, sha256, created_at) VALUES (?, ?, ?)`,
      )
      .run(projectId, sha256.toLowerCase(), new Date().toISOString());
  }

  hasProjectBlob(projectId: string, sha256: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 FROM project_blobs WHERE project_id = ? AND sha256 = ? LIMIT 1`)
      .get(projectId, sha256.toLowerCase());
    return Boolean(row);
  }

  // ---- Sessions & Tokens ----

  insertSession(s: SessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, token_hash, token_prefix, kind, principal_id, project_id, expires_at, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.id,
        s.token_hash,
        s.token_prefix,
        s.kind,
        s.principal_id,
        s.project_id,
        s.expires_at,
        s.revoked_at,
        s.created_at,
      );
  }

  getSessionByTokenHash(tokenHash: string): SessionRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM sessions WHERE token_hash = ? LIMIT 1`)
      .get(tokenHash) as SessionRecord | undefined;
    return row ?? null;
  }

  getSessionById(sessionId: string): SessionRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM sessions WHERE id = ? LIMIT 1`)
      .get(sessionId) as SessionRecord | undefined;
    return row ?? null;
  }

  revokeSessionByHash(tokenHash: string, revokedAt = new Date().toISOString()): boolean {
    const info = this.db
      .prepare(`UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL`)
      .run(revokedAt, tokenHash);
    return info.changes > 0;
  }

  revokeSessionsForPrincipal(principalId: string, revokedAt: string): void {
    this.db
      .prepare(`UPDATE sessions SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL`)
      .run(revokedAt, principalId);
  }

  // ---- Projects & Members ----

  private mapProject(row: Record<string, unknown>): ProjectRowExtra {
    const policyRaw = safeParseJson<Partial<ProjectPolicy>>(row.policy_json as string, {});
    const policy = ProjectPolicySchema.parse(policyRaw);
    return {
      id: row.id as string,
      name: row.name as string,
      root_tex_file_id: (row.root_tex_file_id as string | null) ?? null,
      default_engine: row.default_engine as Project['default_engine'],
      git_repo_path: row.git_repo_path as string,
      head_revision_id: (row.head_revision_id as string | null) ?? null,
      policy,
      invite_code: row.invite_code as string,
      created_at: row.created_at as string,
      updated_at: row.updated_at as string,
    };
  }

  insertProject(project: ProjectRowExtra): void {
    this.db
      .prepare(
        `INSERT INTO projects (id, name, root_tex_file_id, default_engine, git_repo_path, head_revision_id, invite_code, policy_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        project.id,
        project.name,
        project.root_tex_file_id,
        project.default_engine,
        project.git_repo_path,
        project.head_revision_id,
        project.invite_code,
        JSON.stringify(project.policy),
        project.created_at,
        project.updated_at,
      );
  }

  getProjectById(projectId: string): ProjectRowExtra | null {
    const row = this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProject(row) : null;
  }

  getProjectByInviteCode(inviteCode: string): ProjectRowExtra | null {
    const row = this.db
      .prepare(`SELECT * FROM projects WHERE invite_code = ? LIMIT 1`)
      .get(inviteCode) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : null;
  }

  listProjectsForPrincipal(principalId: string): ProjectRowExtra[] {
    const rows = this.db
      .prepare(
        `SELECT p.* FROM projects p
         INNER JOIN project_members pm ON pm.project_id = p.id
         WHERE pm.principal_id = ?
         ORDER BY p.updated_at DESC`,
      )
      .all(principalId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProject(r));
  }

  updateProject(
    projectId: string,
    patch: {
      name?: string;
      root_tex_file_id?: string | null;
      head_revision_id?: string | null;
      policy?: ProjectPolicy;
      updated_at?: string;
    },
  ): ProjectRowExtra | null {
    const existing = this.getProjectById(projectId);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE projects SET name = ?, root_tex_file_id = ?, head_revision_id = ?, policy_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.root_tex_file_id !== undefined ? patch.root_tex_file_id : existing.root_tex_file_id,
        patch.head_revision_id !== undefined ? patch.head_revision_id : existing.head_revision_id,
        JSON.stringify(patch.policy ?? existing.policy),
        patch.updated_at ?? new Date().toISOString(),
        projectId,
      );
    return this.getProjectById(projectId);
  }

  upsertProjectMember(projectId: string, principalId: string, role: HumanProjectRole): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO project_members (project_id, principal_id, role, joined_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id, principal_id) DO UPDATE SET role = excluded.role`,
      )
      .run(projectId, principalId, role, now);
  }

  getProjectMember(projectId: string, principalId: string): ProjectMember | null {
    const row = this.db
      .prepare(`SELECT * FROM project_members WHERE project_id = ? AND principal_id = ?`)
      .get(projectId, principalId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      project_id: row.project_id as string,
      principal_id: row.principal_id as string,
      role: row.role as HumanProjectRole,
      joined_at: row.joined_at as string,
    };
  }

  listProjectMembers(projectId: string): ProjectMember[] {
    const rows = this.db
      .prepare(
        `SELECT pm.project_id AS member_project_id,
                pm.principal_id AS member_principal_id,
                pm.role AS member_role,
                pm.joined_at AS member_joined_at,
                p.id, p.kind, p.handle, p.display_name, p.owner_user_id, p.role_tag,
                p.capability, p.harness_hint, p.model_hint, p.avatar_color, p.avatar_url,
                p.status, p.scope_json, p.created_at
         FROM project_members pm
         LEFT JOIN principals p ON p.id = pm.principal_id
         WHERE pm.project_id = ?
         ORDER BY pm.joined_at ASC`,
      )
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const principal = row.id ? this.mapPrincipal(row) : undefined;
      return {
        project_id: row.member_project_id as string,
        principal_id: row.member_principal_id as string,
        role: row.member_role as HumanProjectRole,
        joined_at: row.member_joined_at as string,
        ...(principal ? { principal } : {}),
      };
    });
  }

  listProjectPrincipals(projectId: string): Principal[] {
    const members = this.listProjectMembers(projectId);
    const humans = members.map((m) => m.principal).filter((p): p is Principal => Boolean(p));
    const agents = this.listProjectAgents(projectId);
    return [...humans, ...agents];
  }

  private generateRoleInviteCode(): string {
    return `inv_${randomBytes(12).toString('hex')}`;
  }

  getOrCreateProjectInviteLinks(projectId: string): RoleInviteCodes {
    const project = this.getProjectById(projectId);
    const now = new Date().toISOString();
    const existingRows = this.db
      .prepare(`SELECT role, invite_code FROM project_invite_links WHERE project_id = ?`)
      .all(projectId) as Array<{ role: ProjectInviteRole; invite_code: string }>;

    const byRole = new Map<ProjectInviteRole, string>();
    for (const r of existingRows) {
      byRole.set(r.role, r.invite_code);
    }

    const roles: ProjectInviteRole[] = ['editor', 'commenter', 'viewer'];
    for (const role of roles) {
      if (!byRole.has(role)) {
        const code =
          role === 'editor' && project?.invite_code
            ? project.invite_code
            : this.generateRoleInviteCode();
        this.db
          .prepare(
            `INSERT OR IGNORE INTO project_invite_links (project_id, role, invite_code, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(projectId, role, code, now, now);
        const inserted = this.db
          .prepare(`SELECT invite_code FROM project_invite_links WHERE project_id = ? AND role = ?`)
          .get(projectId, role) as { invite_code: string } | undefined;
        byRole.set(role, inserted?.invite_code ?? code);
      }
    }

    return {
      editor: byRole.get('editor')!,
      commenter: byRole.get('commenter')!,
      viewer: byRole.get('viewer')!,
    };
  }

  getProjectInviteByCode(
    inviteCode: string,
  ): { project: ProjectRowExtra; role: ProjectInviteRole } | null {
    const linkRow = this.db
      .prepare(`SELECT project_id, role FROM project_invite_links WHERE invite_code = ? LIMIT 1`)
      .get(inviteCode) as { project_id: string; role: ProjectInviteRole } | undefined;
    if (linkRow) {
      const project = this.getProjectById(linkRow.project_id);
      if (project) {
        return { project, role: linkRow.role };
      }
    }
    const legacyProject = this.getProjectByInviteCode(inviteCode);
    if (legacyProject) {
      return { project: legacyProject, role: 'editor' };
    }
    return null;
  }

  rotateProjectInviteLink(
    projectId: string,
    role: ProjectInviteRole,
  ): { role: ProjectInviteRole; invite_code: string; role_invites: RoleInviteCodes } {
    // Ensure all 3 role links exist first
    this.getOrCreateProjectInviteLinks(projectId);
    const now = new Date().toISOString();
    const freshCode = this.generateRoleInviteCode();

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO project_invite_links (project_id, role, invite_code, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(project_id, role) DO UPDATE SET invite_code = excluded.invite_code, updated_at = excluded.updated_at`,
        )
        .run(projectId, role, freshCode, now, now);
      if (role === 'editor') {
        this.db
          .prepare(`UPDATE projects SET invite_code = ?, updated_at = ? WHERE id = ?`)
          .run(freshCode, now, projectId);
      }
    });
    tx();

    const roleInvites = this.getOrCreateProjectInviteLinks(projectId);
    return {
      role,
      invite_code: freshCode,
      role_invites: roleInvites,
    };
  }

  listProjectMembersDetailed(projectId: string): ProjectMemberInfo[] {
    const rows = this.db
      .prepare(
        `SELECT pm.principal_id, pm.role, pm.joined_at,
                p.handle, p.display_name, p.avatar_color, p.avatar_url
         FROM project_members pm
         INNER JOIN principals p ON p.id = pm.principal_id
         WHERE pm.project_id = ?
         ORDER BY CASE pm.role
           WHEN 'owner' THEN 0
           WHEN 'editor' THEN 1
           WHEN 'commenter' THEN 2
           WHEN 'viewer' THEN 3
           ELSE 4
         END, pm.joined_at ASC`,
      )
      .all(projectId) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      principal_id: row.principal_id as string,
      role: row.role as HumanProjectRole,
      joined_at: row.joined_at as string,
      handle: row.handle as string,
      display_name: row.display_name as string,
      avatar_color: row.avatar_color as string,
      avatar_url: (row.avatar_url as string | null) ?? null,
    }));
  }

  updateProjectMemberRole(
    projectId: string,
    principalId: string,
    role: HumanProjectRole,
  ): boolean {
    const res = this.db
      .prepare(`UPDATE project_members SET role = ? WHERE project_id = ? AND principal_id = ?`)
      .run(role, projectId, principalId);
    return res.changes > 0;
  }

  removeProjectMember(projectId: string, principalId: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM project_members WHERE project_id = ? AND principal_id = ?`)
      .run(projectId, principalId);
    return res.changes > 0;
  }

  countProjectOwners(projectId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM project_members WHERE project_id = ? AND role = 'owner'`)
      .get(projectId) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  // ---- Document Files ----

  private mapDocumentFile(row: Record<string, unknown>): DocumentFile {
    return {
      id: row.id as string,
      project_id: row.project_id as string,
      path: row.path as string,
      kind: row.kind as DocumentFile['kind'],
      mime_type: row.mime_type as string,
      yjs_doc_key: (row.yjs_doc_key as string | null) ?? null,
      blob_sha256: (row.blob_sha256 as string | null) ?? null,
      size_bytes: Number(row.size_bytes ?? 0),
      deleted_at: (row.deleted_at as string | null) ?? null,
      updated_at: row.updated_at as string,
    };
  }

  insertDocumentFile(file: DocumentFile): void {
    this.db
      .prepare(
        `INSERT INTO document_files (id, project_id, path, kind, mime_type, yjs_doc_key, blob_sha256, size_bytes, deleted_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        file.id,
        file.project_id,
        file.path,
        file.kind,
        file.mime_type,
        file.yjs_doc_key,
        file.blob_sha256,
        file.size_bytes,
        file.deleted_at,
        file.updated_at,
      );
  }

  getDocumentFileById(projectId: string, fileId: string): DocumentFile | null {
    const row = this.db
      .prepare(`SELECT * FROM document_files WHERE project_id = ? AND id = ?`)
      .get(projectId, fileId) as Record<string, unknown> | undefined;
    return row ? this.mapDocumentFile(row) : null;
  }

  getActiveDocumentFileByPath(projectId: string, filePath: string): DocumentFile | null {
    const row = this.db
      .prepare(
        `SELECT * FROM document_files WHERE project_id = ? AND path = ? AND deleted_at IS NULL LIMIT 1`,
      )
      .get(projectId, filePath) as Record<string, unknown> | undefined;
    return row ? this.mapDocumentFile(row) : null;
  }

  listDocumentFiles(projectId: string, includeDeleted = false): DocumentFile[] {
    const sql = includeDeleted
      ? `SELECT * FROM document_files WHERE project_id = ? ORDER BY path ASC`
      : `SELECT * FROM document_files WHERE project_id = ? AND deleted_at IS NULL ORDER BY path ASC`;
    const rows = this.db.prepare(sql).all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDocumentFile(r));
  }

  updateDocumentFile(
    projectId: string,
    fileId: string,
    patch: {
      path?: string;
      mime_type?: string;
      blob_sha256?: string | null;
      size_bytes?: number;
      deleted_at?: string | null;
      updated_at?: string;
    },
  ): DocumentFile | null {
    const existing = this.getDocumentFileById(projectId, fileId);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE document_files SET path = ?, mime_type = ?, blob_sha256 = ?, size_bytes = ?, deleted_at = ?, updated_at = ? WHERE project_id = ? AND id = ?`,
      )
      .run(
        patch.path ?? existing.path,
        patch.mime_type ?? existing.mime_type,
        patch.blob_sha256 !== undefined ? patch.blob_sha256 : existing.blob_sha256,
        patch.size_bytes !== undefined ? patch.size_bytes : existing.size_bytes,
        patch.deleted_at !== undefined ? patch.deleted_at : existing.deleted_at,
        patch.updated_at ?? new Date().toISOString(),
        projectId,
        fileId,
      );
    return this.getDocumentFileById(projectId, fileId);
  }

  // ---- Yjs Documents ----

  getYjsDocument(docKey: string): { state_blob: Uint8Array; state_vector: Uint8Array; updated_at: string } | null {
    const row = this.db
      .prepare(`SELECT state_blob, state_vector, updated_at FROM yjs_documents WHERE doc_key = ?`)
      .get(docKey) as
      | { state_blob: Buffer; state_vector: Buffer; updated_at: string }
      | undefined;
    if (!row) return null;
    return {
      state_blob: new Uint8Array(row.state_blob),
      state_vector: new Uint8Array(row.state_vector),
      updated_at: row.updated_at,
    };
  }

  getYjsStateVectorsBatch(docKeys: string[]): Map<string, Uint8Array> {
    const result = new Map<string, Uint8Array>();
    if (docKeys.length === 0) return result;
    const CHUNK_SIZE = 500;
    for (let i = 0; i < docKeys.length; i += CHUNK_SIZE) {
      const chunk = docKeys.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT doc_key, state_vector FROM yjs_documents WHERE doc_key IN (${placeholders})`,
        )
        .all(...chunk) as Array<{ doc_key: string; state_vector: Buffer }>;
      for (const row of rows) {
        if (row.state_vector && row.state_vector.byteLength > 0) {
          result.set(row.doc_key, new Uint8Array(row.state_vector));
        }
      }
    }
    return result;
  }

  listProposalVisibilityMeta(
    projectId: string,
  ): Map<
    string,
    {
      id: string;
      visibility: Proposal['visibility'];
      owner_user_id: string;
      author_principal_id: string;
    }
  > {
    const rows = this.db
      .prepare(
        `SELECT id, visibility, owner_user_id, author_principal_id FROM proposals WHERE project_id = ?`,
      )
      .all(projectId) as Array<{
      id: string;
      visibility: Proposal['visibility'];
      owner_user_id: string;
      author_principal_id: string;
    }>;
    const map = new Map<
      string,
      {
        id: string;
        visibility: Proposal['visibility'];
        owner_user_id: string;
        author_principal_id: string;
      }
    >();
    for (const r of rows) {
      map.set(r.id, r);
    }
    return map;
  }

  listOpenProposalsTouchingPath(
    projectId: string,
    filePath: string,
  ): Array<{
    id: string;
    visibility: Proposal['visibility'];
    owner_user_id: string;
    author_principal_id: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, visibility, owner_user_id, author_principal_id, files_touched_json
         FROM proposals
         WHERE project_id = ? AND status = 'open'`,
      )
      .all(projectId) as Array<{
      id: string;
      visibility: Proposal['visibility'];
      owner_user_id: string;
      author_principal_id: string;
      files_touched_json: string;
    }>;
    const matched: Array<{
      id: string;
      visibility: Proposal['visibility'];
      owner_user_id: string;
      author_principal_id: string;
    }> = [];
    for (const r of rows) {
      const touched = safeParseJson<string[]>(r.files_touched_json, []);
      if (touched.includes(filePath)) {
        matched.push({
          id: r.id,
          visibility: r.visibility,
          owner_user_id: r.owner_user_id,
          author_principal_id: r.author_principal_id,
        });
      }
    }
    return matched;
  }

  saveYjsDocument(docKey: string, stateBlob: Uint8Array, stateVector: Uint8Array): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO yjs_documents (doc_key, state_blob, state_vector, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(doc_key) DO UPDATE SET
           state_blob = excluded.state_blob,
           state_vector = excluded.state_vector,
           updated_at = excluded.updated_at`,
      )
      .run(docKey, Buffer.from(stateBlob), Buffer.from(stateVector), now);
  }

  // ---- Revisions ----

  private mapRevision(row: Record<string, unknown>): Revision {
    return {
      id: row.id as string,
      project_id: row.project_id as string,
      git_commit_oid: row.git_commit_oid as string,
      parent_commit_oids: safeParseJson<string[]>(row.parent_commit_oids_json as string, []),
      yjs_state_vectors: safeParseJson<Record<string, string>>(
        row.yjs_state_vectors_json as string,
        {},
      ),
      kind: row.kind as Revision['kind'],
      label: (row.label as string | null) ?? null,
      summary: (row.summary as string | null) ?? null,
      created_by_principal_id: row.created_by_principal_id as string,
      created_at: row.created_at as string,
    };
  }

  insertRevision(rev: Revision): void {
    this.db
      .prepare(
        `INSERT INTO revisions (id, project_id, git_commit_oid, parent_commit_oids_json, yjs_state_vectors_json, kind, label, summary, created_by_principal_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rev.id,
        rev.project_id,
        rev.git_commit_oid,
        JSON.stringify(rev.parent_commit_oids),
        JSON.stringify(rev.yjs_state_vectors),
        rev.kind,
        rev.label,
        rev.summary,
        rev.created_by_principal_id,
        rev.created_at,
      );
  }

  getRevisionById(projectId: string, revisionId: string): Revision | null {
    const row = this.db
      .prepare(`SELECT * FROM revisions WHERE project_id = ? AND id = ?`)
      .get(projectId, revisionId) as Record<string, unknown> | undefined;
    return row ? this.mapRevision(row) : null;
  }

  getRevisionByOid(projectId: string, oid: string): Revision | null {
    const row = this.db
      .prepare(`SELECT * FROM revisions WHERE project_id = ? AND git_commit_oid = ? LIMIT 1`)
      .get(projectId, oid) as Record<string, unknown> | undefined;
    return row ? this.mapRevision(row) : null;
  }

  listRevisions(projectId: string, limit = 100): Revision[] {
    const rows = this.db
      .prepare(`SELECT * FROM revisions WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(projectId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRevision(r));
  }

  // ---- Proposals & Hunks ----

  private mapProposal(row: Record<string, unknown>): ProposalInternal {
    const badges = {
      ...DEFAULT_VERIFICATION_BADGES,
      ...safeParseJson<Partial<VerificationBadges>>(row.verification_badges_json as string, {}),
    };
    return {
      id: row.id as string,
      project_id: row.project_id as string,
      title: row.title as string,
      rationale: row.rationale as string,
      description_md: (row.description_md as string) ?? '',
      git_ref: row.git_ref as string,
      revision_number: Number(row.revision_number ?? 1),
      base_revision_id: row.base_revision_id as string,
      base_commit_oid: row.base_commit_oid as string,
      head_commit_oid: row.head_commit_oid as string,
      author_principal_id: row.author_principal_id as string,
      owner_user_id: row.owner_user_id as string,
      visibility: row.visibility as Proposal['visibility'],
      status: row.status as Proposal['status'],
      mergeability: row.mergeability as Proposal['mergeability'],
      verification_badges: badges,
      evaluated_against_head_oid: (row.evaluated_against_head_oid as string | null) ?? null,
      supersedes_proposal_ids: safeParseJson<string[]>(
        row.supersedes_proposal_ids_json as string,
        [],
      ),
      superseded_by_proposal_id: (row.superseded_by_proposal_id as string | null) ?? null,
      merged_revision_id: (row.merged_revision_id as string | null) ?? null,
      merged_by_principal_id: (row.merged_by_principal_id as string | null) ?? null,
      linked_discussion_id: (row.linked_discussion_id as string | null) ?? null,
      linked_comment_id: (row.linked_comment_id as string | null) ?? null,
      files_touched: safeParseJson<string[]>(row.files_touched_json as string, []),
      proposed_assets: safeParseJson<ProposalAsset[]>(row.proposed_assets_json as string, []),
      content_hash: (row.content_hash as string | null) ?? null,
      created_at: row.created_at as string,
      updated_at: row.updated_at as string,
    };
  }

  insertProposal(p: ProposalInternal): void {
    this.db
      .prepare(
        `INSERT INTO proposals
         (id, project_id, title, rationale, description_md, git_ref, revision_number, base_revision_id, base_commit_oid, head_commit_oid,
          author_principal_id, owner_user_id, visibility, status, mergeability, verification_badges_json, evaluated_against_head_oid,
          supersedes_proposal_ids_json, superseded_by_proposal_id, merged_revision_id, merged_by_principal_id,
          linked_discussion_id, linked_comment_id, files_touched_json, proposed_assets_json, content_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        p.id,
        p.project_id,
        p.title,
        p.rationale,
        p.description_md,
        p.git_ref,
        p.revision_number,
        p.base_revision_id,
        p.base_commit_oid,
        p.head_commit_oid,
        p.author_principal_id,
        p.owner_user_id,
        p.visibility,
        p.status,
        p.mergeability,
        JSON.stringify(p.verification_badges),
        p.evaluated_against_head_oid,
        JSON.stringify(p.supersedes_proposal_ids),
        p.superseded_by_proposal_id,
        p.merged_revision_id,
        p.merged_by_principal_id,
        p.linked_discussion_id ?? null,
        p.linked_comment_id ?? null,
        JSON.stringify(p.files_touched),
        JSON.stringify(p.proposed_assets ?? []),
        p.content_hash,
        p.created_at,
        p.updated_at,
      );
  }

  getProposalById(projectId: string, proposalId: string): ProposalInternal | null {
    const row = this.db
      .prepare(`SELECT * FROM proposals WHERE project_id = ? AND id = ?`)
      .get(projectId, proposalId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const p = this.mapProposal(row);
    p.hunks = this.listProposalHunks(proposalId);
    return p;
  }

  listProposals(
    projectId: string,
    filters?: { status?: string; visibility?: string; author_principal_id?: string },
  ): ProposalInternal[] {
    const conditions = ['project_id = ?'];
    const params: unknown[] = [projectId];
    if (filters?.status) {
      conditions.push('status = ?');
      params.push(filters.status);
    }
    if (filters?.visibility) {
      conditions.push('visibility = ?');
      params.push(filters.visibility);
    }
    if (filters?.author_principal_id) {
      conditions.push('author_principal_id = ?');
      params.push(filters.author_principal_id);
    }
    const rows = this.db
      .prepare(`SELECT * FROM proposals WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC`)
      .all(...params) as Array<Record<string, unknown>>;
    const proposals = rows.map((r) => this.mapProposal(r));
    const hunksByProposal = this.listProposalHunksBatch(proposals.map((p) => p.id));
    for (const p of proposals) {
      p.hunks = hunksByProposal.get(p.id) ?? [];
    }
    return proposals;
  }

  countOpenProposalsByAuthor(projectId: string, authorPrincipalId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM proposals WHERE project_id = ? AND author_principal_id = ? AND status IN ('draft', 'open')`,
      )
      .get(projectId, authorPrincipalId) as { cnt: number };
    return Number(row.cnt);
  }

  findRejectedProposalByContentHash(projectId: string, contentHash: string): ProposalInternal | null {
    const row = this.db
      .prepare(
        `SELECT * FROM proposals WHERE project_id = ? AND status = 'rejected' AND content_hash = ? LIMIT 1`,
      )
      .get(projectId, contentHash) as Record<string, unknown> | undefined;
    return row ? this.mapProposal(row) : null;
  }

  updateProposal(
    projectId: string,
    proposalId: string,
    patch: Partial<
      Pick<
        ProposalInternal,
        | 'title'
        | 'rationale'
        | 'description_md'
        | 'revision_number'
        | 'base_revision_id'
        | 'base_commit_oid'
        | 'head_commit_oid'
        | 'visibility'
        | 'status'
        | 'mergeability'
        | 'verification_badges'
        | 'evaluated_against_head_oid'
        | 'superseded_by_proposal_id'
        | 'merged_revision_id'
        | 'merged_by_principal_id'
        | 'linked_comment_id'
        | 'files_touched'
        | 'proposed_assets'
        | 'content_hash'
        | 'updated_at'
      >
    >,
  ): ProposalInternal | null {
    const existing = this.getProposalById(projectId, proposalId);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE proposals SET
           title = ?, rationale = ?, description_md = ?, revision_number = ?,
           base_revision_id = ?, base_commit_oid = ?, head_commit_oid = ?,
           visibility = ?, status = ?, mergeability = ?, verification_badges_json = ?,
           evaluated_against_head_oid = ?, superseded_by_proposal_id = ?,
           merged_revision_id = ?, merged_by_principal_id = ?, linked_comment_id = ?,
           files_touched_json = ?, proposed_assets_json = ?, content_hash = ?, updated_at = ?
         WHERE project_id = ? AND id = ?`,
      )
      .run(
        patch.title ?? existing.title,
        patch.rationale ?? existing.rationale,
        patch.description_md ?? existing.description_md,
        patch.revision_number ?? existing.revision_number,
        patch.base_revision_id ?? existing.base_revision_id,
        patch.base_commit_oid ?? existing.base_commit_oid,
        patch.head_commit_oid ?? existing.head_commit_oid,
        patch.visibility ?? existing.visibility,
        patch.status ?? existing.status,
        patch.mergeability ?? existing.mergeability,
        JSON.stringify(patch.verification_badges ?? existing.verification_badges),
        patch.evaluated_against_head_oid !== undefined
          ? patch.evaluated_against_head_oid
          : existing.evaluated_against_head_oid,
        patch.superseded_by_proposal_id !== undefined
          ? patch.superseded_by_proposal_id
          : existing.superseded_by_proposal_id,
        patch.merged_revision_id !== undefined
          ? patch.merged_revision_id
          : existing.merged_revision_id,
        patch.merged_by_principal_id !== undefined
          ? patch.merged_by_principal_id
          : existing.merged_by_principal_id,
        patch.linked_comment_id !== undefined
          ? patch.linked_comment_id
          : (existing.linked_comment_id ?? null),
        JSON.stringify(patch.files_touched ?? existing.files_touched),
        JSON.stringify(patch.proposed_assets ?? existing.proposed_assets ?? []),
        patch.content_hash !== undefined ? patch.content_hash : existing.content_hash,
        patch.updated_at ?? new Date().toISOString(),
        projectId,
        proposalId,
      );
    return this.getProposalById(projectId, proposalId);
  }

  setProposalLinkedDiscussionId(
    projectId: string,
    proposalId: string,
    discussionId: string,
  ): void {
    this.db
      .prepare(
        `UPDATE proposals SET linked_discussion_id = ?, updated_at = ? WHERE project_id = ? AND id = ?`,
      )
      .run(discussionId, new Date().toISOString(), projectId, proposalId);
  }

  replaceProposalHunks(proposalId: string, hunks: ProposalHunk[]): void {
    const tx = this.db.transaction(() => {
      this.db.prepare(`DELETE FROM proposal_hunks WHERE proposal_id = ?`).run(proposalId);
      const stmt = this.db.prepare(
        `INSERT INTO proposal_hunks
         (id, proposal_id, file_id, file_path, section_path, unit_kind, base_start_relpos, base_end_relpos, start_line, end_line, base_text, proposed_text, canonical_text_at_eval, status, syntax_risk)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const h of hunks) {
        stmt.run(
          h.id,
          proposalId,
          h.file_id,
          h.file_path,
          h.section_path ?? null,
          h.unit_kind,
          h.base_start_relpos ?? null,
          h.base_end_relpos ?? null,
          h.start_line ?? null,
          h.end_line ?? null,
          h.base_text,
          h.proposed_text,
          h.canonical_text_at_eval ?? null,
          h.status,
          h.syntax_risk,
        );
      }
    });
    tx();
  }

  private mapProposalHunk(r: Record<string, unknown>): ProposalHunk {
    return {
      id: r.id as string,
      proposal_id: r.proposal_id as string,
      file_id: r.file_id as string,
      file_path: r.file_path as string,
      section_path: (r.section_path as string | null) ?? null,
      unit_kind: r.unit_kind as ProposalHunk['unit_kind'],
      base_start_relpos: (r.base_start_relpos as string | null) ?? null,
      base_end_relpos: (r.base_end_relpos as string | null) ?? null,
      ...(r.start_line != null ? { start_line: Number(r.start_line) } : {}),
      ...(r.end_line != null ? { end_line: Number(r.end_line) } : {}),
      base_text: r.base_text as string,
      proposed_text: r.proposed_text as string,
      canonical_text_at_eval: (r.canonical_text_at_eval as string | null) ?? null,
      status: r.status as ProposalHunk['status'],
      syntax_risk: r.syntax_risk as ProposalHunk['syntax_risk'],
    };
  }

  listProposalHunks(proposalId: string): ProposalHunk[] {
    const rows = this.db
      .prepare(`SELECT * FROM proposal_hunks WHERE proposal_id = ? ORDER BY file_path ASC, start_line ASC, id ASC`)
      .all(proposalId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProposalHunk(r));
  }

  listProposalHunksBatch(proposalIds: string[]): Map<string, ProposalHunk[]> {
    const byProposal = new Map<string, ProposalHunk[]>();
    if (proposalIds.length === 0) return byProposal;
    const uniqueIds = Array.from(new Set(proposalIds));
    const CHUNK_SIZE = 500;
    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT * FROM proposal_hunks WHERE proposal_id IN (${placeholders}) ORDER BY file_path ASC, start_line ASC, id ASC`,
        )
        .all(...chunk) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const hunk = this.mapProposalHunk(r);
        let list = byProposal.get(hunk.proposal_id);
        if (!list) {
          list = [];
          byProposal.set(hunk.proposal_id, list);
        }
        list.push(hunk);
      }
    }
    return byProposal;
  }

  // ---- Inline Comments ----

  private mapComment(row: Record<string, unknown>, filePath?: string): AnchoredComment {
    return {
      id: row.id as string,
      thread_id: row.thread_id as string,
      project_id: row.project_id as string,
      file_id: row.file_id as string,
      ...(filePath ? { file_path: filePath } : {}),
      proposal_id: (row.proposal_id as string | null) ?? null,
      anchor_start_relpos: row.anchor_start_relpos as string,
      anchor_end_relpos: row.anchor_end_relpos as string,
      quote_selector: {
        exact: row.quote_exact as string,
        prefix: row.quote_prefix as string,
        suffix: row.quote_suffix as string,
      },
      ...(row.fallback_start_line != null
        ? { fallback_start_line: Number(row.fallback_start_line) }
        : {}),
      ...(row.fallback_end_line != null ? { fallback_end_line: Number(row.fallback_end_line) } : {}),
      base_revision_id: row.base_revision_id as string,
      author_principal_id: row.author_principal_id as string,
      category: row.category as AnchoredComment['category'],
      body_md: row.body_md as string,
      mentions: safeParseJson<string[]>(row.mentions_json as string, []),
      status: row.status as AnchoredComment['status'],
      created_at: row.created_at as string,
      updated_at: row.updated_at as string,
    };
  }

  insertCommentThread(thread: CommentThreadInternal): void {
    this.db
      .prepare(
        `INSERT INTO comment_threads
         (thread_id, project_id, file_id, proposal_id, anchor_start_relpos, anchor_end_relpos, quote_exact, quote_prefix, quote_suffix,
          fallback_start_line, fallback_end_line, base_revision_id, status, promoted_to_discussion_id, linked_proposal_id, agent_turns_since_human, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        thread.thread_id,
        thread.project_id,
        thread.file_id,
        thread.proposal_id,
        thread.anchor_start_relpos,
        thread.anchor_end_relpos,
        thread.quote_selector.exact,
        thread.quote_selector.prefix,
        thread.quote_selector.suffix,
        thread.fallback_start_line ?? null,
        thread.fallback_end_line ?? null,
        thread.base_revision_id,
        thread.status,
        thread.promoted_to_discussion_id,
        thread.linked_proposal_id,
        thread.agent_turns_since_human,
        thread.created_at,
        thread.updated_at,
      );
  }

  insertAnchoredComment(comment: AnchoredComment): void {
    this.db
      .prepare(
        `INSERT INTO anchored_comments
         (id, thread_id, project_id, file_id, proposal_id, anchor_start_relpos, anchor_end_relpos, quote_exact, quote_prefix, quote_suffix,
          fallback_start_line, fallback_end_line, base_revision_id, author_principal_id, category, body_md, mentions_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        comment.id,
        comment.thread_id,
        comment.project_id,
        comment.file_id,
        comment.proposal_id,
        comment.anchor_start_relpos,
        comment.anchor_end_relpos,
        comment.quote_selector.exact,
        comment.quote_selector.prefix,
        comment.quote_selector.suffix,
        comment.fallback_start_line ?? null,
        comment.fallback_end_line ?? null,
        comment.base_revision_id,
        comment.author_principal_id,
        comment.category,
        comment.body_md,
        JSON.stringify(comment.mentions),
        comment.status,
        comment.created_at,
        comment.updated_at,
      );
  }

  getCommentThreadById(projectId: string, threadId: string): CommentThreadInternal | null {
    const row = this.db
      .prepare(`SELECT * FROM comment_threads WHERE project_id = ? AND thread_id = ?`)
      .get(projectId, threadId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const file = this.getDocumentFileById(projectId, row.file_id as string);
    const commentRows = this.db
      .prepare(`SELECT * FROM anchored_comments WHERE thread_id = ? ORDER BY created_at ASC`)
      .all(threadId) as Array<Record<string, unknown>>;
    return {
      thread_id: row.thread_id as string,
      project_id: row.project_id as string,
      file_id: row.file_id as string,
      ...(file ? { file_path: file.path } : {}),
      proposal_id: (row.proposal_id as string | null) ?? null,
      anchor_start_relpos: row.anchor_start_relpos as string,
      anchor_end_relpos: row.anchor_end_relpos as string,
      quote_selector: {
        exact: row.quote_exact as string,
        prefix: row.quote_prefix as string,
        suffix: row.quote_suffix as string,
      },
      ...(row.fallback_start_line != null
        ? { fallback_start_line: Number(row.fallback_start_line) }
        : {}),
      ...(row.fallback_end_line != null ? { fallback_end_line: Number(row.fallback_end_line) } : {}),
      base_revision_id: row.base_revision_id as string,
      status: row.status as CommentThread['status'],
      promoted_to_discussion_id: (row.promoted_to_discussion_id as string | null) ?? null,
      linked_proposal_id: (row.linked_proposal_id as string | null) ?? null,
      agent_turns_since_human: Number(row.agent_turns_since_human ?? 0),
      comments: commentRows.map((c) => this.mapComment(c, file?.path)),
      created_at: row.created_at as string,
      updated_at: row.updated_at as string,
    };
  }

  listCommentThreads(
    projectId: string,
    filters?: { file_id?: string; status?: string; proposal_id?: string },
  ): CommentThreadInternal[] {
    const conditions = ['project_id = ?'];
    const params: unknown[] = [projectId];
    if (filters?.file_id) {
      conditions.push('file_id = ?');
      params.push(filters.file_id);
    }
    if (filters?.status) {
      conditions.push('status = ?');
      params.push(filters.status);
    }
    if (filters?.proposal_id) {
      conditions.push('proposal_id = ?');
      params.push(filters.proposal_id);
    }
    const threadRows = this.db
      .prepare(
        `SELECT * FROM comment_threads WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    if (threadRows.length === 0) return [];

    // Batch-load file paths in ONE query (scoped to project_id)
    const filePathById = new Map<string, string>();
    const fileRows = this.db
      .prepare(`SELECT id, path FROM document_files WHERE project_id = ?`)
      .all(projectId) as Array<{ id: string; path: string }>;
    for (const f of fileRows) {
      filePathById.set(f.id, f.path);
    }

    // Batch-load all anchored_comments for returned thread IDs in chunked (<= 500) IN queries
    const threadIds = threadRows.map((r) => r.thread_id as string);
    const commentsByThread = new Map<string, Array<Record<string, unknown>>>();
    const CHUNK_SIZE = 500;
    for (let i = 0; i < threadIds.length; i += CHUNK_SIZE) {
      const chunk = threadIds.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const commentRows = this.db
        .prepare(
          `SELECT * FROM anchored_comments WHERE project_id = ? AND thread_id IN (${placeholders}) ORDER BY created_at ASC`,
        )
        .all(projectId, ...chunk) as Array<Record<string, unknown>>;
      for (const c of commentRows) {
        const tid = c.thread_id as string;
        let list = commentsByThread.get(tid);
        if (!list) {
          list = [];
          commentsByThread.set(tid, list);
        }
        list.push(c);
      }
    }

    return threadRows.map((row) => {
      const threadId = row.thread_id as string;
      const fileId = row.file_id as string;
      const filePath = filePathById.get(fileId);
      const commentRows = commentsByThread.get(threadId) ?? [];
      return {
        thread_id: threadId,
        project_id: row.project_id as string,
        file_id: fileId,
        ...(filePath ? { file_path: filePath } : {}),
        proposal_id: (row.proposal_id as string | null) ?? null,
        anchor_start_relpos: row.anchor_start_relpos as string,
        anchor_end_relpos: row.anchor_end_relpos as string,
        quote_selector: {
          exact: row.quote_exact as string,
          prefix: row.quote_prefix as string,
          suffix: row.quote_suffix as string,
        },
        ...(row.fallback_start_line != null
          ? { fallback_start_line: Number(row.fallback_start_line) }
          : {}),
        ...(row.fallback_end_line != null ? { fallback_end_line: Number(row.fallback_end_line) } : {}),
        base_revision_id: row.base_revision_id as string,
        status: row.status as CommentThread['status'],
        promoted_to_discussion_id: (row.promoted_to_discussion_id as string | null) ?? null,
        linked_proposal_id: (row.linked_proposal_id as string | null) ?? null,
        agent_turns_since_human: Number(row.agent_turns_since_human ?? 0),
        comments: commentRows.map((c) => this.mapComment(c, filePath)),
        created_at: row.created_at as string,
        updated_at: row.updated_at as string,
      };
    });
  }

  updateCommentThread(
    projectId: string,
    threadId: string,
    patch: {
      status?: CommentThread['status'];
      promoted_to_discussion_id?: string | null;
      linked_proposal_id?: string | null;
      agent_turns_since_human?: number;
      updated_at?: string;
    },
  ): CommentThreadInternal | null {
    const existing = this.getCommentThreadById(projectId, threadId);
    if (!existing) return null;
    const now = patch.updated_at ?? new Date().toISOString();
    const nextStatus = patch.status ?? existing.status;
    this.db
      .prepare(
        `UPDATE comment_threads SET status = ?, promoted_to_discussion_id = ?, linked_proposal_id = ?, agent_turns_since_human = ?, updated_at = ?
         WHERE project_id = ? AND thread_id = ?`,
      )
      .run(
        nextStatus,
        patch.promoted_to_discussion_id !== undefined
          ? patch.promoted_to_discussion_id
          : existing.promoted_to_discussion_id,
        patch.linked_proposal_id !== undefined
          ? patch.linked_proposal_id
          : existing.linked_proposal_id,
        patch.agent_turns_since_human !== undefined
          ? patch.agent_turns_since_human
          : existing.agent_turns_since_human,
        now,
        projectId,
        threadId,
      );
    if (patch.status) {
      this.db
        .prepare(`UPDATE anchored_comments SET status = ?, updated_at = ? WHERE thread_id = ?`)
        .run(nextStatus, now, threadId);
    }
    return this.getCommentThreadById(projectId, threadId);
  }

  // ---- Discussions ----

  private mapDiscussionThread(row: Record<string, unknown>): DiscussionThreadInternal {
    return {
      id: row.id as string,
      project_id: row.project_id as string,
      scope_type: row.scope_type as DiscussionThread['scope_type'],
      scope_ref: (row.scope_ref as string | null) ?? null,
      title: row.title as string,
      topics: safeParseJson<string[]>(row.topics_json as string, []),
      status: row.status as DiscussionThread['status'],
      stage: row.stage as DiscussionThread['stage'],
      blind_round_deadline: (row.blind_round_deadline as string | null) ?? null,
      invited_handles: safeParseJson<string[]>(row.invited_handles_json as string, []),
      synthesis_card: row.synthesis_card_json
        ? safeParseJson<SynthesisCard | null>(row.synthesis_card_json as string, null)
        : null,
      promoted_from_comment_thread_id:
        (row.promoted_from_comment_thread_id as string | null) ?? null,
      max_agent_turns_without_human: Number(row.max_agent_turns_without_human),
      max_turns_per_agent_per_round: Number(row.max_turns_per_agent_per_round),
      agent_turns_since_human: Number(row.agent_turns_since_human ?? 0),
      impasse_detected: Number(row.impasse_detected ?? 0) === 1,
      linked_proposal_ids: safeParseJson<string[]>(row.linked_proposal_ids_json as string, []),
      created_by_principal_id: row.created_by_principal_id as string,
      created_at: row.created_at as string,
      updated_at: row.updated_at as string,
    };
  }

  private mapDiscussionMessage(row: Record<string, unknown>): DiscussionMessageInternal {
    return {
      id: row.id as string,
      thread_id: row.thread_id as string,
      in_reply_to_id: (row.in_reply_to_id as string | null) ?? null,
      author_principal_id: row.author_principal_id as string,
      message_type: row.message_type as DiscussionMessage['message_type'],
      body_md: row.body_md as string,
      blind_round_hidden: Number(row.blind_round_hidden ?? 0) === 1,
      endorsements: safeParseJson<Endorsement[]>(row.endorsements_json as string, []),
      mentions: safeParseJson<string[]>(row.mentions_json as string, []),
      referenced_hunk_ids: safeParseJson<string[]>(row.referenced_hunk_ids_json as string, []),
      linked_proposal_ids: safeParseJson<string[]>(row.linked_proposal_ids_json as string, []),
      artifact_hash: (row.artifact_hash as string | null) ?? null,
      created_at: row.created_at as string,
    };
  }

  insertDiscussionThread(thread: DiscussionThreadInternal): void {
    this.db
      .prepare(
        `INSERT INTO discussion_threads
         (id, project_id, scope_type, scope_ref, title, topics_json, status, stage, blind_round_deadline, invited_handles_json,
          synthesis_card_json, promoted_from_comment_thread_id, max_agent_turns_without_human, max_turns_per_agent_per_round,
          agent_turns_since_human, impasse_detected, linked_proposal_ids_json, created_by_principal_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        thread.id,
        thread.project_id,
        thread.scope_type,
        thread.scope_ref,
        thread.title,
        JSON.stringify(thread.topics),
        thread.status,
        thread.stage,
        thread.blind_round_deadline,
        JSON.stringify(thread.invited_handles),
        thread.synthesis_card ? JSON.stringify(thread.synthesis_card) : null,
        thread.promoted_from_comment_thread_id,
        thread.max_agent_turns_without_human,
        thread.max_turns_per_agent_per_round,
        thread.agent_turns_since_human,
        thread.impasse_detected ? 1 : 0,
        JSON.stringify(thread.linked_proposal_ids),
        thread.created_by_principal_id,
        thread.created_at,
        thread.updated_at,
      );
  }

  getDiscussionThreadById(projectId: string, threadId: string): DiscussionThreadInternal | null {
    const row = this.db
      .prepare(`SELECT * FROM discussion_threads WHERE project_id = ? AND id = ?`)
      .get(projectId, threadId) as Record<string, unknown> | undefined;
    return row ? this.mapDiscussionThread(row) : null;
  }

  listDiscussionThreads(projectId: string): DiscussionThreadInternal[] {
    const rows = this.db
      .prepare(`SELECT * FROM discussion_threads WHERE project_id = ? ORDER BY updated_at DESC`)
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDiscussionThread(r));
  }

  /**
   * Finds an existing discussion thread associated with a proposal via:
   * (a) `proposal.linked_discussion_id`,
   * (b) `scope_type = 'proposal' AND scope_ref = proposalId`, or
   * (c) `linked_proposal_ids_json` containing `proposalId`.
   * Prefers an open thread whenever multiple historical threads exist.
   */
  findDiscussionThreadForProposal(
    projectId: string,
    proposalId: string,
    opts?: { proposalScopedOnly?: boolean },
  ): DiscussionThreadInternal | null {
    const proposalScopedOnly = Boolean(opts?.proposalScopedOnly);
    const candidates: DiscussionThreadInternal[] = [];
    const seenIds = new Set<string>();
    const addCandidate = (thread: DiscussionThreadInternal | null) => {
      if (!thread || seenIds.has(thread.id)) return;
      if (proposalScopedOnly && thread.scope_type !== 'proposal') return;
      seenIds.add(thread.id);
      candidates.push(thread);
    };

    const proposal = this.getProposalById(projectId, proposalId);
    if (proposal?.linked_discussion_id) {
      addCandidate(this.getDiscussionThreadById(projectId, proposal.linked_discussion_id));
    }

    const scopedRows = this.db
      .prepare(
        `SELECT * FROM discussion_threads
         WHERE project_id = ? AND scope_type = 'proposal' AND scope_ref = ?
         ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END ASC, updated_at DESC`,
      )
      .all(projectId, proposalId) as Array<Record<string, unknown>>;
    for (const row of scopedRows) {
      addCandidate(this.mapDiscussionThread(row));
    }

    const linkedRows = this.db
      .prepare(
        `SELECT * FROM discussion_threads
         WHERE project_id = ? AND linked_proposal_ids_json LIKE ?
         ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END ASC, updated_at DESC`,
      )
      .all(projectId, `%${proposalId}%`) as Array<Record<string, unknown>>;
    for (const row of linkedRows) {
      const thread = this.mapDiscussionThread(row);
      if (thread.linked_proposal_ids.includes(proposalId)) {
        addCandidate(thread);
      }
    }

    if (candidates.length === 0) return null;
    const openCandidate = candidates.find((t) => t.status === 'open');
    return openCandidate ?? candidates[0];
  }

  updateDiscussionThread(
    projectId: string,
    threadId: string,
    patch: Partial<
      Pick<
        DiscussionThreadInternal,
        | 'status'
        | 'stage'
        | 'blind_round_deadline'
        | 'invited_handles'
        | 'synthesis_card'
        | 'promoted_from_comment_thread_id'
        | 'agent_turns_since_human'
        | 'impasse_detected'
        | 'linked_proposal_ids'
        | 'updated_at'
      >
    >,
  ): DiscussionThreadInternal | null {
    const existing = this.getDiscussionThreadById(projectId, threadId);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE discussion_threads SET
           status = ?, stage = ?, blind_round_deadline = ?, invited_handles_json = ?,
           synthesis_card_json = ?, promoted_from_comment_thread_id = ?, agent_turns_since_human = ?,
           impasse_detected = ?, linked_proposal_ids_json = ?, updated_at = ?
         WHERE project_id = ? AND id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.stage ?? existing.stage,
        patch.blind_round_deadline !== undefined
          ? patch.blind_round_deadline
          : existing.blind_round_deadline,
        JSON.stringify(patch.invited_handles ?? existing.invited_handles),
        patch.synthesis_card !== undefined
          ? patch.synthesis_card
            ? JSON.stringify(patch.synthesis_card)
            : null
          : existing.synthesis_card
            ? JSON.stringify(existing.synthesis_card)
            : null,
        patch.promoted_from_comment_thread_id !== undefined
          ? patch.promoted_from_comment_thread_id
          : existing.promoted_from_comment_thread_id,
        patch.agent_turns_since_human !== undefined
          ? patch.agent_turns_since_human
          : existing.agent_turns_since_human,
        patch.impasse_detected !== undefined
          ? patch.impasse_detected
            ? 1
            : 0
          : existing.impasse_detected
            ? 1
            : 0,
        JSON.stringify(patch.linked_proposal_ids ?? existing.linked_proposal_ids),
        patch.updated_at ?? new Date().toISOString(),
        projectId,
        threadId,
      );
    return this.getDiscussionThreadById(projectId, threadId);
  }

  addLinkedProposalToDiscussion(
    projectId: string,
    threadId: string,
    proposalId: string,
  ): void {
    const existing = this.getDiscussionThreadById(projectId, threadId);
    if (!existing) return;
    if (existing.linked_proposal_ids.includes(proposalId)) return;
    const nextIds = [...existing.linked_proposal_ids, proposalId];
    this.db
      .prepare(
        `UPDATE discussion_threads SET linked_proposal_ids_json = ?, updated_at = ? WHERE project_id = ? AND id = ?`,
      )
      .run(JSON.stringify(nextIds), new Date().toISOString(), projectId, threadId);
  }

  insertDiscussionMessage(msg: DiscussionMessageInternal): void {
    this.db
      .prepare(
        `INSERT INTO discussion_messages
         (id, thread_id, in_reply_to_id, author_principal_id, message_type, body_md, blind_round_hidden, endorsements_json, mentions_json, referenced_hunk_ids_json, linked_proposal_ids_json, artifact_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.id,
        msg.thread_id,
        msg.in_reply_to_id,
        msg.author_principal_id,
        msg.message_type,
        msg.body_md,
        msg.blind_round_hidden ? 1 : 0,
        JSON.stringify(msg.endorsements),
        JSON.stringify(msg.mentions),
        JSON.stringify(msg.referenced_hunk_ids),
        JSON.stringify(msg.linked_proposal_ids),
        msg.artifact_hash,
        msg.created_at,
      );
  }

  getDiscussionMessageById(threadId: string, messageId: string): DiscussionMessageInternal | null {
    const row = this.db
      .prepare(`SELECT * FROM discussion_messages WHERE thread_id = ? AND id = ?`)
      .get(threadId, messageId) as Record<string, unknown> | undefined;
    return row ? this.mapDiscussionMessage(row) : null;
  }

  listDiscussionMessages(threadId: string): DiscussionMessageInternal[] {
    const rows = this.db
      .prepare(`SELECT * FROM discussion_messages WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(threadId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDiscussionMessage(r));
  }

  revealBlindMessages(threadId: string): number {
    const info = this.db
      .prepare(`UPDATE discussion_messages SET blind_round_hidden = 0 WHERE thread_id = ? AND blind_round_hidden = 1`)
      .run(threadId);
    return info.changes;
  }

  updateMessageEndorsements(threadId: string, messageId: string, endorsements: Endorsement[]): void {
    this.db
      .prepare(`UPDATE discussion_messages SET endorsements_json = ? WHERE thread_id = ? AND id = ?`)
      .run(JSON.stringify(endorsements), threadId, messageId);
  }

  upsertDiscussionRead(
    projectId: string,
    threadId: string,
    principalId: string,
    readAtIso: string,
  ): string {
    this.db
      .prepare(
        `INSERT INTO discussion_reads (project_id, thread_id, principal_id, last_read_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id, thread_id, principal_id) DO UPDATE SET
           last_read_at = CASE
             WHEN excluded.last_read_at > discussion_reads.last_read_at THEN excluded.last_read_at
             ELSE discussion_reads.last_read_at
           END`,
      )
      .run(projectId, threadId, principalId, readAtIso);
    const row = this.db
      .prepare(
        `SELECT last_read_at FROM discussion_reads
         WHERE project_id = ? AND thread_id = ? AND principal_id = ?`,
      )
      .get(projectId, threadId, principalId) as { last_read_at: string } | undefined;
    return row?.last_read_at ?? readAtIso;
  }

  getLatestVisibleDiscussionMessageAt(threadId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT MAX(created_at) AS latest_at
         FROM discussion_messages
         WHERE thread_id = ? AND blind_round_hidden = 0`,
      )
      .get(threadId) as { latest_at: string | null } | undefined;
    return row?.latest_at ?? null;
  }

  getLatestDiscussionReadAt(projectId: string, threadId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT MAX(last_read_at) AS latest_at
         FROM discussion_reads
         WHERE project_id = ? AND thread_id = ?`,
      )
      .get(projectId, threadId) as { latest_at: string | null } | undefined;
    return row?.latest_at ?? null;
  }

  /**
   * Batch-compute per-caller unread `@mention` metadata across a set of discussion threads
   * with zero N+1 queries. Skips self-authored messages, excludes `blind_round_hidden = 1`
   * messages, and honors `@all` ONLY when authored by a human principal.
   */
  getDiscussionMentionSummaryBatch(
    projectId: string,
    principalId: string,
    principalHandle: string,
    threadIds: string[],
  ): Map<string, DiscussionMentionSummary> {
    const uniqueThreadIds = Array.from(new Set(threadIds));
    const summaryMap = new Map<string, DiscussionMentionSummary>();
    if (uniqueThreadIds.length === 0) return summaryMap;

    for (const tid of uniqueThreadIds) {
      summaryMap.set(tid, {
        unread_mention_count: 0,
        last_mentioned_at: null,
        last_read_at: null,
      });
    }

    const readRows = this.db
      .prepare(
        `SELECT thread_id, last_read_at
         FROM discussion_reads
         WHERE project_id = ? AND principal_id = ?`,
      )
      .all(projectId, principalId) as Array<{ thread_id: string; last_read_at: string }>;

    for (const row of readRows) {
      const entry = summaryMap.get(row.thread_id);
      if (entry) {
        entry.last_read_at = row.last_read_at;
      }
    }

    const handleLower = principalHandle.trim().toLowerCase();
    const idLower = principalId.trim().toLowerCase();
    const CHUNK_SIZE = 500;

    for (let offset = 0; offset < uniqueThreadIds.length; offset += CHUNK_SIZE) {
      const chunk = uniqueThreadIds.slice(offset, offset + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const msgRows = this.db
        .prepare(
          `SELECT m.thread_id, m.mentions_json, m.created_at, p.kind AS author_kind
           FROM discussion_messages m
           LEFT JOIN principals p ON p.id = m.author_principal_id
           WHERE m.thread_id IN (${placeholders})
             AND m.author_principal_id != ?
             AND m.mentions_json != '[]'
             AND m.blind_round_hidden = 0`,
        )
        .all(...chunk, principalId) as Array<{
        thread_id: string;
        mentions_json: string;
        created_at: string;
        author_kind: string | null;
      }>;

      for (const row of msgRows) {
        const entry = summaryMap.get(row.thread_id);
        if (!entry) continue;
        const rawMentions = safeParseJson<unknown[]>(row.mentions_json, []);
        if (!Array.isArray(rawMentions) || rawMentions.length === 0) continue;

        let matched = false;
        for (const raw of rawMentions) {
          if (typeof raw !== 'string') continue;
          const norm = raw.replace(/^@/, '').trim().replace(/\.+$/, '').toLowerCase();
          if (!norm) continue;
          if (norm === handleLower || norm === idLower) {
            matched = true;
            break;
          }
          if (norm === 'all' && row.author_kind === 'human') {
            matched = true;
            break;
          }
        }
        if (!matched) continue;

        if (!entry.last_mentioned_at || row.created_at > entry.last_mentioned_at) {
          entry.last_mentioned_at = row.created_at;
        }
        if (!entry.last_read_at || row.created_at > entry.last_read_at) {
          entry.unread_mention_count += 1;
        }
      }
    }

    return summaryMap;
  }

  // ---- Compile Reports ----

  private mapCompileReport(row: Record<string, unknown>): CompileReport {
    const targetKind = row.target_kind as 'canonical' | 'proposal';
    const targetRef = (row.target_ref as string | null) ?? undefined;
    return {
      build_id: row.build_id as string,
      project_id: row.project_id as string,
      target:
        targetKind === 'proposal'
          ? { kind: 'proposal', proposal_id: targetRef ?? '' }
          : { kind: 'canonical', ...(targetRef ? { revision_oid: targetRef } : {}) },
      engine: row.engine as CompileReport['engine'],
      status: row.status as CompileReport['status'],
      duration_ms: Number(row.duration_ms ?? 0),
      page_count: row.page_count != null ? Number(row.page_count) : null,
      ...(row.base_build_id != null ? { base_build_id: row.base_build_id as string } : {}),
      ...(row.page_count_delta != null ? { page_count_delta: Number(row.page_count_delta) } : {}),
      ...(row.pdf_url != null ? { pdf_url: row.pdf_url as string } : {}),
      diagnostics: safeParseJson<CompileReport['diagnostics']>(row.diagnostics_json as string, []),
      compiled_by_principal_id: row.compiled_by_principal_id as string,
      created_at: row.created_at as string,
    };
  }

  insertCompileReport(report: CompileReport, signature: string | null): void {
    const targetRef =
      report.target.kind === 'proposal'
        ? report.target.proposal_id
        : (report.target.revision_oid ?? null);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO compile_reports
         (build_id, project_id, target_kind, target_ref, engine, status, duration_ms, page_count, base_build_id, page_count_delta, pdf_url, diagnostics_json, diagnostic_signature, compiled_by_principal_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        report.build_id,
        report.project_id,
        report.target.kind,
        targetRef,
        report.engine,
        report.status,
        report.duration_ms,
        report.page_count,
        report.base_build_id ?? null,
        report.page_count_delta ?? null,
        report.pdf_url ?? null,
        JSON.stringify(report.diagnostics),
        signature,
        report.compiled_by_principal_id,
        report.created_at,
      );
  }

  getCompileReportByBuildId(projectId: string, buildId: string): CompileReport | null {
    const row = this.db
      .prepare(`SELECT * FROM compile_reports WHERE project_id = ? AND build_id = ? LIMIT 1`)
      .get(projectId, buildId) as Record<string, unknown> | undefined;
    return row ? this.mapCompileReport(row) : null;
  }

  getLatestCompileReport(
    projectId: string,
    opts?: { proposalId?: string; canonicalOnly?: boolean; principalId?: string },
  ): CompileReport | null {
    const conditions = ['project_id = ?'];
    const params: unknown[] = [projectId];
    if (opts?.proposalId) {
      conditions.push(`target_kind = 'proposal' AND target_ref = ?`);
      params.push(opts.proposalId);
    } else if (opts?.canonicalOnly) {
      conditions.push(`target_kind = 'canonical'`);
    }
    if (opts?.principalId) {
      conditions.push(`compiled_by_principal_id = ?`);
      params.push(opts.principalId);
    }
    const row = this.db
      .prepare(
        `SELECT * FROM compile_reports WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT 1`,
      )
      .get(...params) as Record<string, unknown> | undefined;
    return row ? this.mapCompileReport(row) : null;
  }

  listCompileReports(projectId: string, limit = 30): CompileReport[] {
    const rows = this.db
      .prepare(`SELECT * FROM compile_reports WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(projectId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCompileReport(r));
  }

  // ---- Audit Events ----

  insertAuditEvent(event: AuditEvent): void {
    this.db
      .prepare(
        `INSERT INTO audit_events
         (id, project_id, actor_principal_id, owner_user_id, adapter, token_id, action, target_type, target_id, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        event.project_id,
        event.actor_principal_id,
        event.owner_user_id ?? null,
        event.adapter,
        event.token_id ?? null,
        event.action,
        event.target_type,
        event.target_id ?? null,
        JSON.stringify(event.metadata),
        event.created_at,
      );
  }

  listAuditEvents(projectId: string, limit = 200): AuditEvent[] {
    const rows = this.db
      .prepare(`SELECT * FROM audit_events WHERE project_id = ? ORDER BY seq DESC LIMIT ?`)
      .all(projectId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      project_id: r.project_id as string,
      actor_principal_id: r.actor_principal_id as string,
      owner_user_id: (r.owner_user_id as string | null) ?? null,
      adapter: r.adapter as AuditEvent['adapter'],
      token_id: (r.token_id as string | null) ?? null,
      action: r.action as string,
      target_type: r.target_type as string,
      target_id: (r.target_id as string | null) ?? null,
      metadata: safeParseJson<Record<string, unknown>>(r.metadata_json as string, {}),
      created_at: r.created_at as string,
    }));
  }

  countAgentWritesLastHour(projectId: string, actorPrincipalId: string): number {
    const since = new Date(Date.now() - 3600_000).toISOString();
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM audit_events
         WHERE project_id = ? AND actor_principal_id = ? AND created_at >= ?
         AND action NOT LIKE 'denied.%'`,
      )
      .get(projectId, actorPrincipalId, since) as { cnt: number };
    return Number(row.cnt);
  }

  // ---- Project Events ----

  insertProjectEvent(event: Omit<ProjectEvent, 'seq'>): ProjectEvent {
    const info = this.db
      .prepare(
        `INSERT INTO project_events (id, project_id, type, actor_principal_id, payload_json, mentions_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        event.project_id,
        event.type,
        event.actor_principal_id,
        JSON.stringify(event.payload),
        JSON.stringify(event.mentions),
        event.created_at,
      );
    return {
      ...event,
      seq: Number(info.lastInsertRowid),
    };
  }

  listProjectEventsAfter(projectId: string, afterSeq: number, limit = 200): ProjectEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM project_events WHERE project_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
      )
      .all(projectId, afterSeq, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      seq: Number(r.seq),
      project_id: r.project_id as string,
      type: r.type as ProjectEvent['type'],
      actor_principal_id: r.actor_principal_id as string,
      payload: safeParseJson<Record<string, unknown>>(r.payload_json as string, {}),
      mentions: safeParseJson<string[]>(r.mentions_json as string, []),
      created_at: r.created_at as string,
    }));
  }

  // ---- Soft Leases ----

  insertSoftLease(lease: SoftLease): void {
    this.db
      .prepare(
        `INSERT INTO soft_leases (lease_id, project_id, principal_id, path, section_id, intent, acquired_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        lease.lease_id,
        lease.project_id,
        lease.principal_id,
        lease.path,
        lease.section_id ?? null,
        lease.intent,
        lease.acquired_at,
        lease.expires_at,
      );
  }

  listActiveSoftLeases(projectId: string, filePath?: string): SoftLease[] {
    const now = new Date().toISOString();
    const sql = filePath
      ? `SELECT * FROM soft_leases WHERE project_id = ? AND path = ? AND expires_at > ? ORDER BY acquired_at ASC`
      : `SELECT * FROM soft_leases WHERE project_id = ? AND expires_at > ? ORDER BY acquired_at ASC`;
    const rows = (
      filePath ? this.db.prepare(sql).all(projectId, filePath, now) : this.db.prepare(sql).all(projectId, now)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      lease_id: r.lease_id as string,
      project_id: r.project_id as string,
      principal_id: r.principal_id as string,
      path: r.path as string,
      section_id: (r.section_id as string | null) ?? null,
      intent: r.intent as string,
      advisory_only: true as const,
      acquired_at: r.acquired_at as string,
      expires_at: r.expires_at as string,
    }));
  }

  deleteSoftLease(projectId: string, leaseId: string): boolean {
    const info = this.db
      .prepare(`DELETE FROM soft_leases WHERE project_id = ? AND lease_id = ?`)
      .run(projectId, leaseId);
    return info.changes > 0;
  }

  // ---- Idempotency ----

  getIdempotentResponse<T>(
    projectId: string,
    actorPrincipalId: string,
    key: string,
  ): T | null {
    const row = this.db
      .prepare(
        `SELECT response_json FROM idempotency_keys WHERE project_id = ? AND actor_principal_id = ? AND idempotency_key = ?`,
      )
      .get(projectId, actorPrincipalId, key) as { response_json: string } | undefined;
    return row ? safeParseJson<T | null>(row.response_json, null) : null;
  }

  saveIdempotentResponse(
    projectId: string,
    actorPrincipalId: string,
    key: string,
    response: unknown,
  ): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO idempotency_keys (project_id, actor_principal_id, idempotency_key, response_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(projectId, actorPrincipalId, key, JSON.stringify(response), new Date().toISOString());
  }
}
