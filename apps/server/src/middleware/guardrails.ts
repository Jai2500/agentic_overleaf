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
  isWrite?: boolean;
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

/**
 * Match a POSIX file path against a simple glob pattern (`**`, `*`, `?`).
 */
export function matchGlob(pattern: string, filePath: string): boolean {
  const normPattern = pattern.replace(/\\/g, '/').replace(/^\/+/, '');
  const normPath = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normPattern === '**' || normPattern === '*') return true;

  // Escape regex metacharacters except * and ?
  let regexStr = '^';
  let i = 0;
  while (i < normPattern.length) {
    const ch = normPattern[i];
    if (ch === '*') {
      if (normPattern[i + 1] === '*') {
        // `**/` matches zero or more directories
        if (normPattern[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      regexStr += `\\${ch}`;
      i += 1;
    } else {
      regexStr += ch;
      i += 1;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr).test(normPath);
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
    found.add(m[1].toLowerCase());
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
    const project = this.sqlite.getProjectById(projectId);
    if (!project) {
      throw new AppError(404, 'project_not_found', `Project ${projectId} not found`);
    }

    const actionLabel = opts.action ?? 'access';
    const targetType = opts.targetType ?? 'project';
    const targetId = opts.targetId ?? projectId;

    // Cross-project token isolation
    if (ctx.tokenProjectId && ctx.tokenProjectId !== projectId) {
      this.logAudit(ctx, projectId, `denied.cross_project.${actionLabel}`, targetType, targetId, {
        token_project_id: ctx.tokenProjectId,
      });
      throw new AppError(
        403,
        'cross_project_forbidden',
        `Token is scoped to project ${ctx.tokenProjectId} and cannot access ${projectId}`,
      );
    }

    const principal = ctx.principal;

    if (principal.kind === 'human') {
      const member = this.sqlite.getProjectMember(projectId, principal.id);
      if (!member) {
        throw new AppError(403, 'not_project_member', 'You are not a member of this project');
      }
      const effectiveCapability = HUMAN_ROLE_TO_CAPABILITY[member.role];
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

    // Human-only gates (merge into main, decision discussion acts, agent management)
    if (opts.humanOnly) {
      this.logAudit(ctx, projectId, `denied.human_only.${actionLabel}`, targetType, targetId, {
        reason: 'human_only_gate',
      });
      throw new AppError(
        403,
        'human_only_action',
        `Action '${actionLabel}' requires a human principal and cannot be executed by an agent`,
      );
    }

    // Global & per-agent pause kill-switch (`423 Locked`) on writes
    if (opts.isWrite) {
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
    const normalizedExplicit = mentions.map((m) => m.replace(/^@/, '').trim().toLowerCase()).filter(Boolean);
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
  ): SynthesisCard {
    const proposals = new Set<string>(thread.linked_proposal_ids);
    const options: SynthesisCard['options'] = [];
    const disagreements: string[] = [];
    const consensus: string[] = [];
    const openQuestions: string[] = [];

    for (const m of messages) {
      for (const pid of m.linked_proposal_ids) proposals.add(pid);
      const author = principalsById.get(m.author_principal_id);
      const label = author ? `@${author.handle}` : m.author_principal_id;
      const snippet = m.body_md.replace(/\s+/g, ' ').trim().slice(0, 160);

      if (m.message_type === 'proposal') {
        options.push({
          label: `${label} proposal`,
          summary: snippet,
          linked_proposal_id: m.linked_proposal_ids[0] ?? null,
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
