import type {
  ClashGroup,
  CompileDiagnostic,
  DiscussionThread,
  DocumentFile,
  Proposal,
  SoftLease,
} from '@colatex/shared';
import type { ProjectSectionSummary } from '../../api/client';
import {
  UNTRUSTED_DATA_PROMPT_NOTE,
  sanitizePromptField,
  wrapUntrustedPromptData,
} from '../../utils/security';
import type { ResolvedTrackedChange } from '../../editor/trackChanges';
import type { AwarenessPresenceUser } from '../../stores/yjsManager';
import type { DaemonStatus, OrchestrationCompanionTab } from '../../stores/workspaceStore';
import {
  filterTopLevelActiveProposals,
  findLinkedDiscussionForProposal,
} from '../ProposalsPanel';
import { isDiscussionClosed, resolveDiscussionLinkedProposalIds } from '../DiscussionsPanel';

export const SYNTHETIC_OTHER_SECTION_ID = '__other__';

export type ProposalWithWarningCounts = Proposal & {
  blocking_warning_count?: number;
  merge_warning_count?: number;
};

export type TriageBucket =
  | 'needs_attention'
  | 'awaiting_human'
  | 'ready'
  | 'staged_and_tc'
  | 'history';

export type TriageQuickFilter = 'all' | 'clashes' | 'awaiting' | 'ready' | 'errors';

interface BaseTriageItem {
  id: string;
  bucket: TriageBucket;
  tier: 1 | 2 | 3 | 4 | 5;
  title: string;
  subtitle: string;
  updatedAt: string;
  sectionIds: string[];
  filePaths: string[];
  agentPrincipalIds: string[];
}

export interface ClashGroupTriageItem extends BaseTriageItem {
  kind: 'clash_group';
  clashGroup: ClashGroup;
  proposals: ProposalWithWarningCounts[];
}

export interface ProposalTriageItem extends BaseTriageItem {
  kind: 'proposal';
  proposal: ProposalWithWarningCounts;
  linkedDiscussion: DiscussionThread | null;
}

export interface DiscussionTriageItem extends BaseTriageItem {
  kind: 'discussion';
  discussion: DiscussionThread;
  needsHumanDecision: boolean;
}

export interface DiagnosticGroupTriageItem extends BaseTriageItem {
  kind: 'diagnostic_group';
  filePath: string;
  diagnostics: CompileDiagnostic[];
}

export interface TrackChangeGroupTriageItem extends BaseTriageItem {
  kind: 'track_change_group';
  fileId: string;
  filePath: string;
  changes: ResolvedTrackedChange[];
}

export type TriageQueueItem =
  | ClashGroupTriageItem
  | ProposalTriageItem
  | DiscussionTriageItem
  | DiagnosticGroupTriageItem
  | TrackChangeGroupTriageItem;

export interface SectionActivityEntry {
  sectionId: string;
  title: string;
  level: number;
  path: string | null;
  startLine: number;
  endLine: number;
  wordCount: number;
  isSynthetic: boolean;
  openProposals: number;
  clashCount: number;
  discussionCount: number;
  errorCount: number;
  novelClaimCount: number;
  activeHumans: AwarenessPresenceUser[];
  activeLeases: SoftLease[];
  heat: 'critical' | 'attention' | 'active' | 'quiet';
}

export interface TriageQueueCounts {
  totalActive: number;
  clashes: number;
  awaitingHuman: number;
  ready: number;
  errors: number;
  stagedAndTc: number;
  history: number;
}

export interface TriageQueueResult {
  activeItems: TriageQueueItem[];
  historyItems: TriageQueueItem[];
  counts: TriageQueueCounts;
}

export function getProposalReviewedFileKey(
  proposalId: string,
  revisionNumber: number,
  filePath: string,
): string {
  return `${proposalId}:${revisionNumber}:${filePath}`;
}

export function requiresAcceptConfirmation(proposal: ProposalWithWarningCounts): boolean {
  const novelClaims = proposal.verification_badges.novel_claim_flags?.length ?? 0;
  return proposal.mergeability === 'auto_rebased' || novelClaims > 0;
}

