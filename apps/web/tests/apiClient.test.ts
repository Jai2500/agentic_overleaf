import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { QueryClient } from '@tanstack/react-query';
import {
  ApiClientError,
  apiClient,
  apiRequest,
  buildBlobUrl,
  buildProjectUrl,
  buildSseUrl,
  extractInviteCode,
  getAuthToken,
  setAuthToken,
  unwrapList,
  unwrapObject,
} from '../src/api/client';
import {
  DEFAULT_HARNESS_AVATAR_URLS,
  getDefaultHarnessAvatarUrl,
  isDefaultHarnessAvatarUrl,
  parseAvatarUrl,
} from '../src/components/PrincipalBadge';
import { handleProjectEvent } from '../src/api/sse';
import { queryKeys } from '../src/api/queries';
import {
  buildDaemonLaunchCommand,
  buildDaemonSseUrl,
  buildDaemonTerminalLaunchCommand,
  daemonPdfUrl,
  daemonProposalPdfUrl,
  healthResponseToDaemonPatch,
  normalizeDaemonUrl,
  probeDaemonHealth,
  setDaemonAutoCompile,
  triggerDaemonBuild,
} from '../src/api/daemon';
import { sanitizeLoopbackDaemonUrl, useWorkspaceStore } from '../src/stores/workspaceStore';
import { extractBibKeys, extractLabels } from '../src/editor/latexLanguage';
import { captureSelectionAnchor, resolveAnchorOffsets } from '../src/stores/yjsManager';

