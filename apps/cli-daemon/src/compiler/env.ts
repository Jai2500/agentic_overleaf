import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
  path?: string | null;
  error?: string;
}

export type ToolStatus = ToolCheckResult;

export type RecommendedLocalEngine = 'latexmk' | 'pdflatex' | 'tectonic' | 'none';

export interface EnvironmentStatus {
  checkedAt: string;
  platform: NodeJS.Platform;
  tools: Record<CheckedToolName, ToolCheckResult>;
  availableEngines: Array<'latexmk' | 'pdflatex' | 'xelatex' | 'lualatex' | 'tectonic'>;
  recommendedEngine: RecommendedLocalEngine;
  canCompile: boolean;
  hasGit: boolean;
  discoveredBinDirs: string[];
  summary: string;
}

export type ToolProbeRunner = (
  command: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

export interface CheckEnvironmentOptions {
  runner?: ToolProbeRunner;
  extraBinDirs?: string[];
  envVars?: NodeJS.ProcessEnv;
  homeDir?: string;
  includeDefaultPaths?: boolean;
}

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
    return line.length > 160 ? `${line.slice(0, 157)}...` : line;
  }
  return null;
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(dirPath);
    return st.isDirectory();
  } catch {
    return false;
  }
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      await fs.access(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

async function listSubdirBins(envsDir: string): Promise<string[]> {
  const out: string[] = [];
  try {
    const entries = await fs.readdir(envsDir, { withFileTypes: true });
    // Sort so TeX-oriented env names (`texenv`, `latex`, `tectonic`) are probed first
    const names = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => {
        const aTex = /tex|latex|tectonic/i.test(a) ? 0 : 1;
        const bTex = /tex|latex|tectonic/i.test(b) ? 0 : 1;
        return aTex - bTex || a.localeCompare(b);
      });
    for (const name of names) {
      const binDir = path.join(envsDir, name, 'bin');
      if (await isDirectory(binDir)) {
        out.push(binDir);
      }
    }
  } catch {
    // directory absent or unreadable
  }
  return out;
}