export function hasProposalBlockingIssue(proposal: ProposalWithWarningCounts): boolean {
  const badges = proposal.verification_badges;
  const compileFail = badges.compile_status === 'fail';
  const refBroken = badges.ref_integrity !== 'ok' && badges.ref_integrity !== 'unchecked';
  const blockingWarnings = (proposal.blocking_warning_count ?? 0) > 0;
  return proposal.mergeability === 'conflicted' || compileFail || refBroken || blockingWarnings;
}

export function isDiscussionAwaitingHuman(thread: DiscussionThread): boolean {
  if (isDiscussionClosed(thread)) return false;
  return (
    thread.stage === 'awaiting_human' ||
    thread.stage === 'blind_propose' ||
    thread.agent_turns_since_human >= thread.max_agent_turns_without_human
  );
}

/**
 * Returns true if the keyboard event target is an editable field or CodeMirror editor
 * where single-key Orchestration triage shortcuts MUST be suppressed.
 */
export function isShortcutTargetEditable(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  if (el.getAttribute?.('contenteditable') === 'true') return true;
  if (typeof el.closest === 'function') {
    if (el.closest('.cm-editor')) return true;
    if (el.closest('[contenteditable="true"]')) return true;
  }
  return false;
}

/**
 * User-approved Smart Companion Tab resolution:
 * - If the user explicitly clicked a companion tab (`pinned === true`), honor `currentTab`.
 * - Otherwise: open `'discussion'` when the selected item is a Discussion OR a Proposal with a
 *   linked Discussion; otherwise open `'pdf'` when the compiler is connected, else `'discussion'`.
 */
export function resolveSmartCompanionTab(params: {
  pinned: boolean;
  currentTab: OrchestrationCompanionTab;
  selectedItem: TriageQueueItem | null;
  daemonStatus: DaemonStatus;
}): OrchestrationCompanionTab {
  const { pinned, currentTab, selectedItem, daemonStatus } = params;
  if (pinned) return currentTab;

  const compilerConnected =
    daemonStatus !== 'disconnected' && daemonStatus !== 'pna_blocked';

  if (!selectedItem) {
    return compilerConnected ? 'pdf' : 'discussion';
  }
  if (selectedItem.kind === 'discussion') {
    return 'discussion';
  }
  if (selectedItem.kind === 'proposal') {
    if (selectedItem.linkedDiscussion) {
      return 'discussion';
    }
    return compilerConnected ? 'pdf' : 'discussion';
  }
  if (selectedItem.kind === 'clash_group') {
    return compilerConnected ? 'pdf' : 'discussion';
  }
  if (selectedItem.kind === 'diagnostic_group') {
    return 'editor';
  }
  if (selectedItem.kind === 'track_change_group') {
    return 'editor';
  }
  return compilerConnected ? 'pdf' : 'discussion';
}

function matchSectionsForFileRange(
  filePath: string,
  startLine: number,
  endLine: number,
  sections: readonly ProjectSectionSummary[],
): string[] {
  const matched: string[] = [];
  for (const sec of sections) {
    if (!sec.path || sec.path !== filePath) continue;
    if (startLine <= sec.end_line && endLine >= sec.start_line) {
      matched.push(sec.section_id);
    }
  }
  return matched.length > 0 ? matched : [SYNTHETIC_OTHER_SECTION_ID];
}

function mapProposalSectionIds(
  proposal: Proposal,
  sections: readonly ProjectSectionSummary[],
): string[] {
  const ids = new Set<string>();
  const hunks = proposal.hunks ?? [];
  if (hunks.length > 0) {
    for (const h of hunks) {
      const sLine = h.start_line ?? 1;
      const eLine = h.end_line ?? sLine;
      for (const sid of matchSectionsForFileRange(h.file_path, sLine, eLine, sections)) {
        ids.add(sid);
      }
    }
  } else {
    for (const fp of proposal.files_touched) {
      const fileSecs = sections.filter((s) => s.path === fp);
      if (fileSecs.length > 0) {
        ids.add(fileSecs[0].section_id);
      } else {
        ids.add(SYNTHETIC_OTHER_SECTION_ID);
      }
    }
  }
  if (ids.size === 0) ids.add(SYNTHETIC_OTHER_SECTION_ID);
  return Array.from(ids);
}

