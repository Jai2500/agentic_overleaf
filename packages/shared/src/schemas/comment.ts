import { z } from 'zod';

export const TextQuoteSelectorSchema = z.object({
  exact: z.string(),
  prefix: z.string().default(''),
  suffix: z.string().default(''),
});
export type TextQuoteSelector = z.infer<typeof TextQuoteSelectorSchema>;

export const CommentStatusSchema = z.enum(['open', 'resolved', 'orphaned']);
export type CommentStatus = z.infer<typeof CommentStatusSchema>;

export const CommentCategorySchema = z.enum([
  'critique',
  'question',
  'suggestion',
  'citation',
  'latex_error',
  'comment',
]);
export type CommentCategory = z.infer<typeof CommentCategorySchema>;

export const AnchoredCommentSchema = z.object({
  id: z.string().min(1),
  thread_id: z.string().min(1),
  project_id: z.string().min(1),
  file_id: z.string().min(1),
  file_path: z.string().min(1).optional(),
  proposal_id: z.string().min(1).nullable().default(null),
  anchor_start_relpos: z.string(),
  anchor_end_relpos: z.string(),
  quote_selector: TextQuoteSelectorSchema,
  fallback_start_line: z.number().int().min(1).optional(),
  fallback_end_line: z.number().int().min(1).optional(),
  base_revision_id: z.string().min(1),
  author_principal_id: z.string().min(1),
  category: CommentCategorySchema.default('comment'),
  body_md: z.string().trim().min(1).max(4000),
  mentions: z.array(z.string()).default([]),
  status: CommentStatusSchema.default('open'),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type AnchoredComment = z.infer<typeof AnchoredCommentSchema>;

export const CommentThreadSchema = z.object({
  thread_id: z.string().min(1),
  project_id: z.string().min(1),
  file_id: z.string().min(1),
  file_path: z.string().min(1).optional(),
  proposal_id: z.string().min(1).nullable().default(null),
  anchor_start_relpos: z.string(),
  anchor_end_relpos: z.string(),
  quote_selector: TextQuoteSelectorSchema,
  fallback_start_line: z.number().int().min(1).optional(),
  fallback_end_line: z.number().int().min(1).optional(),
  status: CommentStatusSchema.default('open'),
  promoted_to_discussion_id: z.string().nullable().default(null),
  linked_proposal_id: z.string().nullable().default(null),
  comments: z.array(AnchoredCommentSchema),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type CommentThread = z.infer<typeof CommentThreadSchema>;
