import type { ProjectInviteRole, ProjectMemberRole } from '@colatex/shared';

export interface RoleCapabilities {
  role: ProjectMemberRole;
  isOwner: boolean;
  canEdit: boolean;
  canComment: boolean;
  canManageMembers: boolean;
  canManageInvites: boolean;
  canManagePolicy: boolean;
  canManageAgents: boolean;
  canPauseAgents: boolean;
  roleLabel: string;
}

export const PROJECT_ROLE_META: Record<
  ProjectMemberRole,
  { label: string; shortDesc: string }
> = {
  owner: {
    label: 'Owner',
    shortDesc: 'Full access including invite links, member permissions, and project settings',
  },
  editor: {
    label: 'Editor',
    shortDesc: 'Can edit LaTeX live, manage files, accept/reject proposals, and connect agents',
  },
  commenter: {
    label: 'Reviewer',
    shortDesc: 'Can view manuscript, add inline comments, and participate in discussions',
  },
  viewer: {
    label: 'Viewer',
    shortDesc: 'Read-only access to the manuscript, PDF, diffs, and discussions',
  },
};

export const INVITE_ROLE_ORDER: readonly ProjectInviteRole[] = [
  'editor',
  'commenter',
  'viewer',
];

export const MEMBER_ROLE_ORDER: readonly ProjectMemberRole[] = [
  'owner',
  'editor',
  'commenter',
  'viewer',
];

/**
 * Computes frontend capability flags for a human project member role.
 * Fails closed to `'viewer'` when absent so missing role metadata never exposes write/owner UI.
 */
export function getRoleCapabilities(role?: ProjectMemberRole | null): RoleCapabilities {
  const resolved: ProjectMemberRole = role ?? 'viewer';
  const isOwner = resolved === 'owner';
  const canEdit = resolved === 'owner' || resolved === 'editor';
  const canComment = resolved === 'owner' || resolved === 'editor' || resolved === 'commenter';

  return {
    role: resolved,
    isOwner,
    canEdit,
    canComment,
    canManageMembers: isOwner,
    canManageInvites: isOwner,
    canManagePolicy: isOwner,
    canManageAgents: canEdit,
    canPauseAgents: isOwner,
    roleLabel: PROJECT_ROLE_META[resolved].label,
  };
}

/**
 * Builds a role-scoped 1-click invite URL (`/?project=...&invite=...`).
 */
export function buildRoleInviteUrl(
  origin: string,
  projectId: string,
  inviteCode?: string | null,
): string {
  const base = origin.replace(/\/+$/, '');
  const trimmedCode = inviteCode?.trim();
  if (trimmedCode) {
    return `${base}/?project=${encodeURIComponent(projectId)}&invite=${encodeURIComponent(trimmedCode)}`;
  }
  return `${base}/?project=${encodeURIComponent(projectId)}`;
}
