/**
 * Canonical CoLaTeX constants, defaults, and ref/key helpers.
 * Single source of truth aligned with docs/MASTER_PLAN.md Section 3.
 */

export const DEFAULT_SERVER_PORT = 8443;
export const DEFAULT_DAEMON_PORT = 47821;
export const DEFAULT_DAEMON_HOST = '127.0.0.1';
export const DEFAULT_DAEMON_URL = `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}`;

export const API_BASE_PATH = '/api/v1';
export const MCP_ENDPOINT_PATH = '/mcp';
export const YJS_WS_PATH = '/ws/yjs';
export const GIT_HTTP_BASE_PATH = '/git';
export const MDNS_SERVICE_TYPE = '_colatex._tcp.local';

export const CANONICAL_MAIN_REF = 'refs/heads/main';
export const PROPOSAL_REF_PREFIX = 'refs/proposals/';

/** Default proposal visibility: team_visible (with owner_staged supported). */
export const DEFAULT_PROPOSAL_VISIBILITY = 'team_visible' as const;
export const DEFAULT_AGENT_CAPABILITY = 'proposer' as const;
export const DEFAULT_COMPILE_ENGINE = 'pdflatex' as const;
export const DEFAULT_CALMNESS_MODE = 'co_writing' as const;

/** Anti-chaos & attention ergonomics defaults (MASTER_PLAN Section 3.5 & 3.6). */
export const DEFAULT_MAX_AGENT_TURNS_WITHOUT_HUMAN = 6;
export const DEFAULT_MAX_TURNS_PER_AGENT_PER_ROUND = 2;
export const DEFAULT_INLINE_MAX_AGENT_TURNS = 2;
export const DEFAULT_MAX_OPEN_PROPOSALS = 5;
export const DEFAULT_ROLE_MENTION_FANOUT_CAP = 3;
export const DEFAULT_SOFT_LEASE_MAX_TTL_SECONDS = 300;

export const ACTIVE_TYPING_SHIELD_MS = 15_000;
export const HUMAN_TERRITORY_COOLDOWN_MS = 60_000;
export const COMPILE_DEBOUNCE_MS = 600;
export const COMPILE_ERROR_STORM_DELAY_MS = 15_000;
export const CRDT_MATERIALIZE_QUIESCENCE_MS = 180_000;
export const WS_KEEPALIVE_INTERVAL_MS = 25_000;
export const BREAKPOINT_IDLE_MS = 90_000;

export const TOKEN_PREFIXES = {
  AGENT: 'colatex_agt_',
  PAT: 'colatex_pat_',
  SESSION: 'colatex_ses_',
} as const;

export const GIT_TRAILERS = {
  APPROVED_BY: 'Approved-by',
  PROPOSED_BY_AGENT: 'Proposed-by-Agent',
  AGENT_OWNER: 'Agent-Owner',
  AGENT_HARNESS: 'Agent-Harness',
  PROPOSAL_ID: 'Proposal-Id',
  LINKED_DISCUSSION: 'Linked-Discussion',
} as const;

/**
 * Canonical handle-independent server Git ref for a proposal.
 * Example: proposalGitRef('prp_019...') => 'refs/proposals/prp_019...'
 */
export function proposalGitRef(proposalId: string): string {
  const trimmed = proposalId.trim();
  if (!trimmed) {
    throw new Error('proposalId must be a non-empty string');
  }
  return `${PROPOSAL_REF_PREFIX}${trimmed}`;
}

/**
 * Extract the proposal ID from a canonical `refs/proposals/<id>` ref, or null if invalid.
 */
export function parseProposalGitRef(ref: string): string | null {
  if (!ref.startsWith(PROPOSAL_REF_PREFIX)) return null;
  const id = ref.slice(PROPOSAL_REF_PREFIX.length);
  return id.length > 0 && !id.includes('/') ? id : null;
}

function normalizeProjectKey(projectId: string): string {
  const trimmed = projectId.trim();
  if (!trimmed) {
    throw new Error('projectId must be a non-empty string');
  }
  return trimmed.startsWith('prj_') ? trimmed : `prj_${trimmed}`;
}

/**
 * Canonical Yjs document key for a project's manifest doc: `prj_<id>:manifest`.
 */
export function manifestDocKey(projectId: string): string {
  return `${normalizeProjectKey(projectId)}:manifest`;
}

/**
 * Canonical Yjs document key for a project's text file doc: `prj_<id>:file:<file_id>`.
 */
export function fileDocKey(projectId: string, fileId: string): string {
  const trimmedFileId = fileId.trim();
  if (!trimmedFileId) {
    throw new Error('fileId must be a non-empty string');
  }
  return `${normalizeProjectKey(projectId)}:file:${trimmedFileId}`;
}
