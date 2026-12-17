import { createHash } from 'node:crypto';
import {
  DEFAULT_INLINE_MAX_AGENT_TURNS,
  HUMAN_ROLE_TO_CAPABILITY,
  capabilityAtLeast,
  createPrefixedId,
  intersectCapability,
  type AgentCapability,
  type HumanProjectRole,
  type Principal,
  type SynthesisCard,
} from '@colatex/shared';
import type {
  DiscussionMessageInternal,
  DiscussionThreadInternal,
  ProjectRowExtra,
  SqliteStore,
} from '../adapters/sqlite.js';
import { AppError } from '../errors.js';
import type { AuthContext } from './auth.js';

export interface AuthorizeOptions {
  requiredCapability: AgentCapability;
  humanOnly?: boolean;
  requireOwner?: boolean;
  isWrite?: boolean;
  enforcePause?: boolean;
  paths?: string[];
  action?: string;
  targetType?: string;
  targetId?: string | null;
}

export interface AuthorizedAccess {
  project: ProjectRowExtra;
  effectiveCapability: AgentCapability;
  ownerRole: HumanProjectRole;
}

const MAX_SYNTHESIS_SNIPPET_CHARS = 600;

/**
 * Normalize whitespace and truncate long text at a clean word boundary with `'…'`
 * so Thread Summary items stay readable without chopping mid-word.
 */
export function truncateAtWordBoundary(
  text: string,
  maxChars = MAX_SYNTHESIS_SNIPPET_CHARS,
): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  const budget = Math.max(1, maxChars - 1); // reserve 1 char for '…'
  const slice = normalized.slice(0, budget);
  if (normalized[budget] === ' ') {
    return `${slice.trimEnd()}…`;
  }
  const lastSpace = slice.lastIndexOf(' ');
  const cut =
    lastSpace >= Math.floor(budget * 0.5)
      ? slice.slice(0, lastSpace).trimEnd()
      : slice.trimEnd();
  return `${cut}…`;
}

type GlobToken =
  | { kind: 'globstar_slash' }
  | { kind: 'globstar' }
  | { kind: 'star' }
  | { kind: 'qmark' }
  | { kind: 'lit'; ch: string };

/**
 * Match a POSIX file path against a simple glob pattern (`**`, `*`, `?`)
 * using a strictly linear-time O(pattern * path) DP matcher (immune to ReDoS).
 */
export function matchGlob(pattern: string, filePath: string): boolean {
  const normPattern = pattern.replace(/\\/g, '/').replace(/^\/+/, '');
  const normPath = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normPattern === '**') return true;

  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < normPattern.length) {
    const ch = normPattern[i];
    if (ch === '*') {
      if (normPattern[i + 1] === '*') {
        // Collapse consecutive `*` runs beyond `**`
        const precededByBoundary = i === 0 || normPattern[i - 1] === '/';
        let end = i + 2;
        while (end < normPattern.length && normPattern[end] === '*') end += 1;
        if (precededByBoundary && normPattern[end] === '/') {
          tokens.push({ kind: 'globstar_slash' });
          i = end + 1;
        } else {
          tokens.push({ kind: 'globstar' });
          i = end;
        }
      } else {
        tokens.push({ kind: 'star' });
        i += 1;
      }
    } else if (ch === '?') {
      tokens.push({ kind: 'qmark' });
      i += 1;
    } else {
      tokens.push({ kind: 'lit', ch });
      i += 1;
    }
  }

  const n = normPath.length;
  let prev = new Uint8Array(n + 1);
  let curr = new Uint8Array(n + 1);
  prev[0] = 1;

  for (const tok of tokens) {
    curr.fill(0);
    if (tok.kind === 'globstar') {
      let seen = prev[0] === 1;
      curr[0] = prev[0];
      for (let j = 1; j <= n; j++) {
        if (prev[j] === 1) seen = true;
        if (seen) curr[j] = 1;
      }
    } else if (tok.kind === 'globstar_slash') {
      let seen = prev[0] === 1;
      curr[0] = prev[0];
      for (let j = 1; j <= n; j++) {
        if (prev[j] === 1 || (seen && normPath.charCodeAt(j - 1) === 47)) {
          curr[j] = 1;
        }
        if (prev[j] === 1) seen = true;
      }
    } else if (tok.kind === 'star') {
      curr[0] = prev[0];
      for (let j = 1; j <= n; j++) {
        if (prev[j] === 1 || (curr[j - 1] === 1 && normPath.charCodeAt(j - 1) !== 47)) {
          curr[j] = 1;
        }
      }
    } else if (tok.kind === 'qmark') {
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] === 1 && normPath.charCodeAt(j - 1) !== 47) {
          curr[j] = 1;
        }
      }
    } else {
      const targetCode = tok.ch.charCodeAt(0);
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] === 1 && normPath.charCodeAt(j - 1) === targetCode) {
          curr[j] = 1;
        }
      }
    }

    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n] === 1;
}

