import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import WebSocket from 'ws';
import * as Y from 'yjs';
import {
  fileDocKey,
  GIT_TRAILERS,
  manifestDocKey,
  YJS_WS_PATH,
} from '@colatex/shared';
import {
  createServer,
  type ColatexServerInstance,
  YJS_TEXT_FIELD,
} from '../../apps/server/src/index.js';
import {
  CompilerRunner,
  DaemonServer,
  HubClient,
  McpStdioBridge,
  ProjectMirror,
  openWorkspace,
  proposeWorkspace,
  type CompilerDriver,
  type CompilerRunInput,
  type CompilerRunOutput,
} from '../../apps/cli-daemon/src/index.js';
import {
  apiClient,
  buildBlobUrl,
  buildSseUrl,
  setAuthToken,
} from '../../apps/web/src/api/client.js';
import {
  buildDaemonLaunchCommand,
  buildProposalPreview,
  daemonPdfUrl,
  daemonProposalPdfUrl,
  probeDaemonHealth,
  synctexForward,
  synctexInverse,
  triggerDaemonBuild,
} from '../../apps/web/src/api/daemon.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'apps', 'web', 'dist');

function createMinimalPdf(pageCount: number): Buffer {
  const kids = Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(' ');
  const pages = Array.from(
    { length: pageCount },
    (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj`,
  ).join('\n');
  return Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [${kids}] /Count ${pageCount} >> endobj\n${pages}\n%%EOF`,
    'latin1',
  );
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

/**
 * Helper driving a real `McpStdioBridge` over in-memory PassThrough streams,
 * speaking line-delimited JSON-RPC <-> Hub Streamable HTTP `/mcp?project=...`.
 */
class StdioMcpClient {
  private readonly stdin = new PassThrough();
  private readonly stdout = new PassThrough();
  private readonly stderr = new PassThrough();
  private readonly bridge: McpStdioBridge;
  private readonly done: Promise<void>;
  private readonly responses = new Map<number, (msg: Record<string, unknown>) => void>();
  private nextId = 1;
  private buf = '';

  constructor(hubUrl: string, projectId: string, token: string) {
    this.bridge = new McpStdioBridge({
      hubUrl,
      projectId,
      token,
      input: this.stdin,
      output: this.stdout,
      errorOutput: this.stderr,
    });
    this.stdout.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('utf8');
      let idx: number;
      while ((idx = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const id = typeof msg.id === 'number' ? msg.id : null;
        if (id !== null && this.responses.has(id)) {
          const resolve = this.responses.get(id)!;
          this.responses.delete(id);
          resolve(msg);
        }
      }
    });
    this.done = this.bridge.start();
  }

  async request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.responses.delete(id);
        reject(new Error(`MCP stdio timeout waiting for ${method} (id=${id})`));
      }, 10_000);
      this.responses.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
    this.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return promise;
  }

  async callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ isError: boolean; data: T }> {
    const resp = await this.request('tools/call', { name, arguments: args });
    if (resp.error) {
      throw new Error(`MCP JSON-RPC error for ${name}: ${JSON.stringify(resp.error)}`);
    }
    const result = resp.result as {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
    };
    const text = result?.content?.[0]?.text ?? '{}';
    return {
      isError: Boolean(result?.isError),
      data: JSON.parse(text) as T,
    };
  }

  async close(): Promise<void> {
    this.stdin.end();
    await this.bridge.close();
    await this.done;
  }
}

