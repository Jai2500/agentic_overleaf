import { describe, expect, it } from 'vitest';
import {
  INVITE_ROLE_ORDER,
  PROJECT_ROLE_META,
  buildRoleInviteUrl,
  getRoleCapabilities,
} from '../src/stores/permissions';

describe('Role-Based Sharing & Human Permission Flags', () => {
  it('computes exact capability flags for owner, editor, commenter (Reviewer), and viewer', () => {
    expect(getRoleCapabilities('owner')).toEqual({
      role: 'owner',
      isOwner: true,
      canEdit: true,
      canComment: true,
      canManageMembers: true,
      canManageInvites: true,
      canManagePolicy: true,
      canManageAgents: true,
      canPauseAgents: true,
      roleLabel: 'Owner',
    });

    expect(getRoleCapabilities('editor')).toEqual({
      role: 'editor',
      isOwner: false,
      canEdit: true,
      canComment: true,
      canManageMembers: false,
      canManageInvites: false,
      canManagePolicy: false,
      canManageAgents: true,
      canPauseAgents: false,
      roleLabel: 'Editor',
    });

    expect(getRoleCapabilities('commenter')).toEqual({
      role: 'commenter',
      isOwner: false,
      canEdit: false,
      canComment: true,
      canManageMembers: false,
      canManageInvites: false,
      canManagePolicy: false,
      canManageAgents: false,
      canPauseAgents: false,
      roleLabel: 'Reviewer',
    });

    expect(getRoleCapabilities('viewer')).toEqual({
      role: 'viewer',
      isOwner: false,
      canEdit: false,
      canComment: false,
      canManageMembers: false,
      canManageInvites: false,
      canManagePolicy: false,
      canManageAgents: false,
      canPauseAgents: false,
      roleLabel: 'Viewer',
    });

    // Fail-closed default when role is omitted
    expect(getRoleCapabilities(undefined).role).toBe('viewer');
    expect(getRoleCapabilities(undefined).canEdit).toBe(false);
    expect(getRoleCapabilities(null).isOwner).toBe(false);
    expect(getRoleCapabilities(null).canComment).toBe(false);
  });

  it('generates clean role-scoped 1-click invite URLs per invite role', () => {
    const roleInvites = {
      editor: 'inv_editor_111',
      commenter: 'inv_review_222',
      viewer: 'inv_view_333',
    };

    expect(INVITE_ROLE_ORDER).toEqual(['editor', 'commenter', 'viewer']);
    expect(PROJECT_ROLE_META.commenter.label).toBe('Reviewer');

    expect(
      buildRoleInviteUrl('https://paper.trycloudflare.com/', 'prj_abc', roleInvites.editor),
    ).toBe('https://paper.trycloudflare.com/?project=prj_abc&invite=inv_editor_111');

    expect(
      buildRoleInviteUrl('https://paper.trycloudflare.com', 'prj_abc', roleInvites.commenter),
    ).toBe('https://paper.trycloudflare.com/?project=prj_abc&invite=inv_review_222');

    expect(
      buildRoleInviteUrl('https://paper.trycloudflare.com', 'prj_abc', roleInvites.viewer),
    ).toBe('https://paper.trycloudflare.com/?project=prj_abc&invite=inv_view_333');

    // Redacted/empty code falls back to bare project link without dangling invite param
    expect(buildRoleInviteUrl('https://paper.trycloudflare.com', 'prj_abc', '')).toBe(
      'https://paper.trycloudflare.com/?project=prj_abc',
    );
  });
});