export function isPathAllowedByScope(
  filePath: string,
  allowPaths: string[],
  denyPaths: string[],
): boolean {
  for (const deny of denyPaths) {
    if (matchGlob(deny, filePath)) return false;
  }
  if (allowPaths.length === 0) return true;
  return allowPaths.some((allow) => matchGlob(allow, filePath));
}

export function extractMentionsFromText(text: string): string[] {
  const found = new Set<string>();
  const re = /(?:^|[\s(])@([a-zA-Z0-9][a-zA-Z0-9._-]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const cleaned = m[1].replace(/\.+$/, '').toLowerCase();
    if (cleaned) found.add(cleaned);
  }
  return Array.from(found);
}

const EMPTY_AGREEMENT_PHRASE =
  '(?:\\+1|👍|lgtm|agreed?|i\\s+agree(?:\\s+with\\s+@[\\w.-]+)?|sounds\\s+good|great\\s+point|good\\s+point|looks\\s+good(?:\\s+to\\s+me)?|same\\s+here|seconded|makes\\s+sense)';

const EMPTY_AGREEMENT_RE = new RegExp(
  `^${EMPTY_AGREEMENT_PHRASE}(?:[,;!\\s-]+${EMPTY_AGREEMENT_PHRASE})*[!. ]*$`,
  'i',
);

export function isEmptyAgreementPost(body: string): boolean {
  const trimmed = body.trim();
  if (trimmed.length >= 45) return false;
  return EMPTY_AGREEMENT_RE.test(trimmed);
}

export function normalizeContentHash(files: Record<string, string>): string {
  const hash = createHash('sha256');
  const sortedPaths = Object.keys(files).sort();
  for (const p of sortedPaths) {
    hash.update(p);
    hash.update('\0');
    hash.update(files[p].replace(/\s+/g, ' ').trim());
    hash.update('\0');
  }
  return hash.digest('hex');
}

export class MiddlewarePipeline {
  private readonly sqlite: SqliteStore;

  constructor(sqlite: SqliteStore) {
    this.sqlite = sqlite;
  }

  logAudit(
    ctx: AuthContext,
    projectId: string,
    action: string,
    targetType: string,
    targetId: string | null,
    metadata: Record<string, unknown> = {},
  ): void {
    this.sqlite.insertAuditEvent({
      id: createPrefixedId('aud'),
      project_id: projectId,
      actor_principal_id: ctx.principal.id,
      owner_user_id: ctx.principal.owner_user_id,
      adapter: ctx.adapter,
      token_id: ctx.tokenId,
      action,
      target_type: targetType,
      target_id: targetId,
      metadata,
      created_at: new Date().toISOString(),
    });
  }

  /**
   * Enforce unified AuthZ:
   * `EffectivePerms(agent) = Perms(owner_user) ∩ Capability(agent) ∩ ProjectAgentPolicy ∩ PathScope`
   * Also enforces per-agent pause (`423 Locked`), global `agents_paused` (`423 Locked`),
   * cross-project token isolation (`403`), and human-only gates (`403`).
   */
  authorize(ctx: AuthContext, projectId: string, opts: AuthorizeOptions): AuthorizedAccess {
    const actionLabel = opts.action ?? 'access';
    const targetType = opts.targetType ?? 'project';
    const targetId = opts.targetId ?? projectId;

    // Cross-project token isolation BEFORE project lookup (logs to caller's own project, never victim project!)
    if (ctx.tokenProjectId && ctx.tokenProjectId !== projectId) {
      this.logAudit(ctx, ctx.tokenProjectId, `denied.cross_project.${actionLabel}`, targetType, targetId, {
        attempted_project_id: projectId,
      });
      throw new AppError(
        403,
        'cross_project_forbidden',
        `Token is scoped to project ${ctx.tokenProjectId} and cannot access ${projectId}`,
      );
    }

    const project = this.sqlite.getProjectById(projectId);
    if (!project) {
      throw new AppError(404, 'project_not_found', `Project ${projectId} not found`);
    }

    const principal = ctx.principal;

    if (principal.kind === 'human') {
      const member = this.sqlite.getProjectMember(projectId, principal.id);
      if (!member) {
        // Return uniform 404 to avoid leaking whether an arbitrary projectId exists
        throw new AppError(404, 'project_not_found', `Project ${projectId} not found`);
      }
      const effectiveCapability = HUMAN_ROLE_TO_CAPABILITY[member.role];
      if (opts.requireOwner && member.role !== 'owner') {
        this.logAudit(ctx, projectId, `denied.owner_only.${actionLabel}`, targetType, targetId, {
          role: member.role,
        });
        throw new AppError(
          403,
          'owner_only_action',
          `Action '${actionLabel}' requires project owner permissions`,
        );
      }
      if (!capabilityAtLeast(effectiveCapability, opts.requiredCapability)) {
        this.logAudit(ctx, projectId, `denied.rbac.${actionLabel}`, targetType, targetId, {
          required: opts.requiredCapability,
          effective: effectiveCapability,
        });
        throw new AppError(
          403,
          'insufficient_permissions',
          `Role '${member.role}' does not satisfy required capability '${opts.requiredCapability}'`,
        );
      }
      return { project, effectiveCapability, ownerRole: member.role };
    }

    // Agent Principal checks
    if (!principal.owner_user_id) {
      throw new AppError(403, 'agent_missing_owner', 'Agent principal has no sponsoring human owner');
    }

    if (principal.scope && principal.scope.project_id !== projectId) {
      throw new AppError(
        403,
        'cross_project_forbidden',
        `Agent @${principal.handle} is scoped to project ${principal.scope.project_id}`,
      );
    }

    const ownerMember = this.sqlite.getProjectMember(projectId, principal.owner_user_id);
    if (!ownerMember) {
      throw new AppError(
        403,
        'agent_owner_not_member',
        'Sponsoring human owner is no longer a member of this project',
      );
    }

    // Human-only / owner-only gates (merge into main, decision discussion acts, agent & member management)
    if (opts.humanOnly || opts.requireOwner) {
      this.logAudit(ctx, projectId, `denied.human_only.${actionLabel}`, targetType, targetId, {
        reason: opts.requireOwner ? 'owner_only_gate' : 'human_only_gate',
      });
      throw new AppError(
        403,
        'human_only_action',
        `Action '${actionLabel}' requires a human principal and cannot be executed by an agent`,
      );
    }

    // Global & per-agent pause kill-switch (`423 Locked`) on writes or explicitly pause-gated ops
    if (opts.isWrite || opts.enforcePause) {
      if (project.policy.agents_paused) {
        this.logAudit(ctx, projectId, `denied.paused.${actionLabel}`, targetType, targetId, {
          scope: 'project',
        });
        throw new AppError(
          423,
          'agents_paused',
          'All agents are currently paused by a project owner',
        );
      }
      if (principal.status === 'paused') {
        this.logAudit(ctx, projectId, `denied.paused.${actionLabel}`, targetType, targetId, {
          scope: 'agent',
        });
        throw new AppError(
          423,
          'agent_paused',
          `Agent @${principal.handle} is currently paused`,
        );
      }
    }

    const rawAgentCap = principal.capability ?? 'observer';
    // Phase 1 effective ceiling: intersect owner role, agent capability, and project read-only policy
    const effectiveCapability = intersectCapability(
      ownerMember.role,
      rawAgentCap,
      project.policy.agents_read_only,
    );

    if (!capabilityAtLeast(effectiveCapability, opts.requiredCapability)) {
      this.logAudit(ctx, projectId, `denied.rbac.${actionLabel}`, targetType, targetId, {
        required: opts.requiredCapability,
        effective: effectiveCapability,
        owner_role: ownerMember.role,
        agent_capability: rawAgentCap,
        agents_read_only: project.policy.agents_read_only,
      });
      throw new AppError(
        403,
        'insufficient_capability',
        `Agent effective capability '${effectiveCapability}' is below required '${opts.requiredCapability}'`,
      );
    }

    // Path scope check (`allow_paths \ deny_paths`)
    if (opts.paths && opts.paths.length > 0 && principal.scope) {
      for (const p of opts.paths) {
        if (!isPathAllowedByScope(p, principal.scope.allow_paths, principal.scope.deny_paths)) {
          this.logAudit(ctx, projectId, `denied.path_scope.${actionLabel}`, targetType, targetId, {
            path: p,
            allow_paths: principal.scope.allow_paths,
            deny_paths: principal.scope.deny_paths,
          });
          throw new AppError(
            403,
            'path_scope_denied',
            `Agent @${principal.handle} is not permitted to modify path '${p}'`,
            { path: p },
          );
        }
      }
    }

    return { project, effectiveCapability, ownerRole: ownerMember.role };
  }

  /**
   * Enforce mandatory non-empty `rationale` (`422`).
   */
  assertRationalePresent(ctx: AuthContext, projectId: string, rationale: string | undefined): void {
    if (!rationale || rationale.trim().length === 0) {
      this.logAudit(ctx, projectId, 'denied.missing_rationale', 'proposal', null, {});
      throw new AppError(
        422,
        'missing_rationale',
        'A non-empty rationale explaining why the change is proposed is mandatory',
      );
    }
  }

  /**
   * Enforce `max_open_proposals` per agent per project (default 5).
   */
  assertOpenProposalCap(ctx: AuthContext, project: ProjectRowExtra): void {
    if (ctx.principal.kind !== 'agent') return;
    const openCount = this.sqlite.countOpenProposalsByAuthor(project.id, ctx.principal.id);
    const maxCap = project.policy.max_open_proposals_per_agent;
    if (openCount >= maxCap) {
      this.logAudit(ctx, project.id, 'denied.max_open_proposals', 'proposal', null, {
        open_count: openCount,
        max_open_proposals: maxCap,
      });
      throw new AppError(
        429,
        'max_open_proposals_reached',
        `Agent @${ctx.principal.handle} already has ${openCount} open proposals (limit: ${maxCap}). Update or withdraw an existing proposal first.`,
        { open_count: openCount, max_open_proposals: maxCap },
      );
    }
  }

  /**
   * Enforce agent `@all` broadcast ban (`403 Forbidden`, `agent_broadcast_forbidden`).
   */
  assertNoAgentBroadcastAll(
    ctx: AuthContext,
    projectId: string,
    mentions: string[],
    bodyMd: string,
    targetId: string | null,
  ): string[] {
    const normalizedExplicit = mentions
      .map((m) => m.replace(/^@/, '').trim().replace(/\.+$/, '').toLowerCase())
      .filter(Boolean);
    const fromBody = extractMentionsFromText(bodyMd);
    const merged = Array.from(new Set([...normalizedExplicit, ...fromBody]));

    if (ctx.principal.kind === 'agent' && merged.includes('all')) {
      this.logAudit(ctx, projectId, 'denied.agent_broadcast_all', 'discussion', targetId, {
        mentions: merged,
      });
      throw new AppError(
        403,
        'agent_broadcast_forbidden',
        'Agents are strictly forbidden from using @all broadcasts. Mention specific principals instead.',
      );
    }
    return merged;
  }

  /**
   * Enforce empty agreement post suppression for agents (`422`, `use_endorse_message_instead`).
   */
  assertSubstantiveAgentMessage(
    ctx: AuthContext,
    projectId: string,
    messageType: string,
    bodyMd: string,
    linkedProposalIds: string[],
    referencedHunkIds: string[],
    threadId: string,
  ): void {
    if (ctx.principal.kind !== 'agent') return;
    if (
      messageType === 'comment' &&
      linkedProposalIds.length === 0 &&
      referencedHunkIds.length === 0 &&
      isEmptyAgreementPost(bodyMd)
    ) {
      this.logAudit(ctx, projectId, 'denied.empty_agreement', 'discussion', threadId, {
        body_preview: bodyMd.slice(0, 60),
      });
      throw new AppError(
        422,
        'use_endorse_message_instead',
        'Empty agreement posts ("+1", "I agree") are rejected for agents. Use endorse_message instead.',
      );
    }
  }

  /**
   * Check inline comment thread agent turn cap (default 2 turns without human).
   */
  assertInlineCommentTurnBudget(
    ctx: AuthContext,
    projectId: string,
    threadId: string,
    agentTurnsSinceHuman: number,
  ): void {
    if (ctx.principal.kind !== 'agent') return;
    if (agentTurnsSinceHuman >= DEFAULT_INLINE_MAX_AGENT_TURNS) {
      this.logAudit(ctx, projectId, 'denied.inline_turn_budget', 'comment_thread', threadId, {
        agent_turns_since_human: agentTurnsSinceHuman,
        max_inline_turns: DEFAULT_INLINE_MAX_AGENT_TURNS,
      });
      throw new AppError(
        429,
        'inline_turn_budget_reached',
        `Inline comment thread reached maximum ${DEFAULT_INLINE_MAX_AGENT_TURNS} agent turns without human input. Promote to the Discussion Board or wait for a human reply.`,
        {
          agent_turns_since_human: agentTurnsSinceHuman,
          max_inline_turns: DEFAULT_INLINE_MAX_AGENT_TURNS,
        },
      );
    }
  }

  /**
   * Build a deterministic Co-STORM Synthesis Card summarizing thread messages & linked proposals.
   */
  buildSynthesisCard(
    thread: DiscussionThreadInternal,
    messages: DiscussionMessageInternal[],
    principalsById: Map<string, Principal>,
    generatedByPrincipalId: string | null,
    reason?: string,
    isProposalAllowed?: (proposalId: string) => boolean,
  ): SynthesisCard {
    const allowed = (pid: string): boolean => (isProposalAllowed ? isProposalAllowed(pid) : true);
    const proposals = new Set<string>(thread.linked_proposal_ids.filter(allowed));
    const options: SynthesisCard['options'] = [];
    const disagreements: string[] = [];
    const consensus: string[] = [];
    const openQuestions: string[] = [];

    for (const m of messages) {
      const msgVisibleProposals = m.linked_proposal_ids.filter(allowed);
      for (const pid of msgVisibleProposals) proposals.add(pid);
      const author = principalsById.get(m.author_principal_id);
      const label = author ? `@${author.handle}` : m.author_principal_id;
      const snippet = truncateAtWordBoundary(m.body_md, MAX_SYNTHESIS_SNIPPET_CHARS);

      if (m.message_type === 'proposal') {
        options.push({
          label: `${label} proposal`,
          summary: snippet,
          linked_proposal_id: msgVisibleProposals[0] ?? null,
        });
      } else if (m.message_type === 'critique') {
        disagreements.push(`${label}: ${snippet}`);
      } else if (m.message_type === 'question') {
        openQuestions.push(`${label}: ${snippet}`);
      } else if (m.message_type === 'synthesis' || m.message_type === 'evidence') {
        consensus.push(`${label}: ${snippet}`);
      }
    }

    if (reason) {
      openQuestions.unshift(reason);
    }
    if (consensus.length === 0 && messages.length > 0) {
      consensus.push(`Thread "${thread.title}" has ${messages.length} contributions awaiting human review.`);
    }

    return {
      generated_at: new Date().toISOString(),
      generated_by_principal_id: generatedByPrincipalId,
      consensus: consensus.slice(0, 5),
      unresolved_tradeoffs: disagreements.slice(0, 5),
      options: options.slice(0, 5),
      open_human_questions: openQuestions.slice(0, 5),
      linked_proposal_ids: Array.from(proposals),
    };
  }

  /**
   * Ping-Pong Cycle Detector:
   * Inspects the trailing window of messages since the last human message.
   * If 2 distinct agents alternate `A -> B -> A -> B` (4 consecutive pairwise exchanges)
   * without introducing any new artifact/proposal diff hash, detects an impasse!
   */
  detectPingPongImpasse(
    messages: DiscussionMessageInternal[],
    principalsById: Map<string, Principal>,
  ): boolean {
    // Collect agent messages after the last human message
    const recentAgentMsgs: DiscussionMessageInternal[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      const author = principalsById.get(m.author_principal_id);
      if (author && author.kind === 'human') break;
      recentAgentMsgs.unshift(m);
    }

    if (recentAgentMsgs.length < 4) return false;

    const tail = recentAgentMsgs.slice(-4);
    const [m0, m1, m2, m3] = tail;
    const isAlternatingPair =
      m0.author_principal_id !== m1.author_principal_id &&
      m2.author_principal_id === m0.author_principal_id &&
      m3.author_principal_id === m1.author_principal_id;

    if (!isAlternatingPair) return false;

    // Check if any new artifact diff hash (distinct non-null hash) was introduced in the last 2 turns
    const seenEarlier = new Set<string>();
    if (m0.artifact_hash) seenEarlier.add(m0.artifact_hash);
    if (m1.artifact_hash) seenEarlier.add(m1.artifact_hash);

    const hasNewArtifact =
      (m2.artifact_hash !== null && !seenEarlier.has(m2.artifact_hash)) ||
      (m3.artifact_hash !== null && !seenEarlier.has(m3.artifact_hash));

    return !hasNewArtifact;
  }
}
