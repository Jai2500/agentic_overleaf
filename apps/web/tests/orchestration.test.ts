import { describe, expect, it } from 'vitest';
import type {
  ClashGroup,
  CompileDiagnostic,
  DiscussionThread,
  DocumentFile,
  SoftLease,
} from '@colatex/shared';
import type { ProjectSectionSummary } from '../src/api/client';
import { getCalmnessCapabilities } from '../src/stores/calmness';
import { useWorkspaceStore } from '../src/stores/workspaceStore';
import {
  SYNTHETIC_OTHER_SECTION_ID,
  buildSectionActivityList,
  buildTriageQueue,
  filterTriageItems,
  getProposalReviewedFileKey,
  isShortcutTargetEditable,
  requiresAcceptConfirmation,
  resolveSmartCompanionTab,
  type ProposalWithWarningCounts,
} from '../src/features/orchestration/triageQueue';

function makeProposal(
  overrides: Partial<ProposalWithWarningCounts> = {},
): ProposalWithWarningCounts {
  const now = '2026-05-01T10:00:00.000Z';
  return {
    id: 'prp_1',
    project_id: 'prj_1',
    revision_number: 1,
    title: 'Clean proposal',
    rationale: 'Improves phrasing',
    description_md: '',
    author_principal_id: 'agt_1',
    owner_user_id: 'usr_1',
    visibility: 'team_visible',
    status: 'open',
    mergeability: 'clean',
    base_revision_id: 'rev_1',
    base_commit_oid: 'abcdef1',
    head_commit_oid: '1234567',
    git_ref: 'refs/proposals/prp_1',
    evaluated_against_head_oid: 'abcdef1',
    superseded_by_proposal_id: null,
    merged_revision_id: null,
    merged_by_principal_id: null,
    files_touched: ['main.tex'],
    hunks: [
      {
        id: 'hnk_1',
        proposal_id: 'prp_1',
        file_id: 'fil_main',
        file_path: 'main.tex',
        section_path: null,
        unit_kind: 'paragraph',
        base_start_relpos: null,
        base_end_relpos: null,
        start_line: 15,
        end_line: 18,
        base_text: 'Old text',
        proposed_text: 'New text',
        canonical_text_at_eval: null,
        status: 'clean',
        syntax_risk: 'none',
      },
    ],
    verification_badges: {
      compile_status: 'pass',
      ref_integrity: 'ok',
      novel_claim_flags: [],
      page_delta: 0,
    },
    linked_discussion_id: null,
    supersedes_proposal_ids: [],
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function makeDiscussion(overrides: Partial<DiscussionThread> = {}): DiscussionThread {
  const now = '2026-05-01T10:00:00.000Z';
  return {
    id: 'dsc_1',
    project_id: 'prj_1',
    title: 'Structure discussion',
    scope_type: 'project',
    scope_ref: null,
    topics: [],
    stage: 'open_qa',
    status: 'open',
    blind_round_deadline: null,
    max_agent_turns_without_human: 6,
    max_turns_per_agent_per_round: 2,
    agent_turns_since_human: 1,
    synthesis_card: null,
    linked_proposal_ids: [],
    promoted_from_comment_thread_id: null,
    created_by_principal_id: 'usr_1',
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

const sampleSections: ProjectSectionSummary[] = [
  {
    section_id: 'sec_intro',
    command: 'section',
    level: 2,
    starred: false,
    title: 'Introduction',
    path: 'main.tex',
    start_line: 10,
    end_line: 30,
    word_count: 420,
    open_proposals: 1,
    open_comments: 0,
  },
  {
    section_id: 'sec_method',
    command: 'section',
    level: 2,
    starred: false,
    title: 'Method',
    path: 'main.tex',
    start_line: 31,
    end_line: 80,
    word_count: 980,
    open_proposals: 2,
    open_comments: 1,
  },
];

const sampleFiles: DocumentFile[] = [
  {
    id: 'fil_main',
    project_id: 'prj_1',
    path: 'main.tex',
    kind: 'text',
    mime_type: 'text/x-tex',
    size_bytes: 2048,
    blob_sha256: null,
    yjs_doc_key: null,
    updated_at: '2026-05-01T00:00:00.000Z',
    deleted_at: null,
  },
];

describe('Orchestration Mode Workbench Core Logic', () => {
  it('configures review_orchestration capabilities as a dedicated workbench hiding ActivityRail', () => {
    const orch = getCalmnessCapabilities('review_orchestration');
    expect(orch.workspaceLayout).toBe('workbench');
    expect(orch.showActivityRail).toBe(false);
    expect(orch.liveStreamBehavior).toBe('update_queue_badge');

    const cowriting = getCalmnessCapabilities('co_writing');
    expect(cowriting.workspaceLayout).toBe('manuscript');
    expect(cowriting.showActivityRail).toBe(true);
    expect(cowriting.liveStreamBehavior).toBe('defer_to_digest');
  });

  it('orders triage queue deterministically across Tier 1..4 and History', () => {
    const clashA = makeProposal({
      id: 'prp_clash_a',
      title: 'Tighten Theorem 2',
      mergeability: 'conflicted',
      updated_at: '2026-05-01T11:00:00.000Z',
      hunks: [
        {
          ...makeProposal().hunks![0],
          proposal_id: 'prp_clash_a',
          start_line: 40,
          end_line: 55,
        },
      ],
    });
    const clashB = makeProposal({
      id: 'prp_clash_b',
      title: 'Generalize Theorem 2',
      mergeability: 'clean',
      blocking_warning_count: 1,
      updated_at: '2026-05-01T10:30:00.000Z',
      hunks: [
        {
          ...makeProposal().hunks![0],
          proposal_id: 'prp_clash_b',
          start_line: 42,
          end_line: 58,
        },
      ],
    });
    const novelProp = makeProposal({
      id: 'prp_novel',
      title: 'Add speedup claim',
      verification_badges: {
        compile_status: 'pass',
        ref_integrity: 'ok',
        novel_claim_flags: ['14.2% faster'],
      },
      updated_at: '2026-05-01T10:20:00.000Z',
    });
    const readyProp = makeProposal({
      id: 'prp_ready',
      title: 'Fix intro typos',
      updated_at: '2026-05-01T10:15:00.000Z',
    });
    const stagedProp = makeProposal({
      id: 'prp_staged',
      title: 'Private rewrite',
      visibility: 'owner_staged',
      owner_user_id: 'usr_1',
      updated_at: '2026-05-01T10:10:00.000Z',
    });
    const mergedProp = makeProposal({
      id: 'prp_merged',
      title: 'Merged earlier',
      status: 'merged',
      updated_at: '2026-05-01T09:00:00.000Z',
    });

    const clashGroups: ClashGroup[] = [
      {
        id: 'cg_1',
        file_id: 'fil_main',
        file_path: 'main.tex',
        start_line: 40,
        end_line: 58,
        proposal_ids: ['prp_clash_a', 'prp_clash_b'],
        clash_type: 'overlapping',
      },
    ];

    const awaitingDisc = makeDiscussion({
      id: 'dsc_wait',
      title: 'Move ablation to appendix?',
      stage: 'awaiting_human',
      updated_at: '2026-05-01T10:50:00.000Z',
    });

    const errorDiag: CompileDiagnostic = {
      id: 'diag_1',
      severity: 'error',
      source: 'tex',
      file_id: 'fil_main',
      path: 'main.tex',
      line: 50,
      column: 1,
      anchor_relpos: null,
      raw_excerpt: '\\foo',
      message: 'Undefined control sequence \\foo',
    };

    const queue = buildTriageQueue({
      proposals: [clashA, clashB, novelProp, readyProp, stagedProp, mergedProp],
      clashGroups,
      discussions: [awaitingDisc],
      diagnostics: [errorDiag],
      sections: sampleSections,
      files: sampleFiles,
      activeFileId: 'fil_main',
      activeFileTrackedChanges: [],
      currentPrincipalId: 'usr_1',
    });

    // Tier 1 first (clash group, compile error, conflicted/blocking proposals), then Tier 2, Tier 3, Tier 4
    expect(queue.activeItems[0].id).toBe('clash:cg_1');
    expect(queue.activeItems[1].id).toBe('diag:main.tex');
    expect(queue.activeItems.filter((i) => i.tier === 1).map((i) => i.id)).toEqual([
      'clash:cg_1',
      'diag:main.tex',
      'prp:prp_clash_a',
      'prp:prp_clash_b',
    ]);
    expect(queue.activeItems.filter((i) => i.tier === 2).map((i) => i.id)).toEqual([
      'dsc:dsc_wait',
      'prp:prp_novel',
    ]);
    expect(queue.activeItems.filter((i) => i.tier === 3).map((i) => i.id)).toEqual([
      'prp:prp_ready',
    ]);
    expect(queue.activeItems.filter((i) => i.tier === 4).map((i) => i.id)).toEqual([
      'prp:prp_staged',
    ]);
    expect(queue.historyItems.map((i) => i.id)).toEqual(['prp:prp_merged']);
    expect(queue.counts.ready).toBe(1);
    expect(queue.counts.errors).toBe(1);
    expect(queue.counts.awaitingHuman).toBe(2);
  });

  it('maps multi-file sections, synthetic Preamble/Refs bucket, leases, and cross-filters queue', () => {
    const bibProp = makeProposal({
      id: 'prp_bib',
      title: 'Add citation',
      files_touched: ['refs.bib'],
      hunks: [
        {
          ...makeProposal().hunks![0],
          proposal_id: 'prp_bib',
          file_path: 'refs.bib',
          start_line: 1,
          end_line: 6,
        },
      ],
    });
    const methodProp = makeProposal({
      id: 'prp_method',
      title: 'Refine bound',
      author_principal_id: 'agt_math',
      hunks: [
        {
          ...makeProposal().hunks![0],
          proposal_id: 'prp_method',
          file_path: 'main.tex',
          start_line: 45,
          end_line: 50,
        },
      ],
    });
    const lease: SoftLease = {
      lease_id: 'lse_1',
      project_id: 'prj_1',
      principal_id: 'agt_math',
      path: 'main.tex',
      section_id: 'sec_method',
      intent: 'Drafting Lemma 3 proof',
      advisory_only: true,
      acquired_at: '2026-05-01T10:00:00.000Z',
      expires_at: '2026-05-01T10:30:00.000Z',
    };

    const entries = buildSectionActivityList({
      sections: sampleSections,
      proposals: [bibProp, methodProp],
      clashGroups: [],
      discussions: [],
      diagnostics: [],
      presenceUsers: [],
      leases: [lease],
    });

    const methodEntry = entries.find((e) => e.sectionId === 'sec_method');
    const otherEntry = entries.find((e) => e.sectionId === SYNTHETIC_OTHER_SECTION_ID);
    expect(methodEntry?.openProposals).toBe(1);
    expect(methodEntry?.activeLeases).toHaveLength(1);
    expect(methodEntry?.heat).toBe('active');
    expect(otherEntry?.title).toBe('Preamble, Refs & Assets');
    expect(otherEntry?.openProposals).toBe(1);

    const queue = buildTriageQueue({
      proposals: [bibProp, methodProp],
      clashGroups: [],
      discussions: [],
      diagnostics: [],
      sections: sampleSections,
      files: sampleFiles,
      activeFileId: null,
      activeFileTrackedChanges: [],
      currentPrincipalId: 'usr_1',
    });

    const methodOnly = filterTriageItems(queue.activeItems, {
      quickFilter: 'all',
      sectionId: 'sec_method',
      agentId: null,
      search: '',
    });
    expect(methodOnly.map((i) => i.id)).toEqual(['prp:prp_method']);

    const agentOnly = filterTriageItems(queue.activeItems, {
      quickFilter: 'all',
      sectionId: null,
      agentId: 'agt_math',
      search: '',
    });
    expect(agentOnly.map((i) => i.id)).toEqual(['prp:prp_method']);
  });

  it('selects smart companion tab per user-approved defaults and respects explicit user pin', () => {
    const linkedDisc = makeDiscussion({ id: 'dsc_linked' });
    const propWithDisc = buildTriageQueue({
      proposals: [makeProposal({ id: 'prp_a', linked_discussion_id: 'dsc_linked' })],
      clashGroups: [],
      discussions: [linkedDisc],
      diagnostics: [],
      sections: sampleSections,
      files: sampleFiles,
      activeFileId: null,
      activeFileTrackedChanges: [],
      currentPrincipalId: 'usr_1',
    }).activeItems[0];

    const propWithoutDisc = buildTriageQueue({
      proposals: [makeProposal({ id: 'prp_b', linked_discussion_id: null })],
      clashGroups: [],
      discussions: [],
      diagnostics: [],
      sections: sampleSections,
      files: sampleFiles,
      activeFileId: null,
      activeFileTrackedChanges: [],
      currentPrincipalId: 'usr_1',
    }).activeItems[0];

    // Linked discussion -> defaults to 'discussion'
    expect(
      resolveSmartCompanionTab({
        pinned: false,
        currentTab: 'pdf',
        selectedItem: propWithDisc,
        daemonStatus: 'connected',
      }),
    ).toBe('discussion');

    // Unlinked proposal + compiler connected -> defaults to 'pdf'
    expect(
      resolveSmartCompanionTab({
        pinned: false,
        currentTab: 'discussion',
        selectedItem: propWithoutDisc,
        daemonStatus: 'connected',
      }),
    ).toBe('pdf');

    // Unlinked proposal + compiler offline -> falls back to 'discussion'
    expect(
      resolveSmartCompanionTab({
        pinned: false,
        currentTab: 'pdf',
        selectedItem: propWithoutDisc,
        daemonStatus: 'disconnected',
      }),
    ).toBe('discussion');

    // Explicit user pin is always respected
    expect(
      resolveSmartCompanionTab({
        pinned: true,
        currentTab: 'editor',
        selectedItem: propWithDisc,
        daemonStatus: 'connected',
      }),
    ).toBe('editor');
  });

  it('enforces cognitive-forcing accept confirmation and suppresses shortcuts inside inputs/CM6', () => {
    expect(requiresAcceptConfirmation(makeProposal({ mergeability: 'clean' }))).toBe(false);
    expect(requiresAcceptConfirmation(makeProposal({ mergeability: 'auto_rebased' }))).toBe(true);
    expect(
      requiresAcceptConfirmation(
        makeProposal({
          verification_badges: {
            compile_status: 'pass',
            ref_integrity: 'ok',
            novel_claim_flags: ['New SOTA result'],
          },
        }),
      ),
    ).toBe(true);

    expect(getProposalReviewedFileKey('prp_9', 2, 'sections/method.tex')).toBe(
      'prp_9:2:sections/method.tex',
    );

    expect(isShortcutTargetEditable({ tagName: 'INPUT' } as unknown as EventTarget)).toBe(true);
    expect(isShortcutTargetEditable({ tagName: 'TEXTAREA' } as unknown as EventTarget)).toBe(true);
    expect(
      isShortcutTargetEditable({
        tagName: 'DIV',
        isContentEditable: true,
      } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isShortcutTargetEditable({
        tagName: 'DIV',
        closest: (sel: string) => (sel === '.cm-editor' ? {} : null),
      } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isShortcutTargetEditable({
        tagName: 'DIV',
        closest: () => null,
      } as unknown as EventTarget),
    ).toBe(false);
  });

  it('keeps drawerOpen false and clears inspectedProposalId across co_writing -> review_orchestration -> co_writing', () => {
    useWorkspaceStore.setState({
      calmnessMode: 'co_writing',
      drawerOpen: false,
      inspectedProposalId: null,
    });

    // Entering Orchestration Mode must NOT open the ActivityRail drawer
    useWorkspaceStore.getState().setCalmnessMode('review_orchestration');
    expect(useWorkspaceStore.getState().calmnessMode).toBe('review_orchestration');
    expect(useWorkspaceStore.getState().drawerOpen).toBe(false);

    // Simulating inspecting a proposal while in Orchestration Mode
    useWorkspaceStore.getState().setInspectedProposalId('prp_orchestration_active');
    expect(useWorkspaceStore.getState().inspectedProposalId).toBe('prp_orchestration_active');

    // Leaving Orchestration Mode back to Co-Writing must close drawer and clear proposal preview
    useWorkspaceStore.getState().setCalmnessMode('co_writing');
    expect(useWorkspaceStore.getState().calmnessMode).toBe('co_writing');
    expect(useWorkspaceStore.getState().drawerOpen).toBe(false);
    expect(useWorkspaceStore.getState().inspectedProposalId).toBeNull();

    // Even if drawer was open before entering Orchestration, returning to Co-Writing keeps it closed
    useWorkspaceStore.setState({
      calmnessMode: 'co_writing',
      drawerOpen: true,
      inspectedProposalId: 'prp_prev',
    });
    useWorkspaceStore.getState().setCalmnessMode('review_orchestration');
    expect(useWorkspaceStore.getState().drawerOpen).toBe(false);
    useWorkspaceStore.getState().setCalmnessMode('co_writing');
    expect(useWorkspaceStore.getState().drawerOpen).toBe(false);
    expect(useWorkspaceStore.getState().inspectedProposalId).toBeNull();

    // Entering Focus Mode also closes drawer and clears inspectedProposalId
    useWorkspaceStore.setState({
      calmnessMode: 'co_writing',
      drawerOpen: true,
      inspectedProposalId: 'prp_focus_clear',
    });
    useWorkspaceStore.getState().setCalmnessMode('focus');
    expect(useWorkspaceStore.getState().drawerOpen).toBe(false);
    expect(useWorkspaceStore.getState().inspectedProposalId).toBeNull();
  });
});