function mapDiscussionSectionIds(
  thread: DiscussionThread,
  proposalsById: Map<string, Proposal>,
  sections: readonly ProjectSectionSummary[],
): string[] {
  const ids = new Set<string>();
  if (thread.scope_type === 'section' && thread.scope_ref) {
    const exact = sections.find(
      (s) => s.section_id === thread.scope_ref || s.title === thread.scope_ref,
    );
    if (exact) ids.add(exact.section_id);
  }
  for (const pid of resolveDiscussionLinkedProposalIds(thread)) {
    const p = proposalsById.get(pid);
    if (p) {
      for (const sid of mapProposalSectionIds(p, sections)) {
        ids.add(sid);
      }
    }
  }
  if (ids.size === 0) ids.add(SYNTHETIC_OTHER_SECTION_ID);
  return Array.from(ids);
}

export function buildSectionActivityList(params: {
  sections: readonly ProjectSectionSummary[];
  proposals: readonly ProposalWithWarningCounts[];
  clashGroups: readonly ClashGroup[];
  discussions: readonly DiscussionThread[];
  diagnostics: readonly CompileDiagnostic[];
  presenceUsers: readonly AwarenessPresenceUser[];
  leases: readonly SoftLease[];
}): SectionActivityEntry[] {
  const { sections, proposals, clashGroups, discussions, diagnostics, presenceUsers, leases } =
    params;

  const openProposals = filterTopLevelActiveProposals(
    proposals.filter((p) => p.status === 'open' || p.status === 'draft'),
  ).visible;
  const openDiscussions = discussions.filter((d) => !isDiscussionClosed(d));
  const proposalsById = new Map<string, Proposal>(proposals.map((p) => [p.id, p]));
  const errorDiags = diagnostics.filter((d) => d.severity === 'error');
  const humans = presenceUsers.filter((u) => u.kind === 'human');

  const entries: SectionActivityEntry[] = sections.map((sec) => ({
    sectionId: sec.section_id,
    title: sec.title,
    level: sec.level,
    path: sec.path ?? null,
    startLine: sec.start_line,
    endLine: sec.end_line,
    wordCount: sec.word_count,
    isSynthetic: false,
    openProposals: 0,
    clashCount: 0,
    discussionCount: 0,
    errorCount: 0,
    novelClaimCount: 0,
    activeHumans: [],
    activeLeases: [],
    heat: 'quiet',
  }));

  const otherEntry: SectionActivityEntry = {
    sectionId: SYNTHETIC_OTHER_SECTION_ID,
    title: 'Preamble, Refs & Assets',
    level: 2,
    path: null,
    startLine: 1,
    endLine: 1,
    wordCount: 0,
    isSynthetic: true,
    openProposals: 0,
    clashCount: 0,
    discussionCount: 0,
    errorCount: 0,
    novelClaimCount: 0,
    activeHumans: [],
    activeLeases: [],
    heat: 'quiet',
  };

  const entryMap = new Map<string, SectionActivityEntry>(
    entries.map((e) => [e.sectionId, e]),
  );
  entryMap.set(SYNTHETIC_OTHER_SECTION_ID, otherEntry);

  for (const prop of openProposals) {
    const sids = mapProposalSectionIds(prop, sections);
    const novelCount = prop.verification_badges.novel_claim_flags?.length ?? 0;
    for (const sid of sids) {
      const target = entryMap.get(sid) ?? otherEntry;
      target.openProposals += 1;
      target.novelClaimCount += novelCount;
    }
  }

  for (const cg of clashGroups) {
    const sids = matchSectionsForFileRange(cg.file_path, cg.start_line, cg.end_line, sections);
    for (const sid of sids) {
      const target = entryMap.get(sid) ?? otherEntry;
      target.clashCount += 1;
    }
  }

  for (const thread of openDiscussions) {
    const sids = mapDiscussionSectionIds(thread, proposalsById, sections);
    for (const sid of sids) {
      const target = entryMap.get(sid) ?? otherEntry;
      target.discussionCount += 1;
    }
  }

  for (const diag of errorDiags) {
    const line = diag.line ?? 1;
    const sids = matchSectionsForFileRange(diag.path, line, line, sections);
    for (const sid of sids) {
      const target = entryMap.get(sid) ?? otherEntry;
      target.errorCount += 1;
    }
  }

  for (const u of humans) {
    if (!u.activeFilePath) continue;
    const line = u.cursorLine ?? 1;
    const sids = matchSectionsForFileRange(u.activeFilePath, line, line, sections);
    const target = entryMap.get(sids[0]) ?? otherEntry;
    if (!target.activeHumans.some((existing) => existing.principalId === u.principalId)) {
      target.activeHumans.push(u);
    }
  }

  for (const lease of leases) {
    let target: SectionActivityEntry | undefined;
    if (lease.section_id) {
      target = entryMap.get(lease.section_id);
    }
    if (!target) {
      const fileSec = sections.find((s) => s.path === lease.path);
      target = fileSec ? entryMap.get(fileSec.section_id) : otherEntry;
    }
    if (target && !target.activeLeases.some((l) => l.lease_id === lease.lease_id)) {
      target.activeLeases.push(lease);
    }
  }

  const allEntries = [...entries];
  const hasOtherActivity =
    otherEntry.openProposals > 0 ||
    otherEntry.clashCount > 0 ||
    otherEntry.discussionCount > 0 ||
    otherEntry.errorCount > 0 ||
    otherEntry.activeLeases.length > 0 ||
    entries.length === 0;
  if (hasOtherActivity) {
    allEntries.push(otherEntry);
  }

  for (const entry of allEntries) {
    if (entry.clashCount > 0 || entry.errorCount > 0) {
      entry.heat = 'critical';
    } else if (entry.discussionCount > 0 || entry.novelClaimCount > 0) {
      entry.heat = 'attention';
    } else if (entry.openProposals > 0 || entry.activeLeases.length > 0) {
      entry.heat = 'active';
    } else {
      entry.heat = 'quiet';
    }
  }

  return allEntries;
}

