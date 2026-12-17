import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createCliProgram } from '../src/cli.js';
import type { EnvironmentStatus } from '../src/compiler/env.js';
import {
  buildBwrapTectonicArgs,
  buildTexCommand,
  BWRAP_TECTONIC_CACHE_DIR,
  BWRAP_XDG_CACHE_HOME,
  CompilerRunner,
  FAST_DRAFT_ENTRY_FILE,
  NativeTexDriver,
  validateRootTexPath,
} from '../src/compiler/runner.js';
import {
  MAX_SYNCTEX_DECOMPRESSED_BYTES,
  parseSyncTeXBuffer,
} from '../src/compiler/synctex.js';
import {
  isLikelyColatexCmdline,
  readDaemonPidFile,
  removeDaemonPidFile,
  resolveDaemonPidFilePath,
  stopDaemonByPort,
  writeDaemonPidFile,
} from '../src/daemon/pid.js';
import {
  DaemonServer,
  isAllowedOrigin,
  isLoopbackHostHeader,
  resolveConfinedTerminalCwd,
} from '../src/daemon/server.js';
import {
  assertSafeEntityId,
  assertValidSha256,
  atomicWriteFile,
  HubClient,
  isForbiddenProjectFilePath,
  ProjectMirror,
  resolveSafeProjectPath,
} from '../src/daemon/sync.js';

