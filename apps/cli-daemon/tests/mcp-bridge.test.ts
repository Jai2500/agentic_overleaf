import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createCliProgram } from '../src/cli.js';
import { McpStdioBridge } from '../src/mcp-bridge/stdio.js';

describe('MCP stdio <-> Streamable HTTP bridge & CLI check-env', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('forwards JSON-RPC requests, preserves Mcp-Session-Id, handles SSE + 202 + errors, and sends DELETE on close', async () => {
    const receivedHeaders: Array<http.IncomingHttpHeaders> = [];
    const receivedUrls: string[] = [];
    let deleteCalled = false;

    const mockMcpServer = http.createServer(async (req, res) => {
      receivedHeaders.push(req.headers);
      receivedUrls.push(req.url ?? '');

      if (req.method === 'DELETE') {
        deleteCalled = req.headers['mcp-session-id'] === 'sess_mcp_01';
        res.writeHead(204);
        res.end();
        return;
      }

      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number;
        method?: string;
      };

      if (msg.method === 'initialize') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': 'sess_mcp_01',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2025-03-26', serverInfo: { name: 'colatex-hub' } },
          }),
        );
        return;
      }

      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }

      if (msg.method === 'tools/call') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        });
        res.write(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 50 } })}\n\n`,
        );
        res.write(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'Proposal created' }] } })}\n\n`,
        );
        res.end();
        return;
      }

      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Internal failure');
    });

    await new Promise<void>((resolve) => mockMcpServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => mockMcpServer.close(() => resolve())));
    const port = (mockMcpServer.address() as AddressInfo).port;

    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks: string[] = [];
    output.on('data', (c) => outChunks.push(c.toString('utf8')));

    const bridge = new McpStdioBridge({
      hubUrl: `http://127.0.0.1:${port}`,
      projectId: 'prj_mcp',
      token: 'colatex_agt_mcp_secret',
      input,
      output,
    });

    const done = bridge.start();

    // 1. Initialize (JSON response + assigns Mcp-Session-Id)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    // Wait briefly so sessionId is captured before next request
    await new Promise((r) => setTimeout(r, 40));

    // 2. Notification (202 Accepted -> emits nothing)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    await new Promise((r) => setTimeout(r, 20));

    // 3. Tool call (SSE stream with progress + result)
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_proposal' } })}\n`,
    );
    await new Promise((r) => setTimeout(r, 40));

    // 4. Server 500 error -> structured JSON-RPC error
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'broken/op' })}\n`);
    // 5. Malformed JSON -> -32700 parse error
    input.write('{not valid json\n');

    input.end();
    await done;

    const lines = outChunks
      .join('')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    expect(receivedUrls[0]).toBe('/mcp?project=prj_mcp');
    expect(receivedHeaders[0].authorization).toBe('Bearer colatex_agt_mcp_secret');
    // Subsequent requests carry Mcp-Session-Id returned by initialize
    expect(receivedHeaders[1]['mcp-session-id']).toBe('sess_mcp_01');
    expect(receivedHeaders[2]['mcp-session-id']).toBe('sess_mcp_01');
    expect(deleteCalled).toBe(true);

    expect(lines.find((m) => m.id === 1)?.result).toEqual({
      protocolVersion: '2025-03-26',
      serverInfo: { name: 'colatex-hub' },
    });
    expect(lines.some((m) => m.method === 'notifications/progress')).toBe(true);
    expect(lines.find((m) => m.id === 2)?.result).toEqual({
      content: [{ type: 'text', text: 'Proposal created' }],
    });
    expect((lines.find((m) => m.id === 3)?.error as { code: number }).code).toBe(-32000);
    expect((lines.find((m) => m.id === null)?.error as { code: number }).code).toBe(-32700);
  });

  it('executes `colatex check-env --json` via Commander CLI', async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const chunks: string[] = [];
    stdout.on('data', (c) => chunks.push(c.toString('utf8')));

    const program = createCliProgram({ stdout, stderr });
    await program.parseAsync(['node', 'colatex', 'check-env', '--json']);

    const parsed = JSON.parse(chunks.join('')) as {
      tools: Record<string, { available: boolean }>;
      recommendedEngine: string;
    };
    expect(parsed.tools).toHaveProperty('latexmk');
    expect(parsed.tools).toHaveProperty('pdflatex');
    expect(parsed.tools).toHaveProperty('tectonic');
    expect(parsed.tools).toHaveProperty('git');
    expect(typeof parsed.recommendedEngine).toBe('string');
  });

  it('executes `colatex status --json` and reports daemon offline gracefully', async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const chunks: string[] = [];
    stdout.on('data', (c) => chunks.push(c.toString('utf8')));

    const program = createCliProgram({ stdout, stderr });
    await program.parseAsync(['node', 'colatex', 'status', '--port', '49991', '--json']);

    const parsed = JSON.parse(chunks.join('')) as {
      daemon_running: boolean;
      environment: { tools: Record<string, unknown> };
    };
    expect(parsed.daemon_running).toBe(false);
    expect(parsed.environment.tools).toHaveProperty('git');
  });
});