describe('API Client, Daemon Helpers & Dual-Layer Anchor Helpers', () => {
  it('builds strictly relative hub URLs for LAN & WAN compatibility', () => {
    setAuthToken(null);
    expect(buildProjectUrl('prj_123', '/proposals')).toBe('/api/v1/projects/prj_123/proposals');
    expect(buildProjectUrl('prj_123', 'comments')).toBe('/api/v1/projects/prj_123/comments');
    expect(buildBlobUrl('prj_123', 'abc123')).toBe('/api/v1/projects/prj_123/blobs/abc123');
    expect(buildSseUrl('prj_123')).toBe('/api/v1/projects/prj_123/events/sse?after_seq=latest');
    expect(buildSseUrl('prj_123', 0)).toBe('/api/v1/projects/prj_123/events/sse?after_seq=latest');
    expect(buildSseUrl('prj_123', 42)).toBe('/api/v1/projects/prj_123/events/sse?after_seq=42');
  });

  it('sends Bearer auth, Idempotency-Key, and parses structured ApiClientError', async () => {
    setAuthToken('colatex_ses_testtoken');
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};

    const okFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const data = await apiRequest<{ ok: boolean }>('/api/v1/projects/prj_1/proposals', {
      method: 'POST',
      body: { title: 'T' },
      idempotencyKey: 'idem-001',
      fetchImpl: okFetch,
    });

    expect(data.ok).toBe(true);
    expect(capturedUrl).toBe('/api/v1/projects/prj_1/proposals');
    expect(capturedHeaders.Authorization).toBe('Bearer colatex_ses_testtoken');
    expect(capturedHeaders['Idempotency-Key']).toBe('idem-001');

    const errFetch = (async () =>
      new Response(
        JSON.stringify({
          error: { code: 'RATIONALE_REQUIRED', message: 'Proposal rationale is required' },
        }),
        { status: 422, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;

    await expect(
      apiRequest('/api/v1/projects/prj_1/proposals', { method: 'POST', fetchImpl: errFetch }),
    ).rejects.toMatchObject({
      name: 'ApiClientError',
      status: 422,
      code: 'RATIONALE_REQUIRED',
      message: 'Proposal rationale is required',
    } satisfies Partial<ApiClientError>);

    setAuthToken(null);
  });

  it('normalizes bare and wrapped API response envelopes defensively', () => {
    expect(unwrapList<number>([1, 2], 'proposals')).toEqual([1, 2]);
    expect(unwrapList<number>({ proposals: [3, 4] }, 'proposals')).toEqual([3, 4]);
    expect(unwrapList<number>({ items: [5] }, 'proposals')).toEqual([5]);
    expect(unwrapObject<{ id: string }>({ proposal: { id: 'p1' } }, 'proposal')).toEqual({
      id: 'p1',
    });
    expect(unwrapObject<{ id: string }>({ id: 'p2' }, 'proposal')).toEqual({ id: 'p2' });
  });

  it('builds local daemon PDF, proposal preview, and launch commands', async () => {
    expect(normalizeDaemonUrl('http://127.0.0.1:47821/')).toBe('http://127.0.0.1:47821');
    expect(daemonPdfUrl('http://127.0.0.1:47821', 'bld_01')).toBe(
      'http://127.0.0.1:47821/builds/bld_01/output.pdf',
    );
    expect(daemonProposalPdfUrl('http://127.0.0.1:47821', 'prp_09')).toBe(
      'http://127.0.0.1:47821/builds/proposal/prp_09/output.pdf',
    );
    expect(buildDaemonLaunchCommand('prj_abc', 'http://192.168.1.10:8443', '')).toContain(
      "npm run colatex -- daemon --hub 'http://192.168.1.10:8443' --project 'prj_abc' --token '<YOUR_TOKEN>' --pairing-token '<GENERATE_SECRET_TOKEN>'",
    );
    expect(buildDaemonLaunchCommand('prj_abc', 'http://192.168.1.10:8443', '')).not.toContain(
      '--no-pairing',
    );
    expect(buildDaemonLaunchCommand('prj_abc', 'http://192.168.1.10:8443', 'secret123')).toContain(
      "--pairing-token 'secret123'",
    );

    const healthyFetch = (async () =>
      new Response(JSON.stringify({ ok: true, engine: 'latexmk', active_build_id: 'bld_7' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const probe = await probeDaemonHealth('http://127.0.0.1:47821', undefined, healthyFetch);
    expect(probe.reachable).toBe(true);
    expect(probe.health?.engine).toBe('latexmk');
    expect(probe.health?.active_build_id).toBe('bld_7');

    // Hydrates latest_report fields consistently on health / reconnect
    const patch = healthResponseToDaemonPatch(
      {
        status: 'ok',
        engine: 'pdflatex',
        auto_compile: true,
        latest_build_id: 'bld_99',
        latest_report: {
          build_id: 'bld_99',
          project_id: 'prj_abc',
          target: { kind: 'canonical' },
          engine: 'pdflatex',
          status: 'warnings',
          duration_ms: 420,
          page_count: 8,
          diagnostics: [
            {
              id: 'd1',
              severity: 'warning',
              source: 'tex',
              file_id: null,
              path: 'main.tex',
              line: 12,
              column: 1,
              anchor_relpos: null,
              message: 'Overfull hbox',
              raw_excerpt: '',
            },
          ],
          compiled_by_principal_id: 'usr_1',
          created_at: new Date().toISOString(),
        },
      },
      {
        activeBuildId: null,
        lastCompileStatus: 'idle',
        lastCompileMs: null,
        pageCount: null,
        diagnostics: [],
        autoCompile: false,
        terminalEnabled: false,
        terminalCwd: null,
      },
    );
    expect(patch.activeBuildId).toBe('bld_99');
    expect(patch.lastCompileStatus).toBe('warnings');
    expect(patch.lastCompileMs).toBe(420);
    expect(patch.pageCount).toBe(8);
    expect(patch.diagnostics).toHaveLength(1);
    expect(patch.autoCompile).toBe(true);

    // Defaults to on-save (autoCompile = false) and supports POST /config toggle
    expect(useWorkspaceStore.getState().daemon.autoCompile).toBe(false);
    let postedConfigBody = '';
    const configFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      postedConfigBody = String(init?.body ?? '');
      return new Response(JSON.stringify({ auto_compile: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const cfgRes = await setDaemonAutoCompile('http://127.0.0.1:47821', true, undefined, configFetch);
    expect(JSON.parse(postedConfigBody)).toEqual({ auto_compile: true });
    expect(cfgRes.auto_compile).toBe(true);

    // Normalizes bare CompileReport from POST /builds/trigger (preserving failed status & diagnostics)
    const bareTriggerFetch = (async () =>
      new Response(
        JSON.stringify({
          build_id: 'bld_fail',
          project_id: 'prj_abc',
          target: { kind: 'canonical' },
          engine: 'pdflatex',
          status: 'failed',
          duration_ms: 150,
          page_count: null,
          diagnostics: [
            {
              id: 'err_1',
              severity: 'error',
              source: 'tex',
              file_id: null,
              path: 'main.tex',
              line: 5,
              column: 1,
              anchor_relpos: null,
              message: 'Undefined control sequence',
              raw_excerpt: '',
            },
          ],
          compiled_by_principal_id: 'usr_1',
          created_at: new Date().toISOString(),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;

    const triggered = await triggerDaemonBuild('http://127.0.0.1:47821', undefined, bareTriggerFetch);
    expect(triggered.build_id).toBe('bld_fail');
    expect(triggered.report?.status).toBe('failed');
    expect(triggered.report?.duration_ms).toBe(150);
    expect(triggered.report?.diagnostics).toHaveLength(1);
  });

  it('extracts BibTeX citation keys and LaTeX labels for autocompletion', () => {
    const bib = `
      @article{kaplan2020scaling,
        title={Scaling Laws for Neural Language Models},
        author={Kaplan, Jared}
      }
      @inproceedings{hoffmann2022chinchilla,
        title="Training Compute-Optimal Large Language Models"
      }
    `;
    const entries = extractBibKeys([bib]);
    expect(entries.map((e) => e.key)).toEqual(['kaplan2020scaling', 'hoffmann2022chinchilla']);
    expect(entries[0].title).toBe('Scaling Laws for Neural Language Models');

    const labels = extractLabels([
      '\\section{Method}\\label{sec:method}\n\\begin{equation}\\label{eq:loss}\\end{equation}',
    ]);
    expect(labels).toEqual(['sec:method', 'eq:loss']);
  });

  it('preserves dual-layer comment anchors via Y.RelativePosition and TextQuoteSelector fallback', () => {
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText('content');
    ytext.insert(0, 'We evaluate scaling laws using surrogate model Eq. 1.');

    const target = 'surrogate model';
    const from = ytext.toString().indexOf(target);
    const to = from + target.length;

    const captured = captureSelectionAnchor(ytext, from, to);
    expect(captured.quote_selector.exact).toBe('surrogate model');

    // Insert text BEFORE the anchor — Y.RelativePosition tracks the shift automatically!
    ytext.insert(0, 'In Section 3, ');
    const shifted = resolveAnchorOffsets(
      ydoc,
      ytext.toString(),
      captured.anchor_start_relpos,
      captured.anchor_end_relpos,
      captured.quote_selector,
    );
    expect(shifted).not.toBeNull();
    expect(ytext.toString().slice(shifted!.from, shifted!.to)).toBe('surrogate model');

    // Without Y.Doc (or after rollback), TextQuoteSelector fallback still finds exact span
    const fallback = resolveAnchorOffsets(
      null,
      ytext.toString(),
      '',
      '',
      captured.quote_selector,
    );
    expect(fallback).not.toBeNull();
    expect(ytext.toString().slice(fallback!.from, fallback!.to)).toBe('surrogate model');
  });

  it('invalidates project manifest, revisions, proposals, and clashGroups on SSE proposal.merged', () => {
    const invalidated: unknown[][] = [];
    const mockQueryClient = {
      invalidateQueries: (opts: { queryKey: unknown[] }) => {
        invalidated.push(opts.queryKey);
        return Promise.resolve();
      },
    } as unknown as QueryClient;

    handleProjectEvent(
      'prj_99',
      {
        id: 'evt_1',
        seq: 12,
        project_id: 'prj_99',
        type: 'proposal.merged',
        actor_principal_id: 'usr_1',
        payload: { proposal_id: 'prp_1' },
        mentions: [],
        created_at: new Date().toISOString(),
      },
      mockQueryClient,
      'usr_1',
    );

    expect(invalidated).toContainEqual(queryKeys.manifest('prj_99'));
    expect(invalidated).toContainEqual(queryKeys.revisions('prj_99'));
    expect(invalidated).toContainEqual(queryKeys.proposals('prj_99'));
    expect(invalidated).toContainEqual(queryKeys.clashGroups('prj_99'));
  });

  it('sends display_name, avatar_color, avatar_url, and harness_hint on updateAgent and parses avatar_url kinds', async () => {
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedBody: Record<string, unknown> = {};

    const patchFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedMethod = init?.method ?? '';
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          principal: {
            id: 'agt_1',
            kind: 'agent',
            handle: 'claude-co-author',
            display_name: 'Claude Opus',
            avatar_color: '#D97757',
            avatar_url: 'emoji:🧠',
            harness_hint: 'claude-code',
            role_tag: 'coauthor',
            status: 'active',
            created_at: new Date().toISOString(),
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const updated = await apiClient.updateAgent(
      'prj_42',
      'agt_1',
      {
        display_name: 'Claude Opus',
        avatar_color: '#D97757',
        avatar_url: 'emoji:🧠',
        harness_hint: 'claude-code',
        role_tag: 'coauthor',
      },
      patchFetch,
    );

    expect(capturedUrl).toBe('/api/v1/projects/prj_42/agents/agt_1');
    expect(capturedMethod).toBe('PATCH');
    expect(capturedBody).toEqual({
      display_name: 'Claude Opus',
      avatar_color: '#D97757',
      avatar_url: 'emoji:🧠',
      harness_hint: 'claude-code',
      role_tag: 'coauthor',
    });
    expect(updated.display_name).toBe('Claude Opus');
    expect(updated.avatar_color).toBe('#D97757');

    // Avatar URL parser coverage (image URL, data URI, emoji token, fallback glyph)
    expect(parseAvatarUrl('https://example.com/bot.png')).toEqual({
      kind: 'image',
      src: 'https://example.com/bot.png',
    });
    expect(parseAvatarUrl('data:image/png;base64,AAA')).toEqual({
      kind: 'image',
      src: 'data:image/png;base64,AAA',
    });
    expect(parseAvatarUrl('emoji:🤖')).toEqual({ kind: 'emoji', emoji: '🤖' });
    expect(parseAvatarUrl(null)).toEqual({ kind: 'glyph' });
    expect(parseAvatarUrl('javascript:alert(1)')).toEqual({ kind: 'glyph' });
  });

  it('extractInviteCode parses bare inv_ codes and full/relative invite URLs, and signOut calls POST /auth/logout', async () => {
    expect(extractInviteCode('  inv_abc123  ')).toBe('inv_abc123');
    expect(
      extractInviteCode('https://demo.trycloudflare.com/?project=prj_9&invite=inv_xyz789'),
    ).toBe('inv_xyz789');
    expect(extractInviteCode('/?project=prj_9&invite=inv_rel456')).toBe('inv_rel456');
    expect(extractInviteCode('   ')).toBe('');

    setAuthToken('colatex_ses_logout_test');
    let logoutUrl = '';
    let logoutMethod = '';
    let logoutCredentials: RequestCredentials | undefined;
    let logoutAuthHeader = '';

    const logoutFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      logoutUrl = String(url);
      logoutMethod = init?.method ?? '';
      logoutCredentials = init?.credentials;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      logoutAuthHeader = headers.Authorization ?? '';
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    await apiClient.signOut(logoutFetch);
    expect(logoutUrl).toBe('/api/v1/auth/logout');
    expect(logoutMethod).toBe('POST');
    expect(logoutCredentials).toBe('include');
    expect(logoutAuthHeader).toBe('Bearer colatex_ses_logout_test');
    expect(getAuthToken()).toBeNull();

    // Also verifies joinProject normalizes a full invite URL before POSTing
    let joinedBody: Record<string, unknown> = {};
    const joinFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      joinedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          project: {
            id: 'prj_9',
            name: 'Shared Paper',
            default_engine: 'pdflatex',
            updated_at: new Date().toISOString(),
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const joined = await apiClient.joinProject(
      'https://demo.trycloudflare.com/?project=prj_9&invite=inv_xyz789',
      joinFetch,
    );
    expect(joinedBody).toEqual({ invite_code: 'inv_xyz789' });
    expect(joined.id).toBe('prj_9');
  });

  it('probeDaemonHealth falls back from 127.0.0.1 to localhost and builds daemon SSE URLs', async () => {
    expect(buildDaemonSseUrl('http://127.0.0.1:47821/')).toBe('http://127.0.0.1:47821/events/sse');
    expect(buildDaemonSseUrl('http://localhost:47821', 'tok 1')).toBe(
      'http://localhost:47821/events/sse?pairing=tok%201',
    );

    const visited: string[] = [];
    const fallbackFetch = (async (url: string | URL | Request) => {
      const s = String(url);
      visited.push(s);
      if (s.startsWith('http://127.0.0.1:47821/')) {
        throw new TypeError('Failed to fetch');
      }
      return new Response(JSON.stringify({ status: 'ok', engine: 'pdflatex' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const probe = await probeDaemonHealth('http://127.0.0.1:47821', undefined, fallbackFetch, {
      isHttpsOrigin: true,
    });
    expect(visited).toEqual([
      'http://127.0.0.1:47821/health',
      'http://localhost:47821/health',
    ]);
    expect(probe.reachable).toBe(true);
    expect(probe.pnaBlocked).toBe(false);
    expect(probe.resolvedUrl).toBe('http://localhost:47821');
    expect(probe.health?.engine).toBe('pdflatex');

    // When both 127.0.0.1 and localhost fail on HTTPS origin, flags pnaBlocked + captures error
    const blockedFetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    const blocked = await probeDaemonHealth('http://127.0.0.1:47821', undefined, blockedFetch, {
      isHttpsOrigin: true,
    });
    expect(blocked.reachable).toBe(false);
    expect(blocked.pnaBlocked).toBe(true);
    expect(blocked.error).toBe('Failed to fetch');
  });

  it('resolves default brand avatar URLs for Claude Code, Codex, and Antigravity harnesses', () => {
    expect(getDefaultHarnessAvatarUrl('claude-code')).toBe(
      DEFAULT_HARNESS_AVATAR_URLS['claude-code'],
    );
    expect(getDefaultHarnessAvatarUrl('Claude')).toBe(
      DEFAULT_HARNESS_AVATAR_URLS['claude-code'],
    );
    expect(getDefaultHarnessAvatarUrl('codex')).toBe(DEFAULT_HARNESS_AVATAR_URLS.codex);
    expect(getDefaultHarnessAvatarUrl('OpenAI')).toBe(DEFAULT_HARNESS_AVATAR_URLS.codex);
    expect(getDefaultHarnessAvatarUrl('antigravity')).toBe(
      DEFAULT_HARNESS_AVATAR_URLS.antigravity,
    );
    expect(getDefaultHarnessAvatarUrl('agy')).toBe(DEFAULT_HARNESS_AVATAR_URLS.antigravity);
    expect(getDefaultHarnessAvatarUrl('custom')).toBeNull();
    expect(getDefaultHarnessAvatarUrl(null)).toBeNull();

    expect(isDefaultHarnessAvatarUrl(DEFAULT_HARNESS_AVATAR_URLS['claude-code'])).toBe(true);
    expect(isDefaultHarnessAvatarUrl('https://example.com/custom.png')).toBe(false);
    expect(parseAvatarUrl(DEFAULT_HARNESS_AVATAR_URLS.antigravity)).toEqual({
      kind: 'image',
      src: DEFAULT_HARNESS_AVATAR_URLS.antigravity,
    });
  });

  it('enforces client security hardening (no SSE ?token=, safe avatar URLs, loopback daemonUrl, no --no-pairing terminal)', () => {
    // 1. buildSseUrl never leaks session token into query string
    setAuthToken('colatex_ses_secret_123');
    expect(getAuthToken()).toBe('colatex_ses_secret_123');
    expect(buildSseUrl('prj_sec', 0)).toBe('/api/v1/projects/prj_sec/events/sse?after_seq=latest');
    expect(buildSseUrl('prj_sec', 42)).toBe('/api/v1/projects/prj_sec/events/sse?after_seq=42');
    expect(buildSseUrl('prj_sec', 42)).not.toContain('token=');
    setAuthToken(null);

    // 2. parseAvatarUrl accepts https:// and raster base64 data URIs, rejects svg+xml and http://
    expect(parseAvatarUrl('https://example.com/avatar.png')).toEqual({
      kind: 'image',
      src: 'https://example.com/avatar.png',
    });
    expect(parseAvatarUrl('data:image/png;base64,iVBORw0KGgo=')).toEqual({
      kind: 'image',
      src: 'data:image/png;base64,iVBORw0KGgo=',
    });
    expect(parseAvatarUrl('data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Pjwvc2NyaXB0Pjwvc3ZnPg==')).toEqual({
      kind: 'glyph',
    });
    expect(parseAvatarUrl('data:image/svg+xml,<svg onload=alert(1)>')).toEqual({ kind: 'glyph' });
    expect(parseAvatarUrl('http://insecure.example.com/pixel.png')).toEqual({ kind: 'glyph' });
    expect(parseAvatarUrl('https://user:pass@example.com/a.png')).toEqual({ kind: 'glyph' });
    expect(parseAvatarUrl('https://example.com/a.png\r\nX-Injected: 1')).toEqual({ kind: 'glyph' });
    expect(parseAvatarUrl('data:image/png;base64,<script>alert(1)</script>')).toEqual({ kind: 'glyph' });
    expect(parseAvatarUrl('javascript:alert(1)')).toEqual({ kind: 'glyph' });

    // 3. sanitizeLoopbackDaemonUrl & normalizeDaemonUrl allow only loopback origins and reject external hosts
    expect(sanitizeLoopbackDaemonUrl('http://127.0.0.1:47821/')).toBe('http://127.0.0.1:47821');
    expect(sanitizeLoopbackDaemonUrl('http://localhost:47821')).toBe('http://localhost:47821');
    expect(sanitizeLoopbackDaemonUrl('https://localhost:47821')).toBe('https://localhost:47821');
    expect(sanitizeLoopbackDaemonUrl('http://[::1]:47821')).toBe('http://[::1]:47821');
    expect(sanitizeLoopbackDaemonUrl('https://evil.example.com')).toBe('http://127.0.0.1:47821');
    expect(sanitizeLoopbackDaemonUrl('http://192.168.1.50:47821')).toBe('http://127.0.0.1:47821');
    expect(sanitizeLoopbackDaemonUrl('http://user:pass@127.0.0.1:47821')).toBe('http://127.0.0.1:47821');
    expect(sanitizeLoopbackDaemonUrl('javascript:alert(1)')).toBe('http://127.0.0.1:47821');
    expect(normalizeDaemonUrl('https://evil.example.com:47821')).toBe('http://127.0.0.1:47821');
    expect(normalizeDaemonUrl('http://192.168.1.50:47821')).toBe('http://127.0.0.1:47821');

    // 4. buildDaemonTerminalLaunchCommand never emits --no-pairing
    const emptyPairCmd = buildDaemonTerminalLaunchCommand('prj_sec', 'https://hub.example.com', '');
    expect(emptyPairCmd).not.toContain('--no-pairing');
    expect(emptyPairCmd).toContain("--pairing-token '<GENERATE_SECRET_TOKEN>'");
    expect(emptyPairCmd).toContain('--enable-terminal');

    const withPairCmd = buildDaemonTerminalLaunchCommand('prj_sec', 'https://hub.example.com', 'mysecret99');
    expect(withPairCmd).not.toContain('--no-pairing');
    expect(withPairCmd).toContain("--pairing-token 'mysecret99'");
  });
});
