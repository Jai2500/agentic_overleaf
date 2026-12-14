import { z } from 'zod';
import { CompileEngineSchema } from './project.js';

export const CompileDiagnosticSeveritySchema = z.enum(['error', 'warning', 'info']);
export type CompileDiagnosticSeverity = z.infer<typeof CompileDiagnosticSeveritySchema>;

export const CompileDiagnosticSourceSchema = z.enum(['tex', 'bibtex', 'biber', 'latexmk']);
export type CompileDiagnosticSource = z.infer<typeof CompileDiagnosticSourceSchema>;

export const CompileDiagnosticSchema = z.object({
  id: z.string().min(1),
  severity: CompileDiagnosticSeveritySchema,
  source: CompileDiagnosticSourceSchema,
  file_id: z.string().nullable().default(null),
  path: z.string(),
  line: z.number().int().min(1).nullable().default(null),
  column: z.number().int().min(1).nullable().default(null),
  code: z.string().optional(),
  anchor_relpos: z.string().nullable().default(null),
  message: z.string().min(1),
  raw_excerpt: z.string().default(''),
  hint: z.string().optional(),
});
export type CompileDiagnostic = z.infer<typeof CompileDiagnosticSchema>;

export const CompileTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('canonical'),
    revision_oid: z.string().optional(),
  }),
  z.object({
    kind: z.literal('proposal'),
    proposal_id: z.string().min(1),
  }),
]);
export type CompileTarget = z.infer<typeof CompileTargetSchema>;

export const CompileStatusSchema = z.enum(['success', 'warnings', 'failed']);
export type CompileStatus = z.infer<typeof CompileStatusSchema>;

export const CompileReportSchema = z.object({
  build_id: z.string().min(1),
  project_id: z.string().min(1),
  target: CompileTargetSchema,
  engine: CompileEngineSchema,
  status: CompileStatusSchema,
  duration_ms: z.number().int().min(0),
  page_count: z.number().int().min(0).nullable().default(null),
  base_build_id: z.string().nullable().optional(),
  page_count_delta: z.number().nullable().optional(),
  pdf_url: z.string().optional(),
  diagnostics: z.array(CompileDiagnosticSchema).default([]),
  compiled_by_principal_id: z.string().min(1),
  created_at: z.string().datetime(),
});
export type CompileReport = z.infer<typeof CompileReportSchema>;

export const SyncTeXRectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type SyncTeXRect = z.infer<typeof SyncTeXRectSchema>;

export const SyncTeXForwardResultSchema = z.object({
  page: z.number().int().min(1),
  rects: z.array(SyncTeXRectSchema),
});
export type SyncTeXForwardResult = z.infer<typeof SyncTeXForwardResultSchema>;

export const SyncTeXInverseResultSchema = z.object({
  file_id: z.string().nullable().default(null),
  path: z.string().min(1),
  line: z.number().int().min(1),
  column: z.number().int().min(0).default(1),
});
export type SyncTeXInverseResult = z.infer<typeof SyncTeXInverseResultSchema>;