async function listTexLiveBinDirs(baseDir: string): Promise<string[]> {
  const out: string[] = [];
  try {
    const years = (await fs.readdir(baseDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a)); // newest TeX Live year first
    for (const yr of years) {
      const binRoot = path.join(baseDir, yr, 'bin');
      try {
        const arches = await fs.readdir(binRoot, { withFileTypes: true });
        for (const arch of arches) {
          if (arch.isDirectory()) {
            out.push(path.join(binRoot, arch.name));
          }
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return out;
}

async function listTinyTexBinDirs(binRoot: string): Promise<string[]> {
  const out: string[] = [];
  try {
    const entries = await fs.readdir(binRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        out.push(path.join(binRoot, entry.name));
      }
    }
  } catch {
    // ignore
  }
  return out;
}

/**
 * Discover candidate extra TeX binary directories:
 * 1. Explicit `extraBinDirs` (`--tex-bin`) & `COLATEX_TEX_BIN` env var
 * 2. Standard TeX Live / TinyTeX / MiKTeX paths
 * 3. Micromamba / Conda env `bin/` directories (including `<root>/envs/<env>/bin` derived from `.../condabin` on PATH)
 */
export async function discoverExtraTexBinDirs(opts: {
  extraBinDirs?: string[];
  envVars?: NodeJS.ProcessEnv;
  homeDir?: string;
  includeDefaultPaths?: boolean;
}): Promise<{ explicitDirs: string[]; autoDirs: string[] }> {
  const envVars = opts.envVars ?? process.env;
  const home = opts.homeDir ?? os.homedir();
  const explicitRaw: string[] = [];

  if (opts.extraBinDirs) {
    for (const d of opts.extraBinDirs) {
      if (d && d.trim()) explicitRaw.push(path.resolve(d.trim()));
    }
  }
  const envTexBin = envVars.COLATEX_TEX_BIN;
  if (envTexBin) {
    for (const entry of envTexBin.split(path.delimiter)) {
      const trimmed = entry.trim();
      if (trimmed) explicitRaw.push(path.resolve(trimmed));
    }
  }

  const seen = new Set<string>();
  const explicitDirs: string[] = [];
  for (const dir of explicitRaw) {
    if (!seen.has(dir) && (await isDirectory(dir))) {
      seen.add(dir);
      explicitDirs.push(dir);
    }
  }

  const autoDirs: string[] = [];
  if (opts.includeDefaultPaths === false) {
    return { explicitDirs, autoDirs };
  }

  const addIfDir = async (dir: string) => {
    const resolved = path.resolve(dir);
    if (!seen.has(resolved) && (await isDirectory(resolved))) {
      seen.add(resolved);
      autoDirs.push(resolved);
    }
  };

  // Standard TeX Live / TinyTeX / macOS TeX paths
  for (const d of await listTexLiveBinDirs('/usr/local/texlive')) {
    await addIfDir(d);
  }
  await addIfDir('/Library/TeX/texbin');
  for (const d of await listTinyTexBinDirs(path.join(home, '.TinyTeX', 'bin'))) {
    await addIfDir(d);
  }
  for (const d of await listTinyTexBinDirs(path.join(home, 'Library', 'TinyTeX', 'bin'))) {
    await addIfDir(d);
  }

  // Micromamba / Conda active prefix & standard roots
  if (envVars.CONDA_PREFIX) {
    await addIfDir(path.join(envVars.CONDA_PREFIX, 'bin'));
  }

  const condaRoots = new Set<string>();
  if (envVars.MAMBA_ROOT_PREFIX) {
    condaRoots.add(path.resolve(envVars.MAMBA_ROOT_PREFIX));
  }
  condaRoots.add(path.join(home, 'micromamba'));
  condaRoots.add(path.join(home, 'miniconda3'));
  condaRoots.add(path.join(home, 'mambaforge'));
  condaRoots.add(path.join(home, 'miniforge3'));
  condaRoots.add(path.join(home, 'anaconda3'));

  // Derive `<root>` from any `.../condabin` entry already present on PATH
  const pathEntries = (envVars.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    const normalized = entry.replace(/[\\/]+$/, '');
    if (path.basename(normalized) === 'condabin') {
      const parent = path.dirname(normalized);
      if (parent && parent !== normalized) {
        condaRoots.add(path.resolve(parent));
      }
    }
  }

  for (const root of condaRoots) {
    for (const envBin of await listSubdirBins(path.join(root, 'envs'))) {
      await addIfDir(envBin);
    }
    await addIfDir(path.join(root, 'bin'));
  }

  return { explicitDirs, autoDirs };
}

async function resolveBinaryInDirs(name: string, dirs: string[]): Promise<string | null> {
  const candidates =
    process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name] : [name];
  for (const dir of dirs) {
    for (const file of candidates) {
      const full = path.join(dir, file);
      if (await isExecutableFile(full)) {
        return full;
      }
    }
  }
  return null;
}

export async function probeTool(
  name: CheckedToolName,
  runner: ToolProbeRunner = defaultProbeRunner,
  timeoutMs = 3000,
  extraOpts?: {
    explicitDirs?: string[];
    autoDirs?: string[];
    pathDirs?: string[];
    allowAutoDiscovery?: boolean;
  },
): Promise<ToolCheckResult> {
  const args = name === 'latexmk' ? ['-v'] : ['--version'];
  const explicitDirs = extraOpts?.explicitDirs ?? [];
  const autoDirs = extraOpts?.autoDirs ?? [];
  const pathDirs = extraOpts?.pathDirs ?? [];

  const tryExec = async (cmd: string, resolvedPath: string | null): Promise<ToolCheckResult | null> => {
    try {
      const { stdout, stderr } = await runner(cmd, args, timeoutMs);
      const version = extractFirstVersionLine(stdout, stderr) ?? 'available';
      return { name, available: true, version, path: resolvedPath };
    } catch {
      return null;
    }
  };

  // 1. Explicit `--tex-bin` / `COLATEX_TEX_BIN` takes highest priority for TeX/bib tools
  if (name !== 'git' && explicitDirs.length > 0) {
    const foundExplicit = await resolveBinaryInDirs(name, explicitDirs);
    if (foundExplicit) {
      const res = await tryExec(foundExplicit, foundExplicit);
      if (res) return res;
    }
  }

  // 2. Standard PATH lookup (and bare command probe for mock runners)
  const foundOnPath = pathDirs.length > 0 ? await resolveBinaryInDirs(name, pathDirs) : null;
  try {
    const { stdout, stderr } = await runner(foundOnPath ?? name, args, timeoutMs);
    const version = extractFirstVersionLine(stdout, stderr) ?? 'available';
    return { name, available: true, version, path: foundOnPath };
  } catch (err) {
    // 3. Auto-discovered TeX Live / TinyTeX / Micromamba / Conda dirs (for TeX/bib tools)
    if (name !== 'git' && extraOpts?.allowAutoDiscovery && autoDirs.length > 0) {
      const foundAuto = await resolveBinaryInDirs(name, autoDirs);
      if (foundAuto) {
        const res = await tryExec(foundAuto, foundAuto);
        if (res) return res;
      }
    }

    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    const message = err instanceof Error ? err.message : String(err);
    return {
      name,
      available: false,
      version: null,
      path: null,
      error: code === 'ENOENT' ? 'not found in PATH' : message,
    };
  }
}

/**
 * Probe local TeX / bibliography / git binaries (including `--tex-bin` and auto-discovered
 * TeX Live / TinyTeX / Micromamba / Conda directories) and produce a structured readiness report.
 */
export async function checkEnvironment(
  runnerOrOptions?: ToolProbeRunner | CheckEnvironmentOptions,
): Promise<EnvironmentStatus> {
  const isCustomRunnerOnly = typeof runnerOrOptions === 'function';
  const opts: CheckEnvironmentOptions = isCustomRunnerOnly
    ? { runner: runnerOrOptions, includeDefaultPaths: false }
    : (runnerOrOptions ?? {});

  const runner = opts.runner ?? defaultProbeRunner;
  const envVars = opts.envVars ?? process.env;
  const pathDirs = isCustomRunnerOnly
    ? []
    : (envVars.PATH ?? '').split(path.delimiter).filter(Boolean);

  const { explicitDirs, autoDirs } = isCustomRunnerOnly
    ? { explicitDirs: [], autoDirs: [] }
    : await discoverExtraTexBinDirs({
        extraBinDirs: opts.extraBinDirs,
        envVars,
        homeDir: opts.homeDir,
        includeDefaultPaths: opts.includeDefaultPaths,
      });

  const results = await Promise.all(
    CHECKED_TOOLS.map((tool) =>
      probeTool(tool, runner, 3000, {
        explicitDirs,
        autoDirs,
        pathDirs,
        allowAutoDiscovery: !isCustomRunnerOnly,
      }),
    ),
  );

  const tools = {} as Record<CheckedToolName, ToolCheckResult>;
  for (const res of results) {
    tools[res.name] = res;
  }

  const engineCandidates = ['latexmk', 'pdflatex', 'xelatex', 'lualatex', 'tectonic'] as const;
  const availableEngines = engineCandidates.filter((e) => tools[e].available);

  let recommendedEngine: RecommendedLocalEngine = 'none';
  if (
    tools.latexmk.available &&
    (tools.pdflatex.available || tools.xelatex.available || tools.lualatex.available)
  ) {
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
  const discoveredBinDirs = [...explicitDirs, ...autoDirs];

  const summary = canCompile
    ? `Ready to compile locally using ${recommendedEngine} (available: ${availableEngines.join(', ')}).`
    : 'No local TeX engine found (latexmk, pdflatex, xelatex, lualatex, or tectonic). Install TeX Live, MiKTeX, or Tectonic (or pass --tex-bin <dir>) to compile locally.';

  return {
    checkedAt: new Date().toISOString(),
    platform: process.platform,
    tools,
    availableEngines,
    recommendedEngine,
    canCompile,
    hasGit,
    discoveredBinDirs,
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
    const pathSuffix = t.available && t.path ? ` [${t.path}]` : '';
    const detail = t.available ? `${t.version ?? 'available'}${pathSuffix}` : (t.error ?? 'not found');
    lines.push(`${badge} ${name.padEnd(10)} ${detail}`);
  }
  lines.push('-------------------------------');
  lines.push(`Recommended engine: ${env.recommendedEngine}`);
  lines.push(`Compile ready:      ${env.canCompile ? 'yes' : 'no'}`);
  lines.push(`Git available:      ${env.hasGit ? 'yes' : 'no'}`);
  lines.push(env.summary);
  return lines.join('\n');
}