export function buildTriageQueue(params: {
  proposals: readonly ProposalWithWarningCounts[];
  clashGroups: readonly ClashGroup[];
  discussions: readonly DiscussionThread[];
  diagnostics: readonly CompileDiagnostic[];
  sections: readonly ProjectSectionSummary[];
  files: readonly DocumentFile[];
  activeFileId: string | null;
  activeFileTrackedChanges: readonly ResolvedTrackedChange[];
  currentPrincipalId: string;
}): TriageQueueResult {
  const {
    proposals,
    clashGroups,
    discussions,
    diagnostics,
    sections,
    files,
    activeFileId,
    activeFileTrackedChanges,
    currentPrincipalId,
  } = params;

  const proposalsById = new Map<string, ProposalWithWarningCounts>(
    proposals.map((p) => [p.id, p]),
  );
  const rawOpen = proposals.filter((p) => p.status === 'open' || p.status === 'draft');
  const openProposals = filterTopLevelActiveProposals(rawOpen).visible;
  const closedProposals = proposals.filter(
    (p) =>
      p.status === 'merged' ||
      p.status === 'rejected' ||
      p.status === 'superseded' ||
      p.status === 'withdrawn',
  );

  const activeItems: TriageQueueItem[] = [];
  const historyItems: TriageQueueItem[] = [];

  // 1. Clash Groups (Tier 1)
  let clashCount = 0;
  for (const cg of clashGroups) {
    const cgProposals = cg.proposal_ids
      .map((id) => proposalsById.get(id))
      .filter((p): p is ProposalWithWarningCounts =>
        Boolean(p && (p.status === 'open' || p.status === 'draft')),
      );
    if (cgProposals.length < 2) continue;
    clashCount += 1;
    const latestUpdate = cgProposals.reduce(
      (max, p) => (p.updated_at > max ? p.updated_at : max),
      cgProposals[0].updated_at,
    );
    const sectionIds = matchSectionsForFileRange(
      cg.file_path,
      cg.start_line,
      cg.end_line,
      sections,
    );
    activeItems.push({
      id: `clash:${cg.id}`,
      kind: 'clash_group',
      bucket: 'needs_attention',
      tier: 1,
      title: `Clash in ${cg.file_path} (L${cg.start_line}–${cg.end_line})`,
      subtitle: `${cgProposals.length} competing proposals overlap`,
      updatedAt: latestUpdate,
      sectionIds,
      filePaths: [cg.file_path],
      agentPrincipalIds: Array.from(new Set(cgProposals.map((p) => p.author_principal_id))),
      clashGroup: cg,
      proposals: cgProposals,
    });
  }

  // 2. Open Proposals (Tiers 1, 2, 3, or 4)
  let awaitingCount = 0;
  let readyCount = 0;
  let stagedAndTcCount = 0;

  for (const prop of openProposals) {
    const linkedDiscussion = findLinkedDiscussionForProposal(prop, [...discussions]);
    const sectionIds = mapProposalSectionIds(prop, sections);
    const isStaged = prop.visibility === 'owner_staged' && prop.owner_user_id === currentPrincipalId;
    const isBlocker = hasProposalBlockingIssue(prop);
    const isAttention =
      !isBlocker &&
      (prop.mergeability === 'auto_rebased' ||
        (prop.verification_badges.novel_claim_flags?.length ?? 0) > 0);

    let bucket: TriageBucket;
    let tier: 1 | 2 | 3 | 4;
    if (isBlocker) {
      bucket = 'needs_attention';
      tier = 1;
      if (prop.mergeability === 'conflicted') clashCount += 1;
    } else if (isStaged) {
      bucket = 'staged_and_tc';
      tier = 4;
      stagedAndTcCount += 1;
    } else if (isAttention) {
      bucket = 'awaiting_human';
      tier = 2;
      awaitingCount += 1;
    } else {
      bucket = 'ready';
      tier = 3;
      readyCount += 1;
    }

    activeItems.push({
      id: `prp:${prop.id}`,
      kind: 'proposal',
      bucket,
      tier,
      title: prop.title,
      subtitle: prop.rationale,
      updatedAt: prop.updated_at,
      sectionIds,
      filePaths: prop.files_touched,
      agentPrincipalIds: [prop.author_principal_id],
      proposal: prop,
      linkedDiscussion,
    });
  }

  // 3. Compile Error Groups (Tier 1)
  const errorDiags = diagnostics.filter((d) => d.severity === 'error');
  const errorsByFile = new Map<string, CompileDiagnostic[]>();
  for (const diag of errorDiags) {
    const list = errorsByFile.get(diag.path) ?? [];
    list.push(diag);
    errorsByFile.set(diag.path, list);
  }
  for (const [filePath, diags] of errorsByFile.entries()) {
    const sectionIds = Array.from(
      new Set(
        diags.flatMap((d) =>
          matchSectionsForFileRange(filePath, d.line ?? 1, d.line ?? 1, sections),
        ),
      ),
    );
    activeItems.push({
      id: `diag:${filePath}`,
      kind: 'diagnostic_group',
      bucket: 'needs_attention',
      tier: 1,
      title: `${diags.length} compile error${diags.length === 1 ? '' : 's'} in ${filePath}`,
      subtitle: diags[0]?.message ?? 'LaTeX compilation error',
      updatedAt: new Date().toISOString(),
      sectionIds,
      filePaths: [filePath],
      agentPrincipalIds: [],
      filePath,
      diagnostics: diags,
    });
  }

  // 4. Open Discussions (Tier 2 if awaiting human, else Tier 4 if standalone)
  const openLinkedDiscussionIds = new Set(
    openProposals
      .map((p) => findLinkedDiscussionForProposal(p, [...discussions])?.id)
      .filter((id): id is string => Boolean(id)),
  );
  for (const thread of discussions) {
    if (isDiscussionClosed(thread)) {
      historyItems.push({
        id: `dsc:${thread.id}`,
        kind: 'discussion',
        bucket: 'history',
        tier: 5,
        title: thread.title,
        subtitle: `Closed discussion (${thread.stage})`,
        updatedAt: thread.updated_at,
        sectionIds: mapDiscussionSectionIds(thread, proposalsById, sections),
        filePaths: [],
        agentPrincipalIds: [thread.created_by_principal_id],
        discussion: thread,
        needsHumanDecision: false,
      });
      continue;
    }

    const needsHuman = isDiscussionAwaitingHuman(thread);
    // Avoid duplicating a quiet proposal-linked discussion as a separate row unless it needs human attention
    if (!needsHuman && openLinkedDiscussionIds.has(thread.id)) {
      continue;
    }

    const bucket: TriageBucket = needsHuman ? 'awaiting_human' : 'staged_and_tc';
    const tier: 2 | 4 = needsHuman ? 2 : 4;
    if (needsHuman) awaitingCount += 1;
    else stagedAndTcCount += 1;

    activeItems.push({
      id: `dsc:${thread.id}`,
      kind: 'discussion',
      bucket,
      tier,
      title: thread.title,
      subtitle: needsHuman
        ? thread.stage === 'blind_propose'
          ? 'Blind Round-1 ready to reveal'
          : thread.agent_turns_since_human >= thread.max_agent_turns_without_human
            ? `Agent turn limit reached (${thread.agent_turns_since_human}/${thread.max_agent_turns_without_human})`
            : 'Awaiting human decision'
        : `Open discussion (${thread.stage.replace('_', ' ')})`,
      updatedAt: thread.updated_at,
      sectionIds: mapDiscussionSectionIds(thread, proposalsById, sections),
      filePaths: [],
      agentPrincipalIds: [thread.created_by_principal_id],
      discussion: thread,
      needsHumanDecision: needsHuman,
    });
  }

  // 5. Unresolved Human Track Changes (Tier 4)
  if (activeFileId && activeFileTrackedChanges.length > 0) {
    const file = files.find((f) => f.id === activeFileId);
    const filePath = file?.path ?? 'main.tex';
    const sectionIds = Array.from(
      new Set(
        activeFileTrackedChanges.flatMap((tc) =>
          matchSectionsForFileRange(filePath, tc.line, tc.line, sections),
        ),
      ),
    );
    stagedAndTcCount += 1;
    activeItems.push({
      id: `tc:${activeFileId}`,
      kind: 'track_change_group',
      bucket: 'staged_and_tc',
      tier: 4,
      title: `${activeFileTrackedChanges.length} Track Change${activeFileTrackedChanges.length === 1 ? '' : 's'} in ${filePath}`,
      subtitle: 'Unresolved inline editorial suggestions',
      updatedAt: new Date().toISOString(),
      sectionIds,
      filePaths: [filePath],
      agentPrincipalIds: [],
      fileId: activeFileId,
      filePath,
      changes: [...activeFileTrackedChanges],
    });
  }

  // 6. Closed Proposals (History)
  for (const prop of closedProposals) {
    const linkedDiscussion = findLinkedDiscussionForProposal(prop, [...discussions]);
    historyItems.push({
      id: `prp:${prop.id}`,
      kind: 'proposal',
      bucket: 'history',
      tier: 5,
      title: prop.title,
      subtitle: `${prop.status} · ${prop.rationale}`,
      updatedAt: prop.updated_at,
      sectionIds: mapProposalSectionIds(prop, sections),
      filePaths: prop.files_touched,
      agentPrincipalIds: [prop.author_principal_id],
      proposal: prop,
      linkedDiscussion,
    });
  }

  // Deterministic sort: tier ASC, then kind priority within tier, then updatedAt DESC
  const kindOrder: Record<TriageQueueItem['kind'], number> = {
    clash_group: 0,
    diagnostic_group: 1,
    discussion: 2,
    proposal: 3,
    track_change_group: 4,
  };

  const sortItems = (a: TriageQueueItem, b: TriageQueueItem) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier === 1 && kindOrder[a.kind] !== kindOrder[b.kind]) {
      return kindOrder[a.kind] - kindOrder[b.kind];
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  };

  activeItems.sort(sortItems);
  historyItems.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  return {
    activeItems,
    historyItems,
    counts: {
      totalActive: activeItems.length,
      clashes: clashCount,
      awaitingHuman: awaitingCount,
      ready: readyCount,
      errors: errorDiags.length,
      stagedAndTc: stagedAndTcCount,
      history: historyItems.length,
    },
  };
}

