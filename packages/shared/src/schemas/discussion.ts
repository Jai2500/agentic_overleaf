import { z } from 'zod';
import {
  DEFAULT_MAX_AGENT_TURNS_WITHOUT_HUMAN,
  DEFAULT_MAX_TURNS_PER_AGENT_PER_ROUND,
} from '../constants.js';

export const DiscussionStageSchema = z.enum([
  'framing',
  'blind_propose',
  'critique',
  'synthesize',
  'awaiting_human',
  'closed',
  'open_qa',
]);
export type DiscussionStage = z.infer<typeof DiscussionStageSchema>;

export const DiscussionScopeTypeSchema = z.enum([
  'project',
  'file',
  'section',
  'proposal',
  'diagnostic',
]);
export type DiscussionScopeType = z.infer<typeof DiscussionScopeTypeSchema>;

export const DiscussionThreadStatusSchema = z.enum(['open', 'resolved', 'locked']);
export type DiscussionThreadStatus = z.infer<typeof DiscussionThreadStatusSchema>;

export const DiscussionMessageTypeSchema = z.enum([
  'proposal',
  'critique',
  'evidence',
  'question',
  'synthesis',
  'decision',
  'comment',
]);
export type DiscussionMessageType = z.infer<typeof DiscussionMessageTypeSchema>;

/** Discourse acts permitted for agents ('decision' is strictly human-only). */
export const AgentDiscussionMessageTypeSchema = z.enum([
  'proposal',
  'critique',
  'evidence',
  'question',
  'synthesis',
  'comment',
]);
export type AgentDiscussionMessageType = z.infer<typeof AgentDiscussionMessageTypeSchema>;

export const EndorsementKindSchema = z.enum(['agree', 'verified', 'needs_human_call']);
export type EndorsementKind = z.infer<typeof EndorsementKindSchema>;

export const EndorsementSchema = z.object({
  principal_id: z.string().min(1),
  kind: EndorsementKindSchema.default('agree'),
  created_at: z.string().datetime(),
});
export type Endorsement = z.infer<typeof EndorsementSchema>;

export const SynthesisOptionSchema = z.object({
  label: z.string().min(1).max(2000),
  summary: z.string().min(1).max(2000),
  linked_proposal_id: z.string().max(128).nullable().optional(),
});
export type SynthesisOption = z.infer<typeof SynthesisOptionSchema>;

export const SynthesisCardSchema = z.object({
  generated_at: z.string().datetime(),
  generated_by_principal_id: z.string().max(128).nullable().optional(),
  consensus: z.array(z.string().max(2000)).max(50).default([]),
  unresolved_tradeoffs: z.array(z.string().max(2000)).max(50).default([]),
  options: z.array(SynthesisOptionSchema).max(50).default([]),
  open_human_questions: z.array(z.string().max(2000)).max(50).default([]),
  linked_proposal_ids: z.array(z.string().max(128)).max(50).default([]),
});
export type SynthesisCard = z.infer<typeof SynthesisCardSchema>;

export const DiscussionMessageSchema = z.object({
  id: z.string().min(1),
  thread_id: z.string().min(1),
  in_reply_to_id: z.string().nullable().default(null),
  author_principal_id: z.string().min(1),
  message_type: DiscussionMessageTypeSchema.default('comment'),
  body_md: z.string().trim().min(1).max(64_000),
  blind_round_hidden: z.boolean().default(false),
  endorsements: z.array(EndorsementSchema).default([]),
  mentions: z.array(z.string().max(80)).max(50).default([]),
  referenced_hunk_ids: z.array(z.string().max(128)).max(100).default([]),
  created_at: z.string().datetime(),
});
export type DiscussionMessage = z.infer<typeof DiscussionMessageSchema>;

export const DiscussionThreadSchema = z.object({
  id: z.string().min(1),
  project_id: z.string().min(1),
  scope_type: DiscussionScopeTypeSchema.default('project'),
  scope_ref: z.string().max(500).nullable().default(null),
  title: z.string().min(1).max(200),
  topics: z.array(z.string().max(80)).max(50).default([]),
  status: DiscussionThreadStatusSchema.default('open'),
  stage: DiscussionStageSchema.default('open_qa'),
  blind_round_deadline: z.string().datetime().nullable().default(null),
  synthesis_card: SynthesisCardSchema.nullable().default(null),
  promoted_from_comment_thread_id: z.string().nullable().default(null),
  max_agent_turns_without_human: z
    .number()
    .int()
    .min(1)
    .default(DEFAULT_MAX_AGENT_TURNS_WITHOUT_HUMAN),
  max_turns_per_agent_per_round: z
    .number()
    .int()
    .min(1)
    .default(DEFAULT_MAX_TURNS_PER_AGENT_PER_ROUND),
  agent_turns_since_human: z.number().int().min(0).default(0),
  linked_proposal_ids: z.array(z.string().max(128)).max(200).default([]),
  created_by_principal_id: z.string().min(1),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  /** Per-caller unread @mention tracking fields (computed server-side per principal). */
  unread_mention_count: z.number().int().min(0).optional(),
  last_mentioned_at: z.string().datetime().nullable().optional(),
  last_read_at: z.string().datetime().nullable().optional(),
});
export type DiscussionThread = z.infer<typeof DiscussionThreadSchema>;

export const MarkDiscussionReadResponseSchema = z.object({
  thread_id: z.string().min(1),
  last_read_at: z.string().datetime(),
});
export type MarkDiscussionReadResponse = z.infer<typeof MarkDiscussionReadResponseSchema>;
