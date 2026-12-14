import { z } from 'zod';
import { AdapterKindSchema } from './principal.js';

export const CalmnessModeSchema = z.enum(['focus', 'co_writing', 'review_orchestration']);
export type CalmnessMode = z.infer<typeof CalmnessModeSchema>;

export const SoftLeaseSchema = z.object({
  lease_id: z.string().min(1),
  project_id: z.string().min(1),
  principal_id: z.string().min(1),
  path: z.string().min(1),
  section_id: z.string().nullable().default(null),
  intent: z.string().min(1).max(300),
  advisory_only: z.literal(true).default(true),
  acquired_at: z.string().datetime(),
  expires_at: z.string().datetime(),
});
export type SoftLease = z.infer<typeof SoftLeaseSchema>;

export const AuditEventSchema = z.object({
  id: z.string().min(1),
  project_id: z.string().min(1),
  actor_principal_id: z.string().min(1),
  owner_user_id: z.string().nullable().default(null),
  adapter: AdapterKindSchema,
  token_id: z.string().nullable().default(null),
  action: z.string().min(1),
  target_type: z.string().min(1),
  target_id: z.string().nullable().default(null),
  metadata: z.record(z.string(), z.unknown()).default({}),
  created_at: z.string().datetime(),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const ProjectEventTypeSchema = z.enum([
  'proposal.created',
  'proposal.updated',
  'proposal.visibility_changed',
  'proposal.merged',
  'proposal.rejected',
  'proposal.withdrawn',
  'proposal.conflicts_updated',
  'comment.created',
  'comment.resolved',
  'comment.promoted',
  'discussion.created',
  'discussion.message_posted',
  'discussion.stage_changed',
  'discussion.impasse_detected',
  'discussion.synthesis_pinned',
  'discussion.endorsed',
  'compile.report_published',
  'compile.diagnostics_actionable',
  'file.created',
  'file.renamed',
  'file.deleted',
  'revision.created',
  'agent.registered',
  'agent.status_changed',
  'synthesis.requested',
  'lease.acquired',
  'lease.released',
]);
export type ProjectEventType = z.infer<typeof ProjectEventTypeSchema>;

export const ProjectEventSchema = z.object({
  id: z.string().min(1),
  seq: z.number().int().min(1),
  project_id: z.string().min(1),
  type: ProjectEventTypeSchema,
  actor_principal_id: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  mentions: z.array(z.string()).default([]),
  created_at: z.string().datetime(),
});
export type ProjectEvent = z.infer<typeof ProjectEventSchema>;