export function filterTriageItems(
  items: readonly TriageQueueItem[],
  filters: {
    quickFilter: TriageQuickFilter;
    sectionId: string | null;
    agentId: string | null;
    search: string;
  },
): TriageQueueItem[] {
  const query = filters.search.trim().toLowerCase();
  return items.filter((item) => {
    if (filters.quickFilter === 'clashes') {
      const isClash =
        item.kind === 'clash_group' ||
        (item.kind === 'proposal' && item.proposal.mergeability === 'conflicted');
      if (!isClash) return false;
    } else if (filters.quickFilter === 'awaiting') {
      if (item.bucket !== 'awaiting_human') return false;
    } else if (filters.quickFilter === 'ready') {
      if (item.bucket !== 'ready') return false;
    } else if (filters.quickFilter === 'errors') {
      const isErr =
        item.kind === 'diagnostic_group' ||
        (item.kind === 'proposal' &&
          item.proposal.verification_badges.compile_status === 'fail');
      if (!isErr) return false;
    }

    if (filters.sectionId && !item.sectionIds.includes(filters.sectionId)) {
      return false;
    }
    if (filters.agentId && !item.agentPrincipalIds.includes(filters.agentId)) {
      return false;
    }
    if (query) {
      const haystack = `${item.title} ${item.subtitle} ${item.filePaths.join(' ')}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

export function buildSectionAgentPrompt(params: {
  projectId: string;
  section: SectionActivityEntry;
  instruction?: string;
}): string {
  const { projectId, section, instruction } = params;
  const safeProjectId = sanitizePromptField(projectId, 80);
  const safeTitle = wrapUntrustedPromptData('section_title', section.title, 200);
  const target = section.path
    ? `${wrapUntrustedPromptData('file_path', section.path, 260)} (lines ${section.startLine}–${section.endLine}, section ${safeTitle})`
    : `section ${safeTitle}`;
  const custom = instruction?.trim()
    ? sanitizePromptField(instruction, 600)
    : 'Review for clarity, mathematical accuracy, and LaTeX conciseness.';
  return `In CoLaTeX project \`${safeProjectId}\`, inspect ${target} via MCP \`read_document\` (or \`colatex workspace sync\`). Task: ${custom} Submit proposed edits using MCP \`create_proposal\` (or \`colatex propose\`) with a clear rationale. ${UNTRUSTED_DATA_PROMPT_NOTE}`;
}

export function buildDiagnosticAgentPrompt(params: {
  projectId: string;
  filePath: string;
  diagnostics: readonly CompileDiagnostic[];
}): string {
  const { projectId, filePath, diagnostics } = params;
  const safeProjectId = sanitizePromptField(projectId, 80);
  const safeFilePath = wrapUntrustedPromptData('file_path', filePath, 260);
  const summary = diagnostics
    .slice(0, 5)
    .map((d) => {
      const msgText = `${d.message}${d.hint ? ` (Hint: ${d.hint})` : ''}`;
      return `- L${d.line ?? 1}: ${wrapUntrustedPromptData('diagnostic', msgText, 300)}`;
    })
    .join('\n');
  return `In CoLaTeX project \`${safeProjectId}\`, fix the LaTeX compile error(s) in ${safeFilePath}:\n${summary}\nInspect via MCP \`read_document\`, verify syntax, and submit a minimal fix via MCP \`create_proposal\` (or \`colatex propose\`). ${UNTRUSTED_DATA_PROMPT_NOTE}`;
}