describe('CoLaTeX Phase 1 MVP — Real Cross-App E2E Suite', () => {
  let tmpDir: string;
  let server: ColatexServerInstance;
  let baseUrl: string;
  let wsYjsUrl: string;
  const originalFetch = globalThis.fetch;

  // Shared state across sequential end-to-end scenarios (b -> f)
  let aliceToken: string;
  let aliceId: string;
  let bobToken: string;
  let projectId: string;
  let mainFileId: string;
  let agent1Token: string;
  let agent1Id: string;
  let agent2Token: string;

  // Live Hocuspocus clients shared between (b) and (c) to verify live minimal-delta merge propagation
  let aliceSocket: HocuspocusProviderWebsocket | null = null;
  let bobSocket: HocuspocusProviderWebsocket | null = null;
  let aliceManifestProvider: HocuspocusProvider | null = null;
  let aliceProvider: HocuspocusProvider | null = null;
  let bobProvider: HocuspocusProvider | null = null;
  let aliceDoc: Y.Doc | null = null;
  let bobDoc: Y.Doc | null = null;
  let aliceManifestDoc: Y.Doc | null = null;
  let footerRelPos: Y.RelativePosition | null = null;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-e2e-'));
    server = await createServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(tmpDir, 'hub-data'),
      staticWebDir: WEB_DIST_DIR,
      diagnosticStormDelayMs: 50,
      logger: false,
    });
    const info = await server.start();
    baseUrl = `http://127.0.0.1:${info.port}`;
    wsYjsUrl = `ws://127.0.0.1:${info.port}${YJS_WS_PATH}`;

    // Shim relative `/api/...` URLs for `apps/web/src/api/client.ts` against the live Hub Server
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input === 'string' && input.startsWith('/')) {
        return originalFetch(`${baseUrl}${input}`, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  });

  afterAll(async () => {
    aliceManifestProvider?.destroy();
    aliceProvider?.destroy();
    bobProvider?.destroy();
    aliceSocket?.destroy();
    bobSocket?.destroy();
    aliceManifestDoc?.destroy();
    aliceDoc?.destroy();
    bobDoc?.destroy();

    globalThis.fetch = originalFetch;
    setAuthToken(null);
    await server.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('a) serves static Web SPA (apps/web/dist) with client-route fallback and 404 JSON on unknown API routes', async () => {
    const rootRes = await originalFetch(`${baseUrl}/`);
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get('content-type')).toContain('text/html');
    const html = await rootRes.text();
    expect(html).toContain('<div id="root">');

    // SPA client-route fallback
    const spaRes = await originalFetch(`${baseUrl}/projects/prj_demo/editor`);
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get('content-type')).toContain('text/html');
    const spaHtml = await spaRes.text();
    expect(spaHtml).toContain('<div id="root">');

    // Built static JS asset is served cleanly
    const assetMatch = html.match(/src="(\/assets\/[^"]+\.js)"/);
    expect(assetMatch).toBeTruthy();
    const assetRes = await originalFetch(`${baseUrl}${assetMatch![1]}`);
    expect(assetRes.status).toBe(200);

    // Unknown API routes return 404 JSON (never index.html)
    const api404 = await originalFetch(`${baseUrl}/api/v1/definitely-not-a-route`);
    expect(api404.status).toBe(404);
    expect(api404.headers.get('content-type')).toContain('application/json');
    const errJson = (await api404.json()) as { error: { code: string } };
    expect(errJson.error.code).toBe('not_found');
  });

  it('b) signs in Human 1 & Human 2, joins via invite code, and syncs live .tex edits over /ws/yjs Hocuspocus WebSocket', async () => {
    const aliceSession = await apiClient.createSession({
      handle: 'alice',
      display_name: 'Alice Chen',
      avatar_color: '#4F46E5',
    });
    expect(aliceSession.principal.handle).toBe('alice');
    expect(aliceSession.token).toMatch(/^colatex_ses_/);
    aliceToken = aliceSession.token;
    aliceId = aliceSession.principal.id;

    const me = await apiClient.getMe();
    expect(me.principal.id).toBe(aliceId);

    const project = await apiClient.createProject({
      name: 'E2E Collaborative Paper',
      default_engine: 'pdflatex',
      default_proposal_visibility: 'team_visible',
      template: 'neurips',
    });
    expect(project.id).toMatch(/^prj_/);
    expect(project.invite_code).toBeTruthy();
    projectId = project.id;

    const projectsList = await apiClient.listProjects();
    expect(projectsList.some((p) => p.id === projectId)).toBe(true);

    // Human 2 signs in and joins via invite code
    setAuthToken(null);
    const bobSession = await apiClient.createSession({
      handle: 'bob',
      display_name: 'Bob Patel',
    });
    bobToken = bobSession.token;
    const joinedProject = await apiClient.joinProject(project.invite_code!);
    expect(joinedProject.id).toBe(projectId);

    setAuthToken(aliceToken);
    const manifest = await apiClient.getProjectManifest(projectId);
    expect(manifest.principals.map((p) => p.handle).sort()).toEqual(['alice', 'bob']);
    const mainFile = manifest.files.find((f) => f.path === 'main.tex')!;
    expect(mainFile).toBeTruthy();
    mainFileId = mainFile.id;

    const initialMainTex = await apiClient.getFileContent(projectId, 'main.tex');
    expect(initialMainTex).toContain('\\section{Introduction}');

    // Connect BOTH Alice and Bob over real /ws/yjs Hocuspocus WebSocket
    const docKey = fileDocKey(projectId, mainFileId);
    const mKey = manifestDocKey(projectId);

    aliceSocket = new HocuspocusProviderWebsocket({
      url: wsYjsUrl,
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
    });
    bobSocket = new HocuspocusProviderWebsocket({
      url: wsYjsUrl,
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
    });

    aliceDoc = new Y.Doc();
    bobDoc = new Y.Doc();
    aliceManifestDoc = new Y.Doc();

    let aliceSynced = false;
    let bobSynced = false;

    aliceManifestProvider = new HocuspocusProvider({
      websocketProvider: aliceSocket,
      name: mKey,
      document: aliceManifestDoc,
      token: aliceToken,
    });
    aliceProvider = new HocuspocusProvider({
      websocketProvider: aliceSocket,
      name: docKey,
      document: aliceDoc,
      token: aliceToken,
      onSynced: () => {
        aliceSynced = true;
      },
    });
    bobProvider = new HocuspocusProvider({
      websocketProvider: bobSocket,
      name: docKey,
      document: bobDoc,
      token: bobToken,
      onSynced: () => {
        bobSynced = true;
      },
    });

    await waitForCondition(() => aliceSynced && bobSynced, 8000);
    const aliceText = aliceDoc.getText(YJS_TEXT_FIELD);
    const bobText = bobDoc.getText(YJS_TEXT_FIELD);

    expect(aliceText.toString()).toContain('\\section{Introduction}');
    expect(bobText.toString()).toBe(aliceText.toString());

    // Alice edits -> Bob receives over live /ws/yjs
    const introMarker = '\\section{Introduction}';
    const insertPos = aliceText.toString().indexOf(introMarker) + introMarker.length;
    aliceDoc.transact(() => {
      aliceText.insert(insertPos, '\n% Live CRDT edit from Alice');
    });
    await waitForCondition(() => bobText.toString().includes('% Live CRDT edit from Alice'), 5000);

    // Bob edits -> Alice receives over live /ws/yjs
    bobDoc.transact(() => {
      bobText.insert(bobText.length, '\n% Live CRDT footer from Bob\n');
    });
    await waitForCondition(
      () => aliceText.toString().includes('% Live CRDT footer from Bob'),
      5000,
    );

    const footerAnchorOffset = aliceText.toString().indexOf('% Live CRDT footer from Bob');
    footerRelPos = Y.createRelativePositionFromTypeIndex(aliceText, footerAnchorOffset);
    await new Promise((r) => setTimeout(r, 150));
  }, 20_000);

  it('c) runs Agent 1 (MCP stdio) + Agent 2 (Adapter B worktree) competing proposals -> ClashGroup -> resolution -> minimal-delta Yjs + 2-parent Git trailers', async () => {
    setAuthToken(aliceToken);

    const agent1Reg = await apiClient.registerAgent(projectId, {
      handle: 'claude-reviewer',
      display_name: 'Claude Methods Reviewer',
      role_tag: 'reviewer',
      capability: 'proposer',
      harness_hint: 'claude-code',
    });
    const agent2Reg = await apiClient.registerAgent(projectId, {
      handle: 'cli-editor',
      display_name: 'CLI Copyeditor Agent',
      role_tag: 'copyeditor',
      capability: 'proposer',
      harness_hint: 'aider',
    });
    agent1Token = agent1Reg.agent_token;
    agent1Id = agent1Reg.principal.id;
    agent2Token = agent2Reg.agent_token;

    const targetSentence = 'We present a collaborative research manuscript prepared with CoLaTeX.';
    let proposal1Id: string;

    // Agent 1 via REAL McpStdioBridge -> /mcp?project=...
    const mcpClient = new StdioMcpClient(baseUrl, projectId, agent1Token);
    try {
      const initResp = await mcpClient.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'e2e-stdio-agent', version: '1.0.0' },
      });
      expect((initResp.result as { serverInfo?: { name: string } })?.serverInfo?.name).toBe(
        'colatex-hub',
      );

      const readDoc = await mcpClient.callTool<{ content: string; rev_id: string }>(
        'read_document',
        { path: 'main.tex' },
      );
      expect(readDoc.isError).toBe(false);
      expect(readDoc.data.content).toContain('% Live CRDT edit from Alice');
      expect(readDoc.data.content).toContain(targetSentence);

      const prop1Res = await mcpClient.callTool<{ proposal_id: string }>('create_proposal', {
        title: 'Tighten abstract framing (Agent 1)',
        rationale: 'Highlight CRDT + Git hybrid isolation clearly in the opening sentence.',
        base_rev_id: readDoc.data.rev_id,
        edits: [
          {
            path: 'main.tex',
            new_content: readDoc.data.content.replace(
              targetSentence,
              'We present CoLaTeX, a hybrid CRDT-Git authoring workspace for humans and AI agents.',
            ),
          },
        ],
      });
      expect(prop1Res.isError).toBe(false);
      proposal1Id = prop1Res.data.proposal_id;
    } finally {
      await mcpClient.close();
    }

    // Agent 2 via REAL Adapter B (openWorkspace + local edit + proposeWorkspace)
    const wsDir = path.join(tmpDir, 'agent2-workspace');
    const openedWs = await openWorkspace({
      hubUrl: baseUrl,
      projectId,
      token: agent2Token,
      dir: wsDir,
    });
    expect(openedWs.syncedFiles).toContain('main.tex');
    expect(openedWs.sidecarFiles).toContain('.colatex/discussions.md');

    const wsMainPath = path.join(wsDir, 'main.tex');
    const wsMainText = await fs.readFile(wsMainPath, 'utf8');
    await fs.writeFile(
      wsMainPath,
      wsMainText.replace(
        targetSentence,
        'We introduce an academic LaTeX platform with local TeX compilation and conflict-free collaboration.',
      ),
      'utf8',
    );

    const prop2Res = await proposeWorkspace({
      dir: wsDir,
      token: agent2Token,
      title: 'Emphasize local compilation in abstract (Agent 2)',
      rationale: 'Surfaces local TeX compilation speed in the opening abstract sentence.',
    });
    expect(prop2Res.skipped).toBe(false);
    expect(prop2Res.action).toBe('created');
    const proposal2Id = prop2Res.proposal!.id;

    // Server detects overlapping ClashGroup
    const clashGroups = await apiClient.listClashGroups(projectId);
    const abstractClash = clashGroups.find(
      (g) => g.proposal_ids.includes(proposal1Id) && g.proposal_ids.includes(proposal2Id),
    );
    expect(abstractClash).toBeTruthy();
    expect(abstractClash!.clash_type).toBe('overlapping');

    // Merge Proposal 1 cleanly -> Proposal 2 becomes a true 3-way semantic clash
    const merge1 = await apiClient.mergeProposal(projectId, proposal1Id, {
      hunk_resolutions: {},
      commit_message: 'Accept Agent 1 abstract framing',
    });
    expect(merge1.proposal.status).toBe('merged');

    const aliceText = aliceDoc!.getText(YJS_TEXT_FIELD);
    const bobText = bobDoc!.getText(YJS_TEXT_FIELD);
    await waitForCondition(
      () =>
        aliceText.toString().includes('hybrid CRDT-Git authoring workspace') &&
        bobText.toString().includes('hybrid CRDT-Git authoring workspace'),
      5000,
    );

    const conflictReport = await apiClient.checkProposalConflicts(projectId, proposal2Id);
    expect(conflictReport.mergeability).toBe('conflicted');
    expect(conflictReport.conflicts.length).toBeGreaterThanOrEqual(1);

    const hunkResolutions: Record<string, { kind: 'manual_edit'; resolved_text: string }> = {};
    for (const hunk of conflictReport.conflicts) {
      hunkResolutions[hunk.id] = {
        kind: 'manual_edit',
        resolved_text:
          'We present CoLaTeX, a hybrid CRDT-Git LaTeX platform with local TeX compilation for humans and AI agents.',
      };
    }

    const merge2 = await apiClient.mergeProposal(projectId, proposal2Id, {
      expected_live_head_vector: conflictReport.live_head_vector,
      hunk_resolutions: hunkResolutions,
      commit_message: 'Synthesize Agent 1 and Agent 2 abstract edits',
    });
    expect(merge2.proposal.status).toBe('merged');
    expect(merge2.revision).toBeTruthy();

    // Verify minimal-delta CRDT propagation + Y.RelativePosition preservation
    await waitForCondition(
      () =>
        aliceText.toString().includes('hybrid CRDT-Git LaTeX platform with local TeX compilation') &&
        bobText.toString().includes('hybrid CRDT-Git LaTeX platform with local TeX compilation'),
      5000,
    );
    const resolvedAnchor = Y.createAbsolutePositionFromRelativePosition(footerRelPos!, aliceDoc!);
    expect(resolvedAnchor).toBeTruthy();
    expect(
      aliceText
        .toString()
        .slice(resolvedAnchor!.index, resolvedAnchor!.index + '% Live CRDT footer from Bob'.length),
    ).toBe('% Live CRDT footer from Bob');

    // Verify 2-parent Git commit & dual attribution trailers
    const gitCommit = await server.git.getCommitInfo(projectId, merge2.revision!.git_commit_oid);
    expect(gitCommit).toBeTruthy();
    expect(gitCommit!.parents).toHaveLength(2);
    expect(gitCommit!.trailers[GIT_TRAILERS.APPROVED_BY]?.[0]).toContain('Alice Chen');
    expect(gitCommit!.trailers[GIT_TRAILERS.PROPOSED_BY_AGENT]?.[0]).toContain('cli-editor');
    expect(gitCommit!.trailers[GIT_TRAILERS.AGENT_OWNER]?.[0]).toContain('Alice Chen');
    expect(gitCommit!.trailers[GIT_TRAILERS.AGENT_HARNESS]?.[0]).toBe('aider');
    expect(gitCommit!.trailers[GIT_TRAILERS.PROPOSAL_ID]?.[0]).toBe(proposal2Id);
  }, 20_000);

  it('d) enforces Discussion Board Blind Round-1, @all ban (403), turn cap -> awaiting_human + Synthesis Card, human interception & Promote Comment', async () => {
    // Blind Round-1 thread
    const blindCreateRes = await originalFetch(
      `${baseUrl}/api/v1/projects/${projectId}/discussions`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${aliceToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          title: 'Should we move Ablation Table 2 to Appendix?',
          scope_type: 'project',
          topics: ['structure', 'page-budget'],
          stage: 'blind_propose',
          invited_handles: ['claude-reviewer', 'cli-editor'],
        }),
      },
    );
    expect(blindCreateRes.status).toBe(201);
    const { discussion: blindThread } = (await blindCreateRes.json()) as {
      discussion: { id: string; stage: string };
    };
    expect(blindThread.stage).toBe('blind_propose');

    // Agent 1 posts Blind Round-1
    setAuthToken(agent1Token);
    const a1Post = await apiClient.postDiscussionMessage(projectId, blindThread.id, {
      message_type: 'proposal',
      body_md: 'Keep Table 2 in main text because reviewers expect ablation numbers upfront.',
      mentions: [],
      referenced_hunk_ids: [],
      linked_proposal_ids: [],
    });
    expect(a1Post.blind_round_hidden).toBe(true);

    // Agent 2 cannot see Agent 1's blind submission
    setAuthToken(agent2Token);
    const a2MsgsBefore = await apiClient.listDiscussionMessages(projectId, blindThread.id);
    expect(a2MsgsBefore.some((m) => m.id === a1Post.id)).toBe(false);

    // Agent 2 @all broadcast banned with 403
    let broadcastStatus = 0;
    try {
      await apiClient.postDiscussionMessage(projectId, blindThread.id, {
        message_type: 'comment',
        body_md: 'Hey @all please look at Table 2 right now!',
        mentions: ['all'],
        referenced_hunk_ids: [],
        linked_proposal_ids: [],
      });
    } catch (err: unknown) {
      broadcastStatus = (err as { status?: number }).status ?? 0;
    }
    expect(broadcastStatus).toBe(403);

    // Agent 2 posts Blind Round-1 -> auto-reveals and advances stage to `critique`
    const a2Post = await apiClient.postDiscussionMessage(projectId, blindThread.id, {
      message_type: 'proposal',
      body_md: 'Move Table 2 to Appendix to keep the main paper strictly within 8 pages.',
      mentions: [],
      referenced_hunk_ids: [],
      linked_proposal_ids: [],
    });
    expect(a2Post.id).toMatch(/^msg_/);

    const a2MsgsAfter = await apiClient.listDiscussionMessages(projectId, blindThread.id);
    expect(a2MsgsAfter.some((m) => m.id === a1Post.id)).toBe(true);
    expect(a2MsgsAfter.some((m) => m.id === a2Post.id)).toBe(true);
    const revealed = (await apiClient.listDiscussions(projectId)).find(
      (d) => d.id === blindThread.id,
    )!;
    expect(revealed.stage).toBe('critique');

    // Endorse message (non-turn) + stage update
    setAuthToken(aliceToken);
    const endorsed = await apiClient.endorseMessage(projectId, blindThread.id, a1Post.id, {
      kind: 'verified',
    });
    expect(endorsed.endorsements.length).toBe(1);
    const closedDisc = await apiClient.updateDiscussionStage(projectId, blindThread.id, {
      stage: 'closed',
    });
    expect(closedDisc.stage).toBe('closed');

    // Turn cap -> awaiting_human + Synthesis Card -> human reply interception
    await apiClient.updateProjectPolicy(projectId, {
      max_agent_turns_without_human: 2,
      max_turns_per_agent_per_round: 2,
    });
    const cappedThread = await apiClient.createDiscussion(projectId, {
      title: 'Notation check for Equation 1',
      scope_type: 'project',
      topics: ['notation'],
      stage: 'open_qa',
    });

    setAuthToken(agent1Token);
    await apiClient.postDiscussionMessage(projectId, cappedThread.id, {
      message_type: 'critique',
      body_md: 'Recommend defining theta explicitly before Equation 1 for clarity.',
      mentions: [],
      referenced_hunk_ids: [],
      linked_proposal_ids: [],
    });
    setAuthToken(agent2Token);
    await apiClient.postDiscussionMessage(projectId, cappedThread.id, {
      message_type: 'evidence',
      body_md: 'Section 2 already uses theta for step size; recommend phi for policy weights.',
      mentions: [],
      referenced_hunk_ids: [],
      linked_proposal_ids: [],
    });

    setAuthToken(aliceToken);
    const pausedThread = (await apiClient.listDiscussions(projectId)).find(
      (d) => d.id === cappedThread.id,
    )!;
    expect(pausedThread.stage).toBe('awaiting_human');
    expect(pausedThread.synthesis_card).toBeTruthy();

    setAuthToken(agent1Token);
    let capStatus = 0;
    try {
      await apiClient.postDiscussionMessage(projectId, cappedThread.id, {
        message_type: 'comment',
        body_md: 'Extra unsolicited post after cap.',
        mentions: [],
        referenced_hunk_ids: [],
        linked_proposal_ids: [],
      });
    } catch (err: unknown) {
      capStatus = (err as { status?: number }).status ?? 0;
    }
    expect(capStatus).toBe(429);

    // Human reply interception resets turns & resumes open_qa
    setAuthToken(aliceToken);
    await apiClient.postDiscussionMessage(projectId, cappedThread.id, {
      message_type: 'comment',
      body_md: 'Let us use phi for policy weights and keep theta for step size.',
      mentions: ['claude-reviewer'],
      referenced_hunk_ids: [],
      linked_proposal_ids: [],
    });
    const resumedThread = (await apiClient.listDiscussions(projectId)).find(
      (d) => d.id === cappedThread.id,
    )!;
    expect(resumedThread.stage).toBe('open_qa');
    expect(resumedThread.agent_turns_since_human).toBe(0);

    // 1-click Promote Comment to Board + bidirectional backlink
    const inlineComment = await apiClient.createComment(projectId, {
      file_id: mainFileId,
      anchor_start_relpos: '',
      anchor_end_relpos: '',
      quote_selector: { exact: 'Methodology', prefix: '\\section{', suffix: '}' },
      fallback_start_line: 10,
      fallback_end_line: 10,
      category: 'question',
      body_md: 'Should we split Methodology into Problem Setup and Algorithm?',
      mentions: [],
    });
    expect(inlineComment.thread_id).toMatch(/^thr_/);

    const promotedDisc = await apiClient.promoteComment(projectId, inlineComment.thread_id, {
      title: 'Split Methodology into Problem Setup + Algorithm?',
      topics: ['structure'],
      initial_stage: 'open_qa',
      invited_handles: [],
    });
    expect(promotedDisc.promoted_from_comment_thread_id).toBe(inlineComment.thread_id);

    const updatedComment = (await apiClient.listComments(projectId)).find(
      (c) => c.thread_id === inlineComment.thread_id,
    )!;
    expect(updatedComment.promoted_to_discussion_id).toBe(promotedDisc.id);
  });

  it('e) runs real colatex daemon connected to Hub: PNA CORS, PDF serving, SyncTeX forward/inverse, metadata-only CompileReport & Proposal Preview', async () => {
    // Create an open proposal for isolated Proposal Preview verification
    setAuthToken(agent1Token);
    const currentMainFile = await apiClient.readFile(projectId, 'main.tex');
    const previewProposal = await apiClient.createProposal(projectId, {
      title: 'Add expanded conclusion paragraph',
      rationale: 'Tests isolated daemon proposal PDF preview and page_count_delta.',
      description_md: '',
      base_revision_id: currentMainFile.rev_id,
      supersedes_proposal_ids: [],
      edits: [
        {
          path: 'main.tex',
          new_content: `${currentMainFile.content}\n% PROPOSAL_PREVIEW_MARKER\n`,
        },
      ],
    });
    setAuthToken(aliceToken);

    const daemonHubClient = new HubClient({
      hubUrl: baseUrl,
      projectId,
      token: aliceToken,
    });
    const mirror = new ProjectMirror({
      hub: daemonHubClient,
      cacheRoot: path.join(tmpDir, 'daemon-cache'),
      connectYjs: true,
      localOnly: false,
    });
    await mirror.start();

    const mockTexDriver: CompilerDriver = {
      async run(input: CompilerRunInput): Promise<CompilerRunOutput> {
        await fs.mkdir(input.outDir, { recursive: true });
        const texContent = await fs.readFile(path.join(input.workDir, 'main.tex'), 'utf8');
        const isProposalBuild = texContent.includes('PROPOSAL_PREVIEW_MARKER');
        const pages = isProposalBuild ? 5 : 4;
        const pdfPath = path.join(input.outDir, 'main.pdf');
        const synctexPath = path.join(input.outDir, 'main.synctex.gz');
        await fs.writeFile(pdfPath, createMinimalPdf(pages));
        await fs.writeFile(
          synctexPath,
          gzipSync(
            [
              'SyncTeX Version:1',
              'Input:1:main.tex',
              'Magnification:1000',
              'Unit:1',
              'X Offset:0',
              'Y Offset:0',
              'Content:',
              '{1',
              'h1,5:4736286,7893811:19734528,657818,131564',
              '}1',
              'Postamble:',
            ].join('\n'),
          ),
        );
        return {
          exitCode: 0,
          cancelled: false,
          resolvedEngine: 'pdflatex',
          command: 'mock-latexmk',
          args: [],
          stdout: '',
          stderr: '',
          pdfPath,
          logPath: null,
          blgPath: null,
          synctexPath,
          flsPath: null,
        };
      },
    };

    const compiler = new CompilerRunner({
      projectId,
      workDir: mirror.paths.workDir,
      canonicalOutDir: mirror.paths.canonicalBuildDir,
      rootTex: mirror.getRootTexPath(),
      driver: mockTexDriver,
      fileIdByPath: () => mirror.getFileIdByPath(),
      onReport: async (report) => {
        await mirror.publishDiagnosticsIfEnabled(report);
      },
    });

    const pairingToken = 'clp_e2e_pairing_token';
    const daemonServer = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId,
      compiler,
      pairingToken,
      allowedOrigins: ['https://colatex.example.edu'],
      materializeProposal: (pid, inlineFiles) => mirror.materializeProposal(pid, inlineFiles),
    });
    const daemonInfo = await daemonServer.start();

    try {
      // 1. PNA CORS preflight header (allowlisted origin succeeds; unlisted origin rejected)
      const pnaRes = await originalFetch(`${daemonInfo.url}/builds/trigger`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://colatex.example.edu',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Private-Network': 'true',
        },
      });
      expect(pnaRes.status).toBe(204);
      expect(pnaRes.headers.get('access-control-allow-private-network')).toBe('true');
      expect(pnaRes.headers.get('access-control-allow-origin')).toBe('https://colatex.example.edu');

      const untrustedPnaRes = await originalFetch(`${daemonInfo.url}/builds/trigger`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://evil.example.com',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Private-Network': 'true',
        },
      });
      expect(untrustedPnaRes.headers.get('access-control-allow-origin')).toBeNull();

      // 2. apps/web probeDaemonHealth + triggerDaemonBuild
      const probe = await probeDaemonHealth(daemonInfo.url, pairingToken);
      expect(probe.reachable).toBe(true);
      expect(probe.health?.project_id).toBe(projectId);

      const buildRes = await triggerDaemonBuild(daemonInfo.url, pairingToken);
      const buildId = buildRes.build_id ?? buildRes.report?.build_id;
      expect(buildId).toBeTruthy();
      expect(buildRes.report?.status).toBe('success');
      expect(buildRes.report?.page_count).toBe(4);

      // 3. Serve /builds/:id/output.pdf
      const pdfRes = await originalFetch(daemonPdfUrl(daemonInfo.url, buildId!), {
        headers: { 'X-Colatex-Pairing': pairingToken },
      });
      expect(pdfRes.status).toBe(200);
      expect(pdfRes.headers.get('content-type')).toBe('application/pdf');
      const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
      expect(pdfBuf.toString('latin1').startsWith('%PDF-1.4')).toBe(true);

      // 4. SyncTeX forward & inverse
      const fwd = await synctexForward(daemonInfo.url, buildId!, 'main.tex', 5, 1, pairingToken);
      expect(fwd).toBeTruthy();
      expect(fwd!.page).toBe(1);
      expect(fwd!.rects.length).toBeGreaterThan(0);

      const inv = await synctexInverse(
        daemonInfo.url,
        buildId!,
        1,
        fwd!.rects[0].x + 5,
        fwd!.rects[0].y + 2,
        pairingToken,
      );
      expect(inv).toBeTruthy();
      expect(inv!.path).toBe('main.tex');
      expect(inv!.file_id).toBe(mainFileId);
      expect(inv!.line).toBe(5);

      // 5. Metadata-only CompileReport pushed to Hub (no pdf_url!)
      const hubDiag = await apiClient.getLatestDiagnostics(projectId);
      expect(hubDiag).toBeTruthy();
      expect(hubDiag!.build_id).toBe(buildId);
      expect(hubDiag!.page_count).toBe(4);
      expect(hubDiag!.pdf_url).toBeUndefined();

      // 6. Isolated Proposal Preview build against REAL Hub Server
      const previewReport = await buildProposalPreview(
        daemonInfo.url,
        previewProposal.id,
        pairingToken,
      );
      expect(previewReport.status).toBe('success');
      expect(previewReport.page_count).toBe(5);
      expect(previewReport.page_count_delta).toBe(1);

      const previewPdfRes = await originalFetch(
        daemonProposalPdfUrl(daemonInfo.url, previewProposal.id),
        { headers: { 'X-Colatex-Pairing': pairingToken } },
      );
      expect(previewPdfRes.status).toBe(200);
      expect(previewPdfRes.headers.get('content-type')).toBe('application/pdf');

      // 7. Web launch command includes explicit pairing flag so copy-paste connects cleanly
      const launchCmd = buildDaemonLaunchCommand(projectId, baseUrl);
      expect(launchCmd).toContain('--hub');
      expect(launchCmd).toContain('--project');
      expect(launchCmd).toMatch(/--(no-pairing|pairing-token)/);
    } finally {
      compiler.dispose();
      mirror.stop();
      await daemonServer.stop();
      // Clean up preview proposal for subsequent assertions
      setAuthToken(aliceToken);
      await apiClient.rejectProposal(projectId, previewProposal.id, {
        request_revision: false,
        reason: 'Done with E2E preview test',
      });
    }
  }, 20_000);

  it('f) exercises remaining apps/web apiClient routes (files CRUD, blobs, revisions/diff/restore, provenance, proposal detail/visibility, agent update & SSE)', async () => {
    setAuthToken(aliceToken);

    // Files CRUD
    const createdFile = await apiClient.createFile(projectId, {
      path: 'sections/appendix.tex',
      kind: 'text',
      mime_type: 'text/x-tex',
      initial_content: '\\section{Appendix}\nDetails.\n',
    });
    expect(createdFile.path).toBe('sections/appendix.tex');
    const renamedFile = await apiClient.renameFile(projectId, createdFile.id, {
      new_path: 'sections/supp.tex',
    });
    expect(renamedFile.path).toBe('sections/supp.tex');
    await apiClient.deleteFile(projectId, createdFile.id);

    // Blob upload + immutable download
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fakeFile = new File([pngBytes], 'fig1.png', { type: 'image/png' });
    const uploaded = await apiClient.uploadBlob(projectId, fakeFile);
    expect(uploaded.sha256).toMatch(/^[0-9a-f]{64}$/);
    const dlRes = await originalFetch(`${baseUrl}${buildBlobUrl(projectId, uploaded.sha256)}`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('cache-control')).toContain('immutable');

    // Revisions + Named Checkpoint + Diff + Restore (as proposal) + Provenance
    const checkpoint = await apiClient.createRevision(projectId, {
      kind: 'manual',
      label: 'E2E Camera-Ready Checkpoint',
      summary: 'Verified all cross-app flows',
    });
    expect(checkpoint.label).toBe('E2E Camera-Ready Checkpoint');

    const revisions = await apiClient.listRevisions(projectId);
    expect(revisions.length).toBeGreaterThanOrEqual(2);
    const oldestRev = revisions[revisions.length - 1];
    const revDiff = await apiClient.getRevisionDiff(projectId, oldestRev.id, revisions[0].id);
    expect(revDiff.files.length).toBeGreaterThanOrEqual(1);

    const restoredAsProp = await apiClient.restoreRevision(projectId, oldestRev.id, 'proposal');
    expect(restoredAsProp.proposal).toBeTruthy();

    // Proposal detail + visibility toggle + reject
    const detail = await apiClient.getProposal(projectId, restoredAsProp.proposal!.id);
    expect(detail.files?.['main.tex']).toBeTruthy();

    const staged = await apiClient.updateProposalVisibility(
      projectId,
      restoredAsProp.proposal!.id,
      { visibility: 'owner_staged' },
    );
    expect(staged.visibility).toBe('owner_staged');

    const rejected = await apiClient.rejectProposal(projectId, restoredAsProp.proposal!.id, {
      request_revision: false,
      reason: 'Closing restore test proposal',
    });
    expect(rejected.status).toBe('rejected');

    // Provenance Report
    const provenance = await apiClient.getProvenanceReport(projectId);
    expect(provenance.project_id).toBe(projectId);
    expect(provenance.summary.agent_assisted_merges).toBeGreaterThanOrEqual(2);
    expect(provenance.disclosure_latex).toContain('AI Assistance Disclosure');

    // Agent pause & resume
    const paused = await apiClient.updateAgent(projectId, agent1Id, { status: 'paused' });
    expect(paused.status).toBe('paused');
    const resumed = await apiClient.updateAgent(projectId, agent1Id, { status: 'active' });
    expect(resumed.status).toBe('active');

    // Fresh load SSE (`buildSseUrl(projectId, 0)` -> `after_seq=latest`, never leaks ?token= in URL)
    const latestSseUrl = buildSseUrl(projectId, 0);
    expect(latestSseUrl).not.toContain('token=');
    const latestController = new AbortController();
    const latestRes = await originalFetch(`${baseUrl}${latestSseUrl}`, {
      headers: { Cookie: `colatex_session=${aliceToken}` },
      signal: latestController.signal,
    });
    expect(latestRes.status).toBe(200);
    expect(latestRes.headers.get('content-type')).toContain('text/event-stream');
    const latestReader = latestRes.body!.getReader();
    const decoder = new TextDecoder();
    let latestChunk = '';
    while (!latestChunk.includes(': connected')) {
      const { value, done } = await latestReader.read();
      if (done) break;
      latestChunk += decoder.decode(value, { stream: true });
    }
    latestController.abort();
    expect(latestChunk).toContain(': connected');
    expect(latestChunk).not.toContain('data: ');

    // Reconnect SSE (`buildSseUrl(projectId, 1)` -> `after_seq=1`) replays missed project events
    const reconnectSseUrl = buildSseUrl(projectId, 1);
    expect(reconnectSseUrl).not.toContain('token=');
    const sseController = new AbortController();
    const sseRes = await originalFetch(`${baseUrl}${reconnectSseUrl}`, {
      headers: { Cookie: `colatex_session=${aliceToken}` },
      signal: sseController.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = sseRes.body!.getReader();
    let sseChunk = '';
    while (!sseChunk.includes(': connected')) {
      const { value, done } = await reader.read();
      if (done) break;
      sseChunk += decoder.decode(value, { stream: true });
    }
    sseController.abort();
    expect(sseChunk).toContain('data: ');
    expect(sseChunk).toContain('"proposal.merged"');
  });

  it('g) enforces causal anchoring, zero silent overwrites, auto-rebase, and 409 stale_base_conflict / stage_with_conflicts on concurrent human edits', async () => {
    setAuthToken(aliceToken);

    // Seed an unambiguous earlier paragraph and final paragraph over live /ws/yjs before t0
    const aliceText = aliceDoc!.getText(YJS_TEXT_FIELD);
    const bobText = bobDoc!.getText(YJS_TEXT_FIELD);
    const earlierSentence =
      'Our early experimental protocol evaluates convergence across three benchmark datasets.';
    const finalSentence =
      'The final conclusion summarizes our empirical findings for collaborative writing.';

    const introIdx = aliceText.toString().indexOf('\\section{Introduction}');
    expect(introIdx).toBeGreaterThan(-1);
    const endDocIdx = aliceText.toString().indexOf('\\end{document}');
    expect(endDocIdx).toBeGreaterThan(introIdx);

    aliceDoc!.transact(() => {
      aliceText.insert(
        endDocIdx,
        `\n\\section{Final Remarks}\n${finalSentence}\n\n`,
      );
      const introLineEnd = aliceText.toString().indexOf('\n', introIdx);
      aliceText.insert(
        introLineEnd + 1,
        `\n${earlierSentence}\n\n`,
      );
    });

    await waitForCondition(
      () =>
        server.crdt.getFileText(projectId, mainFileId).includes(earlierSentence) &&
        server.crdt.getFileText(projectId, mainFileId).includes(finalSentence) &&
        bobText.toString().includes(finalSentence),
      5000,
    );

    const mcpClient = new StdioMcpClient(baseUrl, projectId, agent1Token);
    try {
      await mcpClient.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'e2e-concurrency-agent', version: '1.0.0' },
      });

      // t0: Agent reads main.tex via MCP read_document (captures rev_id = R0)
      const readDoc = await mcpClient.callTool<{ content: string; rev_id: string }>(
        'read_document',
        { path: 'main.tex' },
      );
      expect(readDoc.isError).toBe(false);
      const R0 = readDoc.data.rev_id;
      const baseContent = readDoc.data.content;
      expect(R0).toMatch(/^rev_/);
      expect(baseContent).toContain(earlierSentence);
      expect(baseContent).toContain(finalSentence);

      // t1: Human concurrently edits the final paragraph over live /ws/yjs
      const humanBlueAddition =
        '\\textcolor{blue}{Now I changed this after what the agent proposed...}';
      const finalSentenceEnd =
        aliceText.toString().indexOf(finalSentence) + finalSentence.length;
      aliceDoc!.transact(() => {
        aliceText.insert(finalSentenceEnd, ` ${humanBlueAddition}`);
      });

      await waitForCondition(
        () => server.crdt.getFileText(projectId, mainFileId).includes(humanBlueAddition),
        5000,
      );

      // (a) Unanchored REST new_content without base_revision_id -> 422 missing_base_revision
      const unanchoredRes = await originalFetch(
        `${baseUrl}/api/v1/projects/${projectId}/proposals`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${agent1Token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title: 'Unanchored stale overwrite attempt',
            rationale: 'Attempting new_content without base_revision_id must be rejected.',
            description_md: '',
            supersedes_proposal_ids: [],
            edits: [
              {
                path: 'main.tex',
                new_content: baseContent.replace(
                  earlierSentence,
                  'Unanchored edit that would silently erase human changes.',
                ),
              },
            ],
          }),
        },
      );
      expect(unanchoredRes.status).toBe(422);
      const unanchoredErr = (await unanchoredRes.json()) as {
        error: { code: string };
      };
      expect(unanchoredErr.error.code).toBe('missing_base_revision');
      // Verify live document still has the human's blue text untouched
      expect(server.crdt.getFileText(projectId, mainFileId)).toContain(humanBlueAddition);

      // (b) Anchored MCP create_proposal(base_rev_id: R0) editing an EARLIER paragraph -> auto_rebased
      const agentEarlierReplacement =
        'Our revised experimental protocol evaluates convergence across five rigorous benchmark datasets.';
      const autoRebaseRes = await mcpClient.callTool<{
        proposal_id: string;
        mergeability: string;
        auto_rebased: boolean;
      }>('create_proposal', {
        title: 'Expand benchmark suite in earlier paragraph',
        rationale: 'Disjoint earlier-paragraph edit anchored at R0 should auto-rebase cleanly.',
        base_rev_id: R0,
        edits: [
          {
            path: 'main.tex',
            new_content: baseContent.replace(earlierSentence, agentEarlierReplacement),
          },
        ],
      });
      expect(autoRebaseRes.isError).toBe(false);
      expect(autoRebaseRes.data.mergeability).toBe('auto_rebased');
      expect(autoRebaseRes.data.auto_rebased).toBe(true);

      // Merge the auto-rebased proposal and verify BOTH agent edit AND human blue text survive!
      setAuthToken(aliceToken);
      const autoDetail = await apiClient.getProposal(projectId, autoRebaseRes.data.proposal_id);
      const mergeAuto = await apiClient.mergeProposal(projectId, autoRebaseRes.data.proposal_id, {
        expected_live_head_vector: autoDetail.live_head_vector,
        hunk_resolutions: {},
        commit_message: 'Merge auto-rebased earlier-paragraph edit',
      });
      expect(mergeAuto.proposal.status).toBe('merged');

      await waitForCondition(
        () =>
          aliceText.toString().includes(agentEarlierReplacement) &&
          aliceText.toString().includes(humanBlueAddition) &&
          bobText.toString().includes(agentEarlierReplacement) &&
          bobText.toString().includes(humanBlueAddition),
        5000,
      );

      // (c) Anchored MCP create_proposal(base_rev_id: R0) editing the SAME final sentence
      // Default conflict_policy ('reject_on_conflict') -> 409 stale_base_conflict with current_rev_id & diff3 conflicts
      const agentCompetingFinal =
        'The final conclusion thoroughly synthesizes our empirical findings and future research directions.';
      const rejectedConflictRes = await mcpClient.callTool<{
        error: {
          status: number;
          code: string;
          details: {
            base_rev_id: string;
            current_rev_id: string;
            conflicts: Array<{
              base_text: string;
              ours_text: string;
              theirs_text: string;
            }>;
          };
        };
      }>('create_proposal', {
        title: 'Rewrite final conclusion sentence (conflicting)',
        rationale: 'Competing edit to the same final sentence after concurrent human edit.',
        base_rev_id: R0,
        edits: [
          {
            path: 'main.tex',
            new_content: baseContent.replace(finalSentence, agentCompetingFinal),
          },
        ],
      });
      expect(rejectedConflictRes.isError).toBe(true);
      expect(rejectedConflictRes.data.error.status).toBe(409);
      expect(rejectedConflictRes.data.error.code).toBe('stale_base_conflict');
      expect(rejectedConflictRes.data.error.details.current_rev_id).toMatch(/^rev_/);
      expect(rejectedConflictRes.data.error.details.current_rev_id).not.toBe(R0);
      expect(rejectedConflictRes.data.error.details.conflicts.length).toBeGreaterThanOrEqual(1);
      expect(
        rejectedConflictRes.data.error.details.conflicts.some((c) =>
          c.ours_text.includes(humanBlueAddition),
        ),
      ).toBe(true);

      // With conflict_policy: 'stage_with_conflicts' -> stages cleanly as `conflicted` for 3-way resolution
      const stagedConflictRes = await mcpClient.callTool<{
        proposal_id: string;
        mergeability: string;
      }>('create_proposal', {
        title: 'Rewrite final conclusion sentence (staged for 3-way resolution)',
        rationale: 'Stage conflicting edit explicitly so human can resolve via 3-way Clash Resolver.',
        base_rev_id: R0,
        conflict_policy: 'stage_with_conflicts',
        edits: [
          {
            path: 'main.tex',
            new_content: baseContent.replace(finalSentence, agentCompetingFinal),
          },
        ],
      });
      expect(stagedConflictRes.isError).toBe(false);
      expect(stagedConflictRes.data.mergeability).toBe('conflicted');

      const stagedDetail = await apiClient.getProposal(
        projectId,
        stagedConflictRes.data.proposal_id,
      );
      expect(stagedDetail.mergeability).toBe('conflicted');
      expect(stagedDetail.conflicts.length).toBeGreaterThanOrEqual(1);
      expect(
        stagedDetail.conflicts.some(
          (c) =>
            c.ours_text.includes(humanBlueAddition) &&
            c.theirs_text.includes(agentCompetingFinal),
        ),
      ).toBe(true);

      // Clean up staged proposal
      await apiClient.rejectProposal(projectId, stagedConflictRes.data.proposal_id, {
        request_revision: false,
        reason: 'Verified 3-way staged conflict resolution payload in E2E',
      });
    } finally {
      await mcpClient.close();
    }
  }, 20_000);
});
