import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { fileDocKey } from '@colatex/shared';
import { YJS_TEXT_FIELD, YJS_TRACK_CHANGES_FIELD } from '../src/crdt/hocuspocus.js';
import { apiJson, startTestServer, type TestHarness } from './helpers.js';

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: {
    tools?: Array<{ name: string }>;
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    serverInfo?: { name: string };
  };
  error?: { code: number; message: string };
}

describe('MCP Streamable HTTP Gateway (/mcp)', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await startTestServer();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  async function mcpCall(
    projectId: string,
    token: string,
    method: string,
    params: Record<string, unknown> = {},
    id = 1,
  ): Promise<{ status: number; body: JsonRpcResponse }> {
    const res = await fetch(`${harness.baseUrl}/mcp?project=${encodeURIComponent(projectId)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      }),
    });
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text) as JsonRpcResponse };
  }

  function parseToolJson<T = Record<string, unknown>>(resp: JsonRpcResponse): T {
    const raw = resp.result?.content?.[0]?.text ?? '{}';
    return JSON.parse(raw) as T;
  }

  it('registers all 15 MCP tools and executes end-to-end tool calls through the Unified Middleware & Domain Kernel', async () => {
    // 1. Setup human, project, proposer agent, and observer agent
    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice', display_name: 'Alice Chen' } },
    );
    const proj = await apiJson<{ project: { id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'MCP Test Paper', template: 'neurips' } },
    );
    const pid = proj.data.project.id;

    const proposer = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          handle: 'mcp-proposer',
          display_name: 'MCP Proposer',
          capability: 'proposer',
          harness_hint: 'claude-code',
        },
      },
    );
    const observer = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          handle: 'mcp-observer',
          display_name: 'MCP Observer',
          capability: 'observer',
        },
      },
    );
    const propToken = proposer.data.agent_token;
    const obsToken = observer.data.agent_token;

    // 2. MCP initialize & tools/list
    const initRes = await mcpCall(pid, propToken, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'vitest-mcp-client', version: '1.0.0' },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.body.result?.serverInfo?.name).toBe('colatex-hub');

    const toolsRes = await mcpCall(pid, propToken, 'tools/list', {}, 2);
    expect(toolsRes.status).toBe(200);
    const toolNames = (toolsRes.body.result?.tools ?? []).map((t) => t.name).sort();
    expect(toolNames).toEqual(
      [
        'check_conflicts',
        'comment_on_range',
        'compare_proposals',
        'compile_proposal',
        'create_asset_upload_url',
        'create_proposal',
        'endorse_message',
        'get_compiled_pdf_link',
        'list_comments',
        'list_discussions',
        'list_files',
        'list_proposals',
        'list_sections',
        'list_track_changes',
        'post_discussion',
        'promote_comment_to_discussion',
        'read_compile_diagnostics',
        'read_document',
        'read_proposal_files',
        'search_document',
        'update_proposal',
        'upload_proposed_asset',
      ].sort(),
    );

    // 3. list_files, read_document, list_sections
    const filesCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'list_files',
      arguments: {},
    });
    const filesPayload = parseToolJson<{ files: Array<{ path: string }> }>(filesCall.body);
    expect(filesPayload.files.map((f) => f.path).sort()).toEqual(['main.tex', 'refs.bib']);

    const readCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'read_document',
      arguments: { path: 'main.tex', include_line_numbers: true },
    });
    const readPayload = parseToolJson<{ rev_id: string; content: string; content_trust: string }>(
      readCall.body,
    );
    expect(readPayload.content).toContain('1: \\documentclass{article}');
    expect(readPayload.content_trust).toBe('untrusted_document_or_peer');

    const sectionsCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'list_sections',
      arguments: {},
    });
    const sectionsPayload = parseToolJson<{ sections: Array<{ title: string }> }>(sectionsCall.body);
    expect(sectionsPayload.sections.map((s) => s.title)).toContain('Methodology');

    // 4. create_proposal -> update_proposal -> list_proposals -> read_proposal_files -> check_conflicts -> compare_proposals
    const rawDocCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'read_document',
      arguments: { path: 'main.tex' },
    });
    const rawMain = parseToolJson<{ content: string; rev_id: string }>(rawDocCall.body);

    const createPropCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'create_proposal',
      arguments: {
        title: 'Expand abstract via MCP',
        rationale: 'Adds clear summary of contributions for NeurIPS reviewers.',
        base_rev_id: rawMain.rev_id,
        edits: [
          {
            path: 'main.tex',
            new_content: rawMain.content.replace(
              'We present a collaborative research manuscript prepared with CoLaTeX.',
              'We present CoLaTeX, a collaborative research environment for humans and AI agents.',
            ),
          },
        ],
      },
    });
    expect(createPropCall.body.result?.isError).not.toBe(true);
    const createdProp = parseToolJson<{ proposal_id: string; git_ref: string; revision_number: number }>(
      createPropCall.body,
    );
    expect(createdProp.git_ref).toBe(`refs/proposals/${createdProp.proposal_id}`);
    expect(createdProp.revision_number).toBe(1);

    const updatePropCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'update_proposal',
      arguments: {
        proposal_id: createdProp.proposal_id,
        rationale_append: 'Clarified experimental scope too.',
        edits: [
          {
            path: 'main.tex',
            new_content: rawMain.content.replace(
              'Experimental evaluation and ablations will be reported here.',
              'We evaluate convergence speed and merge conflict accuracy across 3 benchmarks.',
            ),
          },
        ],
      },
    });
    const updatedProp = parseToolJson<{ revision_number: number }>(updatePropCall.body);
    expect(updatedProp.revision_number).toBe(2);

    const listPropsCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'list_proposals',
      arguments: { status: 'open' },
    });
    expect(
      parseToolJson<{ proposals: Array<{ id: string }> }>(listPropsCall.body).proposals.map(
        (p) => p.id,
      ),
    ).toContain(createdProp.proposal_id);

    const readPropFilesCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'read_proposal_files',
      arguments: { proposal_id: createdProp.proposal_id },
    });
    const propFiles = parseToolJson<{ files: Record<string, { proposed: string }> }>(
      readPropFilesCall.body,
    );
    expect(propFiles.files['main.tex'].proposed).toContain('3 benchmarks');

    const checkConfCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'check_conflicts',
      arguments: { proposal_id: createdProp.proposal_id },
    });
    expect(parseToolJson<{ clean_auto_rebase: boolean }>(checkConfCall.body).clean_auto_rebase).toBe(
      true,
    );

    const compareCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'compare_proposals',
      arguments: { proposal_ids: [createdProp.proposal_id] },
    });
    expect(parseToolJson<{ side_by_side_hunks: unknown[] }>(compareCall.body).side_by_side_hunks.length).toBeGreaterThan(0);

    // 5. comment_on_range -> promote_comment_to_discussion -> list_discussions -> post_discussion -> endorse_message
    const cmtCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'comment_on_range',
      arguments: {
        path: 'main.tex',
        quote: 'Modern transformer architectures',
        body: 'Should we cite more recent 2024-2026 transformer variants as well?',
        category: 'citation',
      },
    });
    const cmtPayload = parseToolJson<{ thread_id: string }>(cmtCall.body);
    expect(cmtPayload.thread_id).toMatch(/^thr_/);

    // list_comments (observer+): returns created comment thread and filters by status / file_path
    const listCmtAll = await mcpCall(pid, obsToken, 'tools/call', {
      name: 'list_comments',
      arguments: {},
    });
    expect(listCmtAll.body.result?.isError).not.toBe(true);
    const allCmtPayload = parseToolJson<{
      threads: Array<{ thread_id: string; file_path?: string; status: string }>;
      content_trust: string;
    }>(listCmtAll.body);
    expect(allCmtPayload.content_trust).toBe('untrusted_document_or_peer');
    expect(allCmtPayload.threads.map((t) => t.thread_id)).toContain(cmtPayload.thread_id);

    const listCmtFiltered = await mcpCall(pid, obsToken, 'tools/call', {
      name: 'list_comments',
      arguments: { status: 'open', file_path: 'main.tex' },
    });
    expect(
      parseToolJson<{ threads: Array<{ thread_id: string }> }>(listCmtFiltered.body).threads.map(
        (t) => t.thread_id,
      ),
    ).toContain(cmtPayload.thread_id);

    const listCmtOtherFile = await mcpCall(pid, obsToken, 'tools/call', {
      name: 'list_comments',
      arguments: { file_path: 'refs.bib' },
    });
    expect(
      parseToolJson<{ threads: Array<{ thread_id: string }> }>(listCmtOtherFile.body).threads,
    ).toHaveLength(0);

    const listCmtResolved = await mcpCall(pid, obsToken, 'tools/call', {
      name: 'list_comments',
      arguments: { status: 'resolved' },
    });
    expect(
      parseToolJson<{ threads: Array<{ thread_id: string }> }>(listCmtResolved.body).threads,
    ).toHaveLength(0);

    const promoteCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'promote_comment_to_discussion',
      arguments: {
        comment_thread_id: cmtPayload.thread_id,
        title: 'Related work citation coverage',
      },
    });
    const promotedPayload = parseToolJson<{ discussion_thread_id: string }>(promoteCall.body);
    expect(promotedPayload.discussion_thread_id).toMatch(/^dsc_/);

    const postDiscCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'post_discussion',
      arguments: {
        thread_id: promotedPayload.discussion_thread_id,
        message_type: 'evidence',
        body: 'Added references covering long-context architectures and collaborative editing.',
      },
    });
    const postedDisc = parseToolJson<{ message_id: string }>(postDiscCall.body);
    expect(postedDisc.message_id).toMatch(/^msg_/);

    const endorseCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'endorse_message',
      arguments: {
        thread_id: promotedPayload.discussion_thread_id,
        message_id: postedDisc.message_id,
        kind: 'verified',
      },
    });
    expect(
      parseToolJson<{ endorsements: Array<{ kind: string }> }>(endorseCall.body).endorsements[0].kind,
    ).toBe('verified');

    const listDiscCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'list_discussions',
      arguments: { thread_id: promotedPayload.discussion_thread_id },
    });
    expect(
      parseToolJson<{ messages: Array<{ id: string }> }>(listDiscCall.body).messages.length,
    ).toBeGreaterThanOrEqual(2);

    // 6. read_compile_diagnostics
    const diagCall = await mcpCall(pid, propToken, 'tools/call', {
      name: 'read_compile_diagnostics',
      arguments: {},
    });
    expect(diagCall.body.result?.isError).not.toBe(true);

    // 6b. list_track_changes via REST & MCP (resolving real Y.Map('trackChanges') record)
    const manifestRes = await apiJson<{ files: Array<{ id: string; path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: alice.data.token },
    );
    const mainFile = manifestRes.data.files.find((f) => f.path === 'main.tex')!;
    const targetPhrase = 'Modern transformer architectures';
    const docKey = fileDocKey(pid, mainFile.id);
    const nowIso = new Date().toISOString();

    harness.server.crdt.withDoc(
      docKey,
      (doc) => {
        const ytext = doc.getText(YJS_TEXT_FIELD);
        const content = ytext.toString();
        const fromOffset = content.indexOf(targetPhrase);
        expect(fromOffset).toBeGreaterThan(0);
        const toOffset = fromOffset + targetPhrase.length;

        const fromRel = Y.createRelativePositionFromTypeIndex(ytext, fromOffset);
        const toRel = Y.createRelativePositionFromTypeIndex(ytext, toOffset);
        const trackMap = doc.getMap(YJS_TRACK_CHANGES_FIELD);
        trackMap.set('tc_demo_1', {
          id: 'tc_demo_1',
          kind: 'replace',
          fileId: mainFile.id,
          filePath: 'main.tex',
          fromRelPosJson: JSON.stringify(Y.relativePositionToJSON(fromRel)),
          toRelPosJson: JSON.stringify(Y.relativePositionToJSON(toRel)),
          deletedText: targetPhrase,
          insertedText: 'State-of-the-art neural architectures',
          authorPrincipalId: alice.data.principal.id,
          authorName: 'Alice Chen',
          authorColor: '#2563eb',
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      },
      true,
    );

    // Verify REST GET /api/v1/projects/:id/track-changes
    const restTc = await apiJson<{
      track_changes: Array<{
        id: string;
        kind: string;
        file_id: string;
        file_path: string;
        line: number;
        from: number;
        to: number;
        deleted_text: string;
        inserted_text: string;
        author_principal_id: string;
        author_name: string;
        author_color: string;
        context_excerpt: string;
      }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/track-changes`, { token: obsToken });
    expect(restTc.status).toBe(200);
    expect(restTc.data.track_changes).toHaveLength(1);
    const tc = restTc.data.track_changes[0];
    expect(tc.id).toBe('tc_demo_1');
    expect(tc.kind).toBe('replace');
    expect(tc.file_id).toBe(mainFile.id);
    expect(tc.file_path).toBe('main.tex');
    expect(tc.line).toBeGreaterThan(1);
    expect(tc.to - tc.from).toBe(targetPhrase.length);
    expect(tc.deleted_text).toBe(targetPhrase);
    expect(tc.inserted_text).toBe('State-of-the-art neural architectures');
    expect(tc.author_principal_id).toBe(alice.data.principal.id);
    expect(tc.author_name).toBe('Alice Chen');
    expect(tc.author_color).toBe('#2563eb');
    expect(tc.context_excerpt).toContain(targetPhrase);

    // Verify REST ?file_path= filter
    const restTcFilteredEmpty = await apiJson<{ track_changes: unknown[] }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/track-changes?file_path=refs.bib`,
      { token: obsToken },
    );
    expect(restTcFilteredEmpty.status).toBe(200);
    expect(restTcFilteredEmpty.data.track_changes).toHaveLength(0);

    // Verify MCP list_track_changes (observer+)
    const mcpTcCall = await mcpCall(pid, obsToken, 'tools/call', {
      name: 'list_track_changes',
      arguments: { file_path: 'main.tex' },
    });
    expect(mcpTcCall.body.result?.isError).not.toBe(true);
    const mcpTcPayload = parseToolJson<{
      track_changes: Array<{
        id: string;
        line: number;
        deleted_text: string;
        inserted_text: string;
        author_name: string;
      }>;
      content_trust: string;
    }>(mcpTcCall.body);
    expect(mcpTcPayload.content_trust).toBe('untrusted_document_or_peer');
    expect(mcpTcPayload.track_changes).toHaveLength(1);
    expect(mcpTcPayload.track_changes[0].id).toBe('tc_demo_1');
    expect(mcpTcPayload.track_changes[0].line).toBe(tc.line);
    expect(mcpTcPayload.track_changes[0].deleted_text).toBe(targetPhrase);
    expect(mcpTcPayload.track_changes[0].inserted_text).toBe(
      'State-of-the-art neural architectures',
    );
    expect(mcpTcPayload.track_changes[0].author_name).toBe('Alice Chen');

    // 7. Verify Unified Middleware Guardrails apply identically over MCP!
    // Observer agent denied create_proposal (403)
    const obsDenied = await mcpCall(pid, obsToken, 'tools/call', {
      name: 'create_proposal',
      arguments: {
        title: 'Observer attempt',
        rationale: 'Should be blocked by RBAC',
        base_rev_id: harness.server.sqlite.getProjectById(pid)!.head_revision_id!,
        edits: [{ path: 'main.tex', new_content: 'nope' }],
      },
    });
    expect(obsDenied.body.result?.isError).toBe(true);
    expect(parseToolJson<{ error: { code: string } }>(obsDenied.body).error.code).toBe(
      'insufficient_capability',
    );

    // Agent @all broadcast denied over MCP (403)
    const mcpBroadcast = await mcpCall(pid, propToken, 'tools/call', {
      name: 'post_discussion',
      arguments: {
        thread_id: promotedPayload.discussion_thread_id,
        message_type: 'comment',
        body: 'Ping @all on MCP!',
      },
    });
    expect(mcpBroadcast.body.result?.isError).toBe(true);
    expect(parseToolJson<{ error: { code: string } }>(mcpBroadcast.body).error.code).toBe(
      'agent_broadcast_forbidden',
    );

    // Unauthenticated /mcp rejected with 401
    const unauth = await fetch(`${harness.baseUrl}/mcp?project=${encodeURIComponent(pid)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
    });
    expect(unauth.status).toBe(401);
  });
});
