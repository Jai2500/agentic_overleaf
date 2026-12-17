import { z } from 'zod';
import { CompileEngineSchema } from './project.js';

export const CompileDiagnosticSeveritySchema = z.enum(['error', 'warning', 'info']);
export type CompileDiagnosticSeverity = z.infer<typeof CompileDiagnosticSeveritySchema>;

export const CompileDiagnosticSourceSchema = z.enum(['tex', 'bibtex', 'biber', 'latexmk']);
export type CompileDiagnosticSource = z.infer<typeof CompileDiagnosticSourceSchema>;

export const COMPILE_BUILD_ID_REGEX = /^[a-zA-Z0-9_-]{3,80}$/;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ENCODED_TRAVERSAL_RE = /%(?:2e|5c)/i;

export const SAFE_CLIENT_PDF_URL_REGEX =
  /^\/api\/v1\/projects\/[a-zA-Z0-9_-]{1,80}\/compile\/builds\/[a-zA-Z0-9_-]{3,80}\/output\.pdf$/;

export const CompileBuildIdSchema = z
  .string()
  .min(3)
  .max(80)
  .regex(COMPILE_BUILD_ID_REGEX, 'build_id must match ^[a-zA-Z0-9_-]{3,80}$');

export const SafeClientPdfUrlSchema = z
  .string()
  .max(2048)
  .refine(
    (v) =>
      !CONTROL_CHAR_RE.test(v) &&
      !ENCODED_TRAVERSAL_RE.test(v) &&
      SAFE_CLIENT_PDF_URL_REGEX.test(v),
    {
      message:
        'pdf_url must match /api/v1/projects/<projectId>/compile/builds/<buildId>/output.pdf',
    },
  );

export const SafeReportPdfUrlSchema = z
  .string()
  .max(2048)
  .refine(
    (v) => {
      if (CONTROL_CHAR_RE.test(v) || ENCODED_TRAVERSAL_RE.test(v) || v.includes('..')) {
        return false;
      }
      if (SAFE_CLIENT_PDF_URL_REGEX.test(v)) {
        return true;
      }
      if (!/^https:\/\//i.test(v) || /[\s\\]/.test(v)) {
        return false;
      }
      try {
        const parsed = new URL(v);
        return (
          parsed.protocol === 'https:' &&
          Boolean(parsed.hostname) &&
          !parsed.username &&
          !parsed.password
        );
      } catch {
        return false;
      }
    },
    {
      message: 'pdf_url must be a safe /api/v1/ build PDF path or credential-free https:// URL',
    },
  );

export const CompileDiagnosticSchema = z.object({
  id: z.string().min(1).max(128),
  severity: CompileDiagnosticSeveritySchema,
  source: CompileDiagnosticSourceSchema,
  file_id: z.string().max(128).nullable().default(null),
  path: z.string().max(1024),
  line: z.number().int().min(1).nullable().default(null),
  column: z.number().int().min(1).nullable().default(null),
  code: z.string().max(128).optional(),
  anchor_relpos: z.string().max(4096).nullable().default(null),
  message: z.string().min(1).max(4000),
  raw_excerpt: z.string().max(8000).default(''),
  hint: z.string().max(2000).optional(),
});
export type CompileDiagnostic = z.infer<typeof CompileDiagnosticSchema>;

export const CompileTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('canonical'),
    revision_oid: z.string().max(128).optional(),
  }),
  z.object({
    kind: z.literal('proposal'),
    proposal_id: z.string().min(1).max(128),
  }),
]);
export type CompileTarget = z.infer<typeof CompileTargetSchema>;

export const CompileStatusSchema = z.enum(['success', 'warnings', 'failed']);
export type CompileStatus = z.infer<typeof CompileStatusSchema>;

export const CompileReportSchema = z.object({
  build_id: CompileBuildIdSchema,
  project_id: z.string().min(1).max(128),
  target: CompileTargetSchema,
  engine: CompileEngineSchema,
  status: CompileStatusSchema,
  duration_ms: z.number().int().min(0).max(3_600_000),
  page_count: z.number().int().min(0).max(50_000).nullable().default(null),
  base_build_id: CompileBuildIdSchema.nullable().optional(),
  page_count_delta: z.number().min(-50_000).max(50_000).nullable().optional(),
  pdf_url: SafeReportPdfUrlSchema.optional(),
  diagnostics: z.array(CompileDiagnosticSchema).max(500).default([]),
  compiled_by_principal_id: z.string().min(1).max(128),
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
