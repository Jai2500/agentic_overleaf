import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const CHECKED_TOOLS = [
  'latexmk',
  'pdflatex',
  'xelatex',
  'lualatex',
  'biber',
  'bibtex',
  'tectonic',
  'git',
] as const;

export type CheckedToolName = (typeof CHECKED_TOOLS)[number];

export interface ToolCheckResult {
  name: CheckedToolName;
  available: boolean;
  version: string | null;
  error?: string;
}

export type RecommendedLocalEngine = 'latexmk' | 'pdflatex' | 'tectonic' | 'none';

export interface EnvironmentStatus {
  checkedAt: string;
  platform: NodeJS.Platform;
  tools: Record<CheckedToolName, ToolCheckResult>;
  availableEngines: Array<'latexmk' | 'pdflatex' | 'xelatex' | 'lualatex' | 'tectonic'>;
  recommendedEngine: RecommendedLocalEngine;
  canCompile: boolean;
  hasGit: boolean;
  summary: string;
}

export type ToolProbeRunner = (
  command: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

const defaultProbeRunner: ToolProbeRunner = async (command, args, timeoutMs) => {
  const { stdout, stderr } = await execFileAsync(command, args, {
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
};

function extractFirstVersionLine(stdout: string, stderr: string): string | null {
  const combined = `${stdout}\n${stderr}`;
  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // Skip blank banner headers when possible, otherwise return first non-empty line
    return line.length > 160 ? `${line.slice(0, 157)}...` : line;
  }
  return null;
}

export async function probeTool(
  name: CheckedToolName,
  runner: ToolProbeRunner = defaultProbeRunner,
  timeoutMs = 3000,
): Promise<ToolCheckResult> {
  const args = name === 'latexmk' ? ['-v'] : ['--version'];
  try {
    const { stdout, stderr } = await runner(name, args, timeoutMs);
    const version = extractFirstVersionLine(stdout, stderr) ?? 'available';
    return { name, available: true, version };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    const message = err instanceof Error ? err.message : String(err);
    return {
      name,
      available: false,
      version: null,
      error: code === 'ENOENT' ? 'not found in PATH' : message,
    };
  }
}

/**
 * Probe local TeX / bibliography / git binaries and produce a structured readiness report.
 */
export async function checkEnvironment(
  runner: ToolProbeRunner = defaultProbeRunner,
): Promise<EnvironmentStatus> {
  const results = await Promise.all(CHECKED_TOOLS.map((tool) => probeTool(tool, runner)));
  const tools = {} as Record<CheckedToolName, ToolCheckResult>;
  for (const res of results) {
    tools[res.name] = res;
  }

  const engineCandidates = ['latexmk', 'pdflatex', 'xelatex', 'lualatex', 'tectonic'] as const;
  const availableEngines = engineCandidates.filter((e) => tools[e].available);

  let recommendedEngine: RecommendedLocalEngine = 'none';
  if (tools.latexmk.available && (tools.pdflatex.available || tools.xelatex.available || tools.lualatex.available)) {
    recommendedEngine = 'latexmk';
  } else if (tools.tectonic.available) {
    recommendedEngine = 'tectonic';
  } else if (tools.pdflatex.available) {
    recommendedEngine = 'pdflatex';
  } else if (tools.latexmk.available) {
    recommendedEngine = 'latexmk';
  }

  const canCompile = availableEngines.length > 0;
  const hasGit = tools.git.available;

  const summary = canCompile
    ? `Ready to compile locally using ${recommendedEngine} (available: ${availableEngines.join(', ')}).`
    : 'No local TeX engine found (latexmk, pdflatex, xelatex, lualatex, or tectonic). Install TeX Live, MiKTeX, or Tectonic to compile locally.';

  return {
    checkedAt: new Date().toISOString(),
    platform: process.platform,
    tools,
    availableEngines,
    recommendedEngine,
    canCompile,
    hasGit,
    summary,
  };
}

export function formatEnvironmentReport(env: EnvironmentStatus): string {
  const lines: string[] = [
    'CoLaTeX Local Environment Check',
    '-------------------------------',
  ];
  for (const name of CHECKED_TOOLS) {
    const t = env.tools[name];
    const badge = t.available ? '[OK]     ' : '[MISSING]';
    const detail = t.available ? (t.version ?? 'available') : (t.error ?? 'not found');
    lines.push(`${badge} ${name.padEnd(10)} ${detail}`);
  }
  lines.push('-------------------------------');
  lines.push(`Recommended engine: ${env.recommendedEngine}`);
  lines.push(`Compile ready:      ${env.canCompile ? 'yes' : 'no'}`);
  lines.push(`Git available:      ${env.hasGit ? 'yes' : 'no'}`);
  lines.push(env.summary);
  return lines.join('\n');
}