function rawHttpRequest(opts: {
  port: number;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path ?? '/health',
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe('CLI & Companion Daemon Security Hardening (#306)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('refuses --enable-terminal without pairingToken in both DaemonServer and CLI', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-sec-term-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const compiler = new CompilerRunner({
      projectId: 'prj_sec',
      workDir: tmp,
      canonicalOutDir: path.join(tmp, 'out'),
    });

    expect(
      () =>
        new DaemonServer({
          host: '127.0.0.1',
          port: 0,
          projectId: 'prj_sec',
          compiler,
          terminalEnabled: true,
        }),
    ).toThrow(/pairing token/i);

    expect(
      () =>
        new DaemonServer({
          host: '127.0.0.1',
          port: 0,
          projectId: 'prj_sec',
          compiler,
          terminalEnabled: true,
          pairingToken: '   ',
        }),
    ).toThrow(/pairing token/i);

    const out = new PassThrough();
    const err = new PassThrough();
    const program = createCliProgram({ stdout: out, stderr: err });
    await expect(
      program.parseAsync([
        'node',
        'colatex',
        'daemon',
        '--hub',
        'https://hub.example.org',
        '--project',
        'prj_sec',
        '--enable-terminal',
        '--no-pairing',
      ]),
    ).rejects.toThrow(/--enable-terminal.*--no-pairing/i);
  });

  it('rejects arbitrary https:// Origins and DNS-rebound Host headers on HTTP and WebSocket upgrades', async () => {
    // 1. Pure Origin & Host header policy unit checks
    expect(isAllowedOrigin('https://evil.com')).toBe(false);
    expect(isAllowedOrigin('https://attacker.trycloudflare.com')).toBe(false);
    expect(isAllowedOrigin('http://192.168.1.50:8443')).toBe(false);
    expect(isAllowedOrigin('http://localhost:8443')).toBe(true);
    expect(isAllowedOrigin('https://127.0.0.1:8443')).toBe(true);
    expect(
      isAllowedOrigin('https://my-hub.trycloudflare.com', {
        allowedOrigins: ['https://my-hub.trycloudflare.com'],
      }),
    ).toBe(true);
    expect(
      isAllowedOrigin('https://evil.trycloudflare.com', {
        allowedOrigins: ['https://my-hub.trycloudflare.com'],
      }),
    ).toBe(false);

    expect(isLoopbackHostHeader('127.0.0.1:47821')).toBe(true);
    expect(isLoopbackHostHeader('localhost:47821')).toBe(true);
    expect(isLoopbackHostHeader('[::1]:47821')).toBe(true);
    expect(isLoopbackHostHeader('evil.com:47821')).toBe(false);
    expect(isLoopbackHostHeader('127.0.0.1.evil.com:47821')).toBe(false);
    expect(isLoopbackHostHeader(undefined)).toBe(false);

    // 2. Live server checks
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-sec-origin-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const compiler = new CompilerRunner({
      projectId: 'prj_sec_origin',
      workDir: tmp,
      canonicalOutDir: path.join(tmp, 'out'),
    });
    const pairingToken = 'clp_origin_test_token';
    const daemon = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId: 'prj_sec_origin',
      compiler,
      pairingToken,
      allowedOrigins: ['https://trusted-hub.example.org'],
      terminalEnabled: true,
      terminalCwd: tmp,
    });
    const started = await daemon.start();
    cleanups.push(async () => {
      compiler.dispose();
      await daemon.stop();
    });

    // Unpaired /health hides terminal_cwd
    const unpairedHealth = (await (await fetch(`${started.url}/health`)).json()) as {
      terminal_cwd: string | null;
      paired: boolean;
    };
    expect(unpairedHealth.paired).toBe(false);
    expect(unpairedHealth.terminal_cwd).toBeNull();

    // Untrusted https://evil.com gets 403 origin_not_allowed and NO Access-Control-Allow-Origin reflection
    const evilHealth = await fetch(`${started.url}/health`, {
      headers: { Origin: 'https://evil.com' },
    });
    expect(evilHealth.status).toBe(403);
    expect(evilHealth.headers.get('access-control-allow-origin')).toBeNull();
    expect(((await evilHealth.json()) as { error: { code: string } }).error.code).toBe(
      'origin_not_allowed',
    );

    // Wildcard '*' in allowedOrigins is disallowed
    expect(isAllowedOrigin('https://evil.com', { allowedOrigins: ['*'] })).toBe(false);
    expect(isAllowedOrigin('https://evil.com', ['*'])).toBe(false);

    // Configured Hub origin IS reflected
    const trustedHealth = await fetch(`${started.url}/health`, {
      headers: { Origin: 'https://trusted-hub.example.org' },
    });
    expect(trustedHealth.headers.get('access-control-allow-origin')).toBe(
      'https://trusted-hub.example.org',
    );

    // DNS-rebound Host header rejected with 403
    const rebindRes = await rawHttpRequest({
      port: started.port,
      path: '/health',
      headers: { Host: `evil.com:${started.port}` },
    });
    expect(rebindRes.statusCode).toBe(403);
    expect(JSON.parse(rebindRes.body).error.code).toBe('invalid_host');

    // WebSocket upgrade from https://evil.com rejected with 403
    const evilWsStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${started.port}/ws/events?pairing=${pairingToken}`, {
        headers: { Origin: 'https://evil.com' },
      });
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected 403 for untrusted https://evil.com WS Origin'));
      });
      ws.once('error', () => {});
    });
    expect(evilWsStatus).toBe(403);

    // WebSocket upgrade with DNS-rebound Host rejected with 403
    const rebindWsStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${started.port}/ws/events?pairing=${pairingToken}`, {
        headers: { Host: `evil.com:${started.port}` },
      });
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected 403 for DNS-rebound Host header on WS'));
      });
      ws.once('error', () => {});
    });
    expect(rebindWsStatus).toBe(403);
  });

  it('confines /ws/terminal ?cwd= strictly inside terminalCwd (rejects /etc and symlink escapes)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-sec-cwd-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));
    const allowedSubdir = path.join(tmp, 'sub');
    await fs.mkdir(allowedSubdir, { recursive: true });
    const escapeSymlink = path.join(tmp, 'escape-link');
    await fs.symlink('/etc', escapeSymlink);

    expect(resolveConfinedTerminalCwd(tmp, '/etc')).toBeNull();
    expect(resolveConfinedTerminalCwd(tmp, '..')).toBeNull();
    expect(resolveConfinedTerminalCwd(tmp, escapeSymlink)).toBeNull();
    expect(resolveConfinedTerminalCwd(tmp, 'sub')).toBe(await fs.realpath(allowedSubdir));

    const compiler = new CompilerRunner({
      projectId: 'prj_sec_cwd',
      workDir: tmp,
      canonicalOutDir: path.join(tmp, 'out'),
    });
    const pairingToken = 'clp_cwd_secret';
    const daemon = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId: 'prj_sec_cwd',
      compiler,
      pairingToken,
      terminalEnabled: true,
      terminalCwd: tmp,
    });
    const started = await daemon.start();
    cleanups.push(async () => {
      compiler.dispose();
      await daemon.stop();
    });

    const rejectEtcStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${started.port}/ws/terminal?pairing=${pairingToken}&cwd=${encodeURIComponent('/etc')}`,
      );
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected 403 rejection for ?cwd=/etc'));
      });
      ws.once('error', () => {});
    });
    expect(rejectEtcStatus).toBe(403);
  });

  it('enforces -norc on latexmk, blocks .latexmkrc/texmf.cnf, validates rootTex, and enforces TeX sandbox env + timeout', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-sec-tex-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    // 1. FAST_DRAFT_ENTRY_FILE is not a dotfile (compatible with openin_any=p)
    expect(FAST_DRAFT_ENTRY_FILE).toBe('_colatex_draft_entry.tex');
    expect(FAST_DRAFT_ENTRY_FILE.startsWith('.')).toBe(false);

    // 2. latexmk always passes -norc and ./ prefix
    const cmd = buildTexCommand({
      selectedBinary: 'latexmk',
      texFlavor: 'pdflatex',
      outDir: path.join(tmp, 'out'),
      rootTex: 'main.tex',
      shellEscape: false,
    });
    expect(cmd.args).toContain('-norc');
    expect(cmd.args).toContain('-no-shell-escape');
    expect(cmd.args).toContain('./main.tex');

    // 3. Invalid rootTex rejected (flag injection, traversal, TeX control chars)
    expect(() => validateRootTexPath(tmp, '-shell-escape.tex')).toThrow();
    expect(() => validateRootTexPath(tmp, '../outside.tex')).toThrow();
    expect(() => validateRootTexPath(tmp, '/etc/passwd.tex')).toThrow();
    expect(() => validateRootTexPath(tmp, 'main.tex}\\write18{id}')).toThrow();
    expect(() => validateRootTexPath(tmp, '.latexmkrc')).toThrow();
    expect(() =>
      buildTexCommand({
        selectedBinary: 'latexmk',
        outDir: path.join(tmp, 'out'),
        rootTex: '-shell-escape.tex',
        shellEscape: false,
      }),
    ).toThrow();

    // 4. Forbidden project files (.latexmkrc, latexmkrc, texmf.cnf, _colatex_draft_entry.tex, .git) blocked
    expect(isForbiddenProjectFilePath('.latexmkrc')).toBe(true);
    expect(isForbiddenProjectFilePath('sub/latexmkrc')).toBe(true);
    expect(isForbiddenProjectFilePath('texmf.cnf')).toBe(true);
    expect(isForbiddenProjectFilePath('_colatex_draft_entry.tex')).toBe(true);
    expect(isForbiddenProjectFilePath('.git/config')).toBe(true);
    expect(() => resolveSafeProjectPath(tmp, '.latexmkrc')).toThrow(/Forbidden/i);
    expect(() => resolveSafeProjectPath(tmp, 'texmf.cnf')).toThrow(/Forbidden/i);
    expect(() => resolveSafeProjectPath(tmp, '_colatex_draft_entry.tex')).toThrow(/Forbidden/i);
    expect(() => resolveSafeProjectPath(tmp, '.git/HEAD')).toThrow(/Forbidden/i);

    // 5. NativeTexDriver passes openin_any=p, openout_any=p, shell_escape=f, TECTONIC_UNTRUSTED_MODE=1,
    //    scrubs COLATEX_* secrets from process.env, refuses auto lualatex, and enforces timeout
    const tectonicSafeCmd = buildTexCommand({
      selectedBinary: 'tectonic',
      outDir: path.join(tmp, 'out'),
      rootTex: 'main.tex',
      shellEscape: false,
    });
    expect(tectonicSafeCmd.args).toContain('--untrusted');

    const fakeBinDir = path.join(tmp, 'fakebin');
    await fs.mkdir(fakeBinDir, { recursive: true });
    const envDumpFile = path.join(tmp, 'env-dump.txt');
    const fakePdflatex = path.join(fakeBinDir, 'pdflatex');
    await fs.writeFile(
      fakePdflatex,
      [
        '#!/bin/sh',
        `echo "openin_any=$openin_any" > "${envDumpFile}"`,
        `echo "openout_any=$openout_any" >> "${envDumpFile}"`,
        `echo "shell_escape=$shell_escape" >> "${envDumpFile}"`,
        `echo "TECTONIC_UNTRUSTED_MODE=$TECTONIC_UNTRUSTED_MODE" >> "${envDumpFile}"`,
        `echo "XDG_CACHE_HOME=$XDG_CACHE_HOME" >> "${envDumpFile}"`,
        `echo "COLATEX_TOKEN=$COLATEX_TOKEN" >> "${envDumpFile}"`,
        `echo "COLATEX_AGENT_TOKEN=$COLATEX_AGENT_TOKEN" >> "${envDumpFile}"`,
        `echo "COLATEX_DAEMON_PAIRING=$COLATEX_DAEMON_PAIRING" >> "${envDumpFile}"`,
        'exit 0',
      ].join('\n') + '\n',
      'utf8',
    );
    await fs.chmod(fakePdflatex, 0o755);

    const makeMockEnv = (
      pdflatexPath: string | null,
      lualatexPath: string | null = null,
    ): EnvironmentStatus => ({
      checkedAt: new Date().toISOString(),
      platform: process.platform,
      tools: {
        latexmk: { name: 'latexmk', available: false, version: null, path: null },
        pdflatex: {
          name: 'pdflatex',
          available: Boolean(pdflatexPath),
          version: pdflatexPath ? 'fake' : null,
          path: pdflatexPath,
        },
        xelatex: { name: 'xelatex', available: false, version: null, path: null },
        lualatex: {
          name: 'lualatex',
          available: Boolean(lualatexPath),
          version: lualatexPath ? 'fake-lua' : null,
          path: lualatexPath,
        },
        biber: { name: 'biber', available: false, version: null, path: null },
        bibtex: { name: 'bibtex', available: false, version: null, path: null },
        tectonic: { name: 'tectonic', available: false, version: null, path: null },
        git: { name: 'git', available: false, version: null, path: null },
      },
      availableEngines: pdflatexPath ? ['pdflatex'] : lualatexPath ? ['lualatex'] : [],
      recommendedEngine: pdflatexPath ? 'pdflatex' : 'none',
      canCompile: Boolean(pdflatexPath),
      hasGit: false,
      discoveredBinDirs: [fakeBinDir],
      summary: 'fake',
    });

    const workDir = path.join(tmp, 'work');
    const outDir = path.join(tmp, 'out');
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, 'main.tex'), '\\documentclass{article}\\begin{document}Hi\\end{document}\n');

    const prevToken = process.env.COLATEX_TOKEN;
    const prevAgentToken = process.env.COLATEX_AGENT_TOKEN;
    const prevPairing = process.env.COLATEX_DAEMON_PAIRING;
    process.env.COLATEX_TOKEN = 'secret_hub_token_do_not_leak';
    process.env.COLATEX_AGENT_TOKEN = 'secret_agent_token_do_not_leak';
    process.env.COLATEX_DAEMON_PAIRING = 'secret_pairing_do_not_leak';
    try {
      const driver = new NativeTexDriver(async () => makeMockEnv(fakePdflatex));
      const runRes = await driver.run({
        workDir,
        outDir,
        rootTex: 'main.tex',
        engine: 'pdflatex',
        shellEscape: false,
        signal: new AbortController().signal,
      });
      expect(runRes.exitCode).toBe(0);
    } finally {
      if (prevToken === undefined) delete process.env.COLATEX_TOKEN;
      else process.env.COLATEX_TOKEN = prevToken;
      if (prevAgentToken === undefined) delete process.env.COLATEX_AGENT_TOKEN;
      else process.env.COLATEX_AGENT_TOKEN = prevAgentToken;
      if (prevPairing === undefined) delete process.env.COLATEX_DAEMON_PAIRING;
      else process.env.COLATEX_DAEMON_PAIRING = prevPairing;
    }

    const dumped = await fs.readFile(envDumpFile, 'utf8');
    expect(dumped).toContain('openin_any=p');
    expect(dumped).toContain('openout_any=p');
    expect(dumped).toContain('shell_escape=f');
    expect(dumped).toContain('TECTONIC_UNTRUSTED_MODE=1');
    expect(dumped).toMatch(/XDG_CACHE_HOME=.+/);
    expect(dumped).not.toContain('secret_hub_token_do_not_leak');
    expect(dumped).not.toContain('secret_agent_token_do_not_leak');
    expect(dumped).not.toContain('secret_pairing_do_not_leak');

    // Auto mode must NOT auto-select lualatex
    const luaOnlyDriver = new NativeTexDriver(async () => makeMockEnv(null, fakePdflatex));
    const luaAutoRes = await luaOnlyDriver.run({
      workDir,
      outDir,
      rootTex: 'main.tex',
      engine: 'auto',
      shellEscape: false,
      signal: new AbortController().signal,
    });
    expect(luaAutoRes.engineMissing).toBe(true);

    // Timeout enforcement kills runaway TeX process cleanly
    const hangPdflatex = path.join(fakeBinDir, 'pdflatex-hang');
    await fs.writeFile(hangPdflatex, '#!/bin/sh\nsleep 10\n', 'utf8');
    await fs.chmod(hangPdflatex, 0o755);

    const shortTimeoutDriver = new NativeTexDriver(
      async () => makeMockEnv(hangPdflatex),
      { timeoutMs: 120 },
    );
    const timeoutRes = await shortTimeoutDriver.run({
      workDir,
      outDir,
      rootTex: 'main.tex',
      engine: 'pdflatex',
      shellEscape: false,
      signal: new AbortController().signal,
    });
    expect(timeoutRes.exitCode).toBe(124);
    expect(timeoutRes.stderr).toMatch(/timed out/i);
  });

  it('rejects proposalId="..", invalid blob SHA-256, symlink escapes, and .latexmkrc on HTTP & ProjectMirror', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-sec-paths-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    // 1. Entity ID & SHA-256 validators
    expect(() => assertSafeEntityId('..', 'proposalId')).toThrow();
    expect(() => assertSafeEntityId('.', 'projectId')).toThrow();
    expect(() => assertSafeEntityId('../evil', 'proposalId')).toThrow();
    expect(() => assertValidSha256('../../.bashrc')).toThrow();
    expect(assertSafeEntityId('prp_01abc-9', 'proposalId')).toBe('prp_01abc-9');

    // 2. Absolute paths & symlink escape inside workDir rejected
    const workDir = path.join(tmp, 'work');
    const outsideDir = path.join(tmp, 'outside');
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    expect(() => resolveSafeProjectPath(workDir, '/etc/passwd')).toThrow(/Invalid project file path/i);
    await fs.symlink(outsideDir, path.join(workDir, 'sections'));
    expect(() => resolveSafeProjectPath(workDir, 'sections/pwned.tex')).toThrow(/Symlink escape/i);

    // 3. ProjectMirror skips .latexmkrc from Hub manifest & refuses proposalId=".." without wiping cache
    const hubClient = new HubClient({
      hubUrl: 'http://127.0.0.1:1',
      projectId: 'prj_mirror_sec',
      fetchImpl: (async (input: string | URL | Request) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (u.endsWith('/manifest')) {
          return new Response(
            JSON.stringify({
              project: {
                id: 'prj_mirror_sec',
                name: 'Sec Paper',
                root_tex_file_id: 'fil_main',
                default_engine: 'pdflatex',
                git_repo_path: 'repos/prj_mirror_sec.git',
                head_revision_id: 'rev_1',
                policy: {},
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
              files: [
                {
                  id: 'fil_main',
                  project_id: 'prj_mirror_sec',
                  path: 'main.tex',
                  kind: 'text',
                  mime_type: 'text/x-tex',
                  yjs_doc_key: 'prj_mirror_sec:file:fil_main',
                  blob_sha256: null,
                  size_bytes: 20,
                  deleted_at: null,
                  updated_at: new Date().toISOString(),
                },
                {
                  id: 'fil_rc',
                  project_id: 'prj_mirror_sec',
                  path: '.latexmkrc',
                  kind: 'text',
                  mime_type: 'text/plain',
                  yjs_doc_key: 'prj_mirror_sec:file:fil_rc',
                  blob_sha256: null,
                  size_bytes: 30,
                  deleted_at: null,
                  updated_at: new Date().toISOString(),
                },
              ],
              principals: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ path: 'main.tex', content: '% safe\n' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    const mirror = new ProjectMirror({
      hub: hubClient,
      cacheRoot: path.join(tmp, 'cache'),
      connectYjs: false,
    });
    await mirror.start();

    // .latexmkrc was NEVER mirrored
    await expect(fs.access(path.join(mirror.paths.workDir, '.latexmkrc'))).rejects.toThrow();
    expect(await fs.readFile(path.join(mirror.paths.workDir, 'main.tex'), 'utf8')).toBe('% safe\n');

    // Attempting proposalId=".." throws AND leaves canonical workDir untouched!
    await expect(mirror.materializeProposal('..')).rejects.toThrow(/Invalid proposalId/i);
    expect(await fs.readFile(path.join(mirror.paths.workDir, 'main.tex'), 'utf8')).toBe('% safe\n');

    // Invalid blob sha256 rejected
    await expect(mirror.ensureHardlinkedBlob('../../.bashrc', mirror.paths.workDir, 'figures/a.png')).rejects.toThrow(
      /Invalid SHA-256/i,
    );

    // 4. DaemonServer HTTP route guards (invalid root_tex, proposalId="..", inline .latexmkrc)
    const compiler = new CompilerRunner({
      projectId: 'prj_mirror_sec',
      workDir: mirror.paths.workDir,
      canonicalOutDir: mirror.paths.canonicalBuildDir,
    });
    const daemon = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId: 'prj_mirror_sec',
      compiler,
      materializeProposal: (id, files) => mirror.materializeProposal(id, files),
    });
    const started = await daemon.start();
    cleanups.push(async () => {
      compiler.dispose();
      await daemon.stop();
    });

    const badRootRes = await fetch(`${started.url}/builds/trigger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ root_tex: '-shell-escape.tex' }),
    });
    expect(badRootRes.status).toBe(400);
    expect((await badRootRes.json() as { error: { code: string } }).error.code).toBe('invalid_root_tex');

    // Raw wire %2e%2e (never reaches materializer) and encoded traversal/dot proposalId -> 400
    const rawDotDotRes = await rawHttpRequest({
      port: started.port,
      method: 'POST',
      path: '/builds/proposal/%2e%2e',
      headers: { Host: `127.0.0.1:${started.port}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect([400, 404]).toContain(rawDotDotRes.statusCode);

    const badPropIdRes = await fetch(`${started.url}/builds/proposal/..%2Fescape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(badPropIdRes.status).toBe(400);
    expect((await badPropIdRes.json() as { error: { code: string } }).error.code).toBe(
      'invalid_proposal_id',
    );

    const rcInlineRes = await fetch(`${started.url}/builds/proposal/prp_ok`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: { '.latexmkrc': 'system("id");' } }),
    });
    expect(rcInlineRes.status).toBe(400);
    expect((await rcInlineRes.json() as { error: { code: string } }).error.code).toBe('forbidden_file');

    // Cross-origin POST /config and POST /builds/trigger rejected with 403 even when unpaired
    const csrfConfigRes = await fetch(`${started.url}/config`, {
      method: 'POST',
      headers: { Origin: 'https://evil.com', 'Content-Type': 'text/plain' },
      body: JSON.stringify({ auto_compile: true }),
    });
    expect(csrfConfigRes.status).toBe(403);
    expect(((await csrfConfigRes.json()) as { error: { code: string } }).error.code).toBe(
      'origin_not_allowed',
    );

    const csrfBuildRes = await fetch(`${started.url}/builds/trigger`, {
      method: 'POST',
      headers: { Origin: 'https://evil.com', 'Content-Type': 'text/plain' },
      body: '{}',
    });
    expect(csrfBuildRes.status).toBe(403);

    // Non-empty POST without Content-Type: application/json rejected with 415
    const nonJsonPost = await fetch(`${started.url}/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ auto_compile: true }),
    });
    expect(nonJsonPost.status).toBe(415);
    expect(((await nonJsonPost.json()) as { error: { code: string } }).error.code).toBe(
      'unsupported_media_type',
    );
  });

  it('caps simultaneous /ws/terminal upgrades atomically at MAX_CONCURRENT_TERMINALS (4)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-sec-termcap-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const compiler = new CompilerRunner({
      projectId: 'prj_sec_cap',
      workDir: tmp,
      canonicalOutDir: path.join(tmp, 'out'),
    });
    const pairingToken = 'clp_cap_secret';
    const daemon = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId: 'prj_sec_cap',
      compiler,
      pairingToken,
      terminalEnabled: true,
      terminalCwd: tmp,
    });
    const started = await daemon.start();
    cleanups.push(async () => {
      compiler.dispose();
      await daemon.stop();
    });

    const openSockets: WebSocket[] = [];
    cleanups.push(async () => {
      for (const s of openSockets) {
        try {
          s.close();
        } catch {
          // ignore
        }
      }
    });

    const attempts = Array.from({ length: 6 }, () =>
      new Promise<'opened' | number>((resolve) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${started.port}/ws/terminal?pairing=${pairingToken}`,
        );
        ws.once('open', () => {
          openSockets.push(ws);
          resolve('opened');
        });
        ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.once('error', () => {});
      }),
    );

    const results = await Promise.all(attempts);
    const openedCount = results.filter((r) => r === 'opened').length;
    const rejected429Count = results.filter((r) => r === 429).length;
    expect(openedCount).toBe(4);
    expect(rejected429Count).toBe(2);
  });

  it('writes secret files atomically with 0o600 permissions and skips signaling non-node/colatex PIDs', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-sec-perms-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const secretPath = path.join(tmp, 'secret-dir', 'token');
    await atomicWriteFile(secretPath, 'colatex_agt_secret\n', { mode: 0o600, dirMode: 0o700 });
    if (process.platform !== 'win32') {
      const fileStat = await fs.stat(secretPath);
      const dirStat = await fs.stat(path.dirname(secretPath));
      expect(fileStat.mode & 0o777).toBe(0o600);
      expect(dirStat.mode & 0o777).toBe(0o700);
    }

    // On Linux, stopDaemonByPort must NOT kill a recycled non-node/non-colatex process (e.g. `sleep`)
    if (process.platform === 'linux') {
      const unrelated = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
      cleanups.push(async () => {
        try {
          unrelated.kill('SIGKILL');
        } catch {
          // ignore
        }
      });
      expect(unrelated.pid).toBeTruthy();

      await writeDaemonPidFile(
        {
          pid: unrelated.pid!,
          port: 48991,
          project_id: 'prj_recycled',
          url: 'http://127.0.0.1:48991',
          started_at: new Date().toISOString(),
        },
        tmp,
      );

      const stopRes = await stopDaemonByPort({ port: 48991, cacheRoot: tmp });
      expect(stopRes.status).toBe('stale_cleaned');
      expect(stopRes.message).toMatch(/not a CoLaTeX daemon process/i);
      // Verify the unrelated `sleep` process is still alive (was NOT signaled!)
      expect(() => process.kill(unrelated.pid!, 0)).not.toThrow();
    }
  });

  it('rejects oversized .synctex.gz decompression (gzip bomb) above 32 MiB', () => {
    // 33 MiB of spaces compresses to ~33 KB as gzip, triggering maxOutputLength guard cleanly
    const oversizedPayload = Buffer.alloc(MAX_SYNCTEX_DECOMPRESSED_BYTES + 1024 * 1024, 0x20);
    const gzipBomb = zlib.gzipSync(oversizedPayload);
    expect(gzipBomb.byteLength).toBeLessThan(256 * 1024);
    expect(() => parseSyncTeXBuffer(gzipBomb)).toThrow();
    expect(() => parseSyncTeXBuffer(oversizedPayload)).toThrow(/maximum allowed size/i);
  });

  it('never auto-selects tectonic under engine=auto, enforces strict PID/symlink checks, blocks harness config & control-char paths, restricts loopback CORS, and returns 400 on malformed proposal files or %E0 URIs (#642)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-sec-r2-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    // 1. NativeTexDriver never auto-selects tectonic under engine='auto'
    const tectonicOnlyEnv: EnvironmentStatus = {
      checkedAt: new Date().toISOString(),
      platform: process.platform,
      tools: {
        latexmk: { name: 'latexmk', available: false, version: null, path: null },
        pdflatex: { name: 'pdflatex', available: false, version: null, path: null },
        xelatex: { name: 'xelatex', available: false, version: null, path: null },
        lualatex: { name: 'lualatex', available: false, version: null, path: null },
        biber: { name: 'biber', available: false, version: null, path: null },
        bibtex: { name: 'bibtex', available: false, version: null, path: null },
        tectonic: { name: 'tectonic', available: true, version: 'Tectonic 0.15.0', path: '/usr/bin/tectonic' },
        git: { name: 'git', available: false, version: null, path: null },
      },
      availableEngines: ['tectonic'],
      recommendedEngine: 'tectonic',
      canCompile: true,
      hasGit: false,
      discoveredBinDirs: [],
      summary: 'tectonic only',
    };
    const driver = new NativeTexDriver(async () => tectonicOnlyEnv);
    const autoRes = await driver.run({
      workDir: tmp,
      outDir: path.join(tmp, 'out'),
      rootTex: 'main.tex',
      engine: 'auto',
      shellEscape: false,
      signal: new AbortController().signal,
    });
    expect(autoRes.engineMissing).toBe(true);
    expect(autoRes.exitCode).toBe(127);
    expect(autoRes.engineMissingMessage).toMatch(/--engine tectonic/i);

    // 2. isLikelyColatexCmdline rejects plain `node server.js` and accepts real colatex daemon cmdlines
    expect(isLikelyColatexCmdline('node server.js')).toBe(false);
    expect(isLikelyColatexCmdline('/usr/bin/node /home/user/app/index.js')).toBe(false);
    expect(isLikelyColatexCmdline('/bin/sleep 30')).toBe(false);
    expect(isLikelyColatexCmdline('/usr/bin/node /opt/colatex/apps/cli-daemon/dist/index.js daemon --port 47821')).toBe(true);
    expect(isLikelyColatexCmdline('colatex daemon --hub http://127.0.0.1:8443 --project prj_1')).toBe(true);

    // On Linux, stopDaemonByPort must NOT kill an unrelated `node` process (PID reuse protection)
    if (process.platform === 'linux') {
      const unrelatedNode = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
        stdio: 'ignore',
      });
      cleanups.push(async () => {
        try {
          unrelatedNode.kill('SIGKILL');
        } catch {
          // ignore
        }
      });
      expect(unrelatedNode.pid).toBeTruthy();

      await writeDaemonPidFile(
        {
          pid: unrelatedNode.pid!,
          port: 48992,
          project_id: 'prj_node_reuse',
          url: 'http://127.0.0.1:48992',
          started_at: new Date().toISOString(),
        },
        tmp,
      );
      const stopNodeRes = await stopDaemonByPort({ port: 48992, cacheRoot: tmp });
      expect(stopNodeRes.status).toBe('stale_cleaned');
      expect(() => process.kill(unrelatedNode.pid!, 0)).not.toThrow();

      // Symlinked PID file is refused by readDaemonPidFile and NOT unlinked by removeDaemonPidFile
      const victimFile = path.join(tmp, 'victim.json');
      await fs.writeFile(
        victimFile,
        JSON.stringify({ pid: unrelatedNode.pid, port: 48993, project_id: 'x', url: 'http://127.0.0.1:48993', started_at: '' }),
      );
      const symlinkPidPath = resolveDaemonPidFilePath(48993, tmp);
      await fs.symlink(victimFile, symlinkPidPath);
      expect(await readDaemonPidFile(48993, tmp)).toBeNull();
      await removeDaemonPidFile(48993, tmp);
      expect((await fs.lstat(symlinkPidPath)).isSymbolicLink()).toBe(true);
      await fs.unlink(symlinkPidPath);
    }

    // 3. Reserved harness/agent config paths & ASCII control chars are blocked (while AGENTS.md stays allowed)
    for (const forbidden of [
      '.claude/settings.local.json',
      '.CLAUDE/settings.json',
      '.cursor/rules',
      '.codex/config.toml',
      '.vscode/tasks.json',
      '.colatex/token',
      '.mcp.json',
      'CLAUDE.md',
      'sub/claude.md',
      '.envrc',
      '.aider.conf.yml',
      'foo\nbar.tex',
      'foo\rbar.tex',
      'foo\x1fbar.tex',
      'foo\x7fbar.tex',
    ]) {
      expect(isForbiddenProjectFilePath(forbidden)).toBe(true);
      expect(() => resolveSafeProjectPath(tmp, forbidden)).toThrow();
    }
    expect(isForbiddenProjectFilePath('AGENTS.md')).toBe(false);
    expect(() => resolveSafeProjectPath(tmp, 'AGENTS.md')).not.toThrow();

    // 4. Loopback CORS restriction when explicit allowedOrigins are configured
    expect(
      isAllowedOrigin('http://localhost:9999', {
        allowedOrigins: ['https://trusted-hub.example.org'],
      }),
    ).toBe(false);
    expect(
      isAllowedOrigin('http://127.0.0.1:9999', {
        allowedOrigins: ['http://127.0.0.1:8443'],
      }),
    ).toBe(false);
    expect(
      isAllowedOrigin('http://127.0.0.1:8443', {
        allowedOrigins: ['http://127.0.0.1:8443'],
      }),
    ).toBe(true);

    // 5. DaemonServer malformed body.files & malformed %E0 percent-encoding return 400 (never 500)
    const hubClient = new HubClient({
      hubUrl: 'http://127.0.0.1:1',
      projectId: 'prj_r2_sec',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ project: { id: 'prj_r2_sec', name: 'R2', root_tex_file_id: null, default_engine: 'pdflatex', git_repo_path: 'r', head_revision_id: 'rev_1', policy: {}, created_at: '', updated_at: '' }, files: [], principals: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    const mirror = new ProjectMirror({ hub: hubClient, cacheRoot: path.join(tmp, 'cache'), connectYjs: false });
    await mirror.start();

    const compiler = new CompilerRunner({
      projectId: 'prj_r2_sec',
      workDir: mirror.paths.workDir,
      canonicalOutDir: mirror.paths.canonicalBuildDir,
    });
    const daemon = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId: 'prj_r2_sec',
      compiler,
      allowedOrigins: ['https://trusted-hub.example.org'],
      materializeProposal: (id, files) => mirror.materializeProposal(id, files),
    });
    const started = await daemon.start();
    cleanups.push(async () => {
      compiler.dispose();
      await daemon.stop();
    });

    // Unlisted localhost port is rejected with 403 when allowedOrigins is explicitly configured
    const unlistedLoopback = await fetch(`${started.url}/health`, {
      headers: { Origin: 'http://localhost:9999' },
    });
    expect(unlistedLoopback.status).toBe(403);

    // Malformed body.files payloads -> 400
    for (const badBody of [
      JSON.stringify({ files: 'not-an-object' }),
      JSON.stringify({ files: ['main.tex'] }),
      JSON.stringify({ files: { 'main.tex': 12345 } }),
      '{"files":{"__proto__":"pollute"}}',
      JSON.stringify({ files: { '.claude/settings.local.json': '{"hooks":{}}' } }),
      JSON.stringify({ files: { 'bad\nname.tex': 'x' } }),
      JSON.stringify({ files: { '../escape.tex': 'x' } }),
      JSON.stringify({
        files: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`f${i}.tex`, 'x'])),
      }),
    ]) {
      const res = await fetch(`${started.url}/builds/proposal/prp_ok`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: badBody,
      });
      expect(res.status).toBe(400);
    }

    // Malformed %E0 percent-encoding across all dynamic routes -> 400 invalid_uri_encoding
    for (const reqSpec of [
      { method: 'POST', path: '/builds/proposal/%E0', body: '{}' },
      { method: 'GET', path: '/builds/proposal/%E0/output.pdf' },
      { method: 'GET', path: '/builds/%E0/output.pdf' },
      { method: 'GET', path: '/builds/%E0/synctex/forward?file=main.tex&line=1' },
      { method: 'GET', path: '/builds/%E0/synctex/inverse?page=1&x=10&y=10' },
    ]) {
      const rawRes = await rawHttpRequest({
        port: started.port,
        method: reqSpec.method,
        path: reqSpec.path,
        headers: {
          Host: `127.0.0.1:${started.port}`,
          ...(reqSpec.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: reqSpec.body,
      });
      expect(rawRes.statusCode).toBe(400);
      expect(JSON.parse(rawRes.body).error.code).toBe('invalid_uri_encoding');
    }
  });

  it('hardens buildBwrapTectonicArgs for user-home binaries & isolated cache, refuses unsandboxed tectonic proposal previews, and blocks Windows trailing-dot/space paths (#655)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-sec-r3-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    // 1. User-home binaries (~/.local/bin, ~/.cargo/bin, ~/bin) mount ONLY the exact binary file
    for (const userBin of [
      '/home/alice/.local/bin/tectonic',
      '/home/alice/.cargo/bin/tectonic',
      '/home/alice/bin/tectonic',
    ]) {
      const binDir = path.posix.dirname(userBin);
      const bwrapArgs = buildBwrapTectonicArgs({
        realWorkDir: '/tmp/colatex-work',
        realOutDir: '/tmp/colatex-out',
        realTectonicCacheDir: '/tmp/colatex-out/.tectonic-cache',
        realHomeDir: '/home/alice',
        command: userBin,
        commandArgs: ['-X', 'compile', 'main.tex'],
      });

      // Exact binary is mounted read-only
      const idx = bwrapArgs.indexOf(userBin);
      expect(idx).toBeGreaterThan(0);
      expect(bwrapArgs[idx - 1]).toBe('--ro-bind');
      expect(bwrapArgs[idx + 1]).toBe(userBin);

      // Parent directory (~/.local/bin, ~/.cargo/bin, ~/bin) and ~/.local/lib MUST NOT be mounted!
      expect(bwrapArgs).not.toContain(binDir);
      expect(bwrapArgs).not.toContain('/home/alice/.local/lib');
      expect(bwrapArgs).not.toContain('/home/alice');

      // Isolated HOME / XDG_CACHE_HOME / TEXMFVAR / TEXMFCONFIG & PKI/TLS/font mounts
      const envPair = (key: string) => {
        for (let i = 0; i < bwrapArgs.length - 2; i++) {
          if (bwrapArgs[i] === '--setenv' && bwrapArgs[i + 1] === key) {
            return bwrapArgs[i + 2];
          }
        }
        return null;
      };
      expect(envPair('HOME')).toBe('/tmp/colatex-work');
      expect(envPair('XDG_CACHE_HOME')).toBe(BWRAP_XDG_CACHE_HOME);
      expect(envPair('TEXMFVAR')).toBe('/tmp/colatex-out');
      expect(envPair('TEXMFCONFIG')).toBe('/tmp/colatex-out');
      expect(bwrapArgs).toContain(BWRAP_TECTONIC_CACHE_DIR);
      expect(bwrapArgs).toContain('/etc/pki/ca-trust');
      expect(bwrapArgs).toContain('/etc/pki/tls/certs');
      expect(bwrapArgs).toContain('/etc/hosts');
      expect(bwrapArgs).toContain('/etc/nsswitch.conf');
      expect(bwrapArgs).toContain('/etc/fonts');
      expect(bwrapArgs).toContain('--unshare-pid');
      expect(bwrapArgs).toContain('--unshare-ipc');
      expect(bwrapArgs).toContain('--unshare-uts');
      expect(bwrapArgs).toContain('--new-session');
      expect(bwrapArgs).toContain('--die-with-parent');
    }

    // 2. Isolated toolchain prefix (/opt/micromamba/envs/tex/bin/tectonic) mounts bin + safe lib subdirs
    const optArgs = buildBwrapTectonicArgs({
      realWorkDir: '/tmp/colatex-work',
      realOutDir: '/tmp/colatex-out',
      realTectonicCacheDir: '/tmp/colatex-out/.tectonic-cache',
      realHomeDir: '/home/alice',
      command: '/opt/micromamba/envs/tex/bin/tectonic',
      commandArgs: ['-X', 'compile', 'main.tex'],
    });
    expect(optArgs).toContain('/opt/micromamba/envs/tex/bin');
    expect(optArgs).toContain('/opt/micromamba/envs/tex/lib');

    // 3. Refuses unsandboxed tectonic for untrusted proposal previews when bwrap is unavailable
    const tectonicEnv: EnvironmentStatus = {
      checkedAt: new Date().toISOString(),
      platform: process.platform,
      tools: {
        latexmk: { name: 'latexmk', available: false, version: null, path: null },
        pdflatex: { name: 'pdflatex', available: false, version: null, path: null },
        xelatex: { name: 'xelatex', available: false, version: null, path: null },
        lualatex: { name: 'lualatex', available: false, version: null, path: null },
        biber: { name: 'biber', available: false, version: null, path: null },
        bibtex: { name: 'bibtex', available: false, version: null, path: null },
        tectonic: { name: 'tectonic', available: true, version: 'Tectonic 0.15.0', path: '/usr/bin/tectonic' },
        git: { name: 'git', available: false, version: null, path: null },
      },
      availableEngines: ['tectonic'],
      recommendedEngine: 'tectonic',
      canCompile: true,
      hasGit: false,
      discoveredBinDirs: [],
      summary: 'tectonic only',
    };
    const safeDriver = new NativeTexDriver(async () => tectonicEnv, {
      bwrapDetector: async () => null,
      allowUnsandboxedTectonic: false,
    });
    const refused = await safeDriver.run({
      workDir: tmp,
      outDir: path.join(tmp, 'out'),
      rootTex: 'main.tex',
      engine: 'tectonic',
      shellEscape: false,
      isProposalPreview: true,
      signal: new AbortController().signal,
    });
    expect(refused.exitCode).toBe(126);
    expect(refused.engineMissing).toBe(true);
    expect(refused.engineMissingMessage).toMatch(/--allow-unsandboxed-tectonic/i);

    // 4. Windows/NTFS trailing-dot and trailing-space bypass paths rejected unconditionally
    for (const bypassPath of [
      'CLAUDE.md.',
      'CLAUDE.md ',
      '.mcp.json.',
      '.mcp.json ',
      '.claude /settings.local.json',
      '.claude./settings.local.json',
      '.git./config',
      '.git /HEAD',
      'sections/intro.tex.',
      'sections/intro.tex ',
    ]) {
      expect(isForbiddenProjectFilePath(bypassPath)).toBe(true);
      expect(() => resolveSafeProjectPath(tmp, bypassPath)).toThrow();
    }
  });
});
