import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AGENTS_MD_STORAGE_KEY,
  STARTER_AGENTS_MD_TEMPLATE,
  clearSavedDefaultAgentsMd,
  readSavedDefaultAgentsMd,
  writeSavedDefaultAgentsMd,
} from '../src/components/AgentsMdModal';
import {
  buildAntigravityMcpCommand,
  buildClaudeCodeMcpCommand,
  buildCodexMcpCommand,
  getHarnessMcpCliConfig,
} from '../src/components/ConnectAgentModal';

function createMemoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
}

describe('AGENTS.md Templates, Personal Default Storage & Claude MCP Reconnect Command', () => {
  it('provides a complete academic LaTeX starter AGENTS.md template', () => {
    expect(STARTER_AGENTS_MD_TEMPLATE).toContain('# AGENTS.md');
    expect(STARTER_AGENTS_MD_TEMPLATE).toContain('Notation & Math Conventions');
    expect(STARTER_AGENTS_MD_TEMPLATE).toContain('Citation & Claim Discipline');
    expect(STARTER_AGENTS_MD_TEMPLATE).toContain('Proposal Hygiene');
    expect(STARTER_AGENTS_MD_TEMPLATE).toContain('Protected Sections');
  });

  it('persists, reads, updates, and clears personal default AGENTS.md under colatex_default_agents_md_v1', () => {
    const storage = createMemoryStorage();
    expect(DEFAULT_AGENTS_MD_STORAGE_KEY).toBe('colatex_default_agents_md_v1');
    expect(readSavedDefaultAgentsMd(storage)).toBeNull();

    const customRules = '# Lab Rules\n- Always use NeurIPS notation.\n';
    writeSavedDefaultAgentsMd(customRules, storage);
    expect(storage.getItem(DEFAULT_AGENTS_MD_STORAGE_KEY)).toBe(customRules);
    expect(readSavedDefaultAgentsMd(storage)).toBe(customRules);

    // Writing whitespace-only removes the stored default cleanly
    writeSavedDefaultAgentsMd('   \n  ', storage);
    expect(readSavedDefaultAgentsMd(storage)).toBeNull();

    writeSavedDefaultAgentsMd(customRules, storage);
    clearSavedDefaultAgentsMd(storage);
    expect(readSavedDefaultAgentsMd(storage)).toBeNull();
  });

  it('builds idempotent Claude Code MCP reconnect command that removes stale colatex entries first', () => {
    const cmd = buildClaudeCodeMcpCommand(
      'https://warm-sky-123.trycloudflare.com',
      'prj_abc123',
      'colatex_agt_secret',
    );
    expect(cmd).toBe(
      "claude mcp remove colatex 2>/dev/null || true; claude mcp add --transport http colatex 'https://warm-sky-123.trycloudflare.com/mcp?project=prj_abc123' --header 'Authorization: Bearer colatex_agt_secret'",
    );
  });

  it('builds harness-aware Antigravity (agy) and Codex CLI MCP commands with exact flag placement', () => {
    const origin = 'https://warm-sky-123.trycloudflare.com';
    const projectId = 'prj_abc123';
    const token = 'colatex_agt_secret';

    const agyCmd = buildAntigravityMcpCommand(origin, projectId, token);
    expect(agyCmd).toBe(
      "agy mcp add --type http --header 'Authorization: Bearer colatex_agt_secret' colatex 'https://warm-sky-123.trycloudflare.com/mcp?project=prj_abc123'",
    );
    expect(agyCmd).not.toContain('--transport');
    expect(agyCmd.indexOf('--type http')).toBeLessThan(agyCmd.indexOf(' colatex '));
    expect(agyCmd.indexOf('--header')).toBeLessThan(agyCmd.indexOf(' colatex '));
    expect(agyCmd.indexOf(' colatex ')).toBeLessThan(agyCmd.indexOf(origin));

    const codexCmd = buildCodexMcpCommand(origin, projectId, token);
    expect(codexCmd).toBe(
      "export COLATEX_AGENT_TOKEN='colatex_agt_secret'; codex mcp remove colatex 2>/dev/null || true; codex mcp add colatex --url 'https://warm-sky-123.trycloudflare.com/mcp?project=prj_abc123' --bearer-token-env-var COLATEX_AGENT_TOKEN",
    );

    const agyCfg = getHarnessMcpCliConfig('antigravity', origin, projectId, token);
    expect(agyCfg.id).toBe('antigravity');
    expect(agyCfg.label).toBe('Antigravity (agy) 1-Line CLI Setup');
    expect(agyCfg.command).toBe(agyCmd);

    const agyAliasCfg = getHarnessMcpCliConfig('agy', origin, projectId, token);
    expect(agyAliasCfg.id).toBe('antigravity');

    const codexCfg = getHarnessMcpCliConfig('codex', origin, projectId, token);
    expect(codexCfg.id).toBe('codex');
    expect(codexCfg.label).toBe('Codex CLI 1-Line Setup');
    expect(codexCfg.command).toBe(codexCmd);

    const claudeCfg = getHarnessMcpCliConfig('claude-code', origin, projectId, token);
    expect(claudeCfg.id).toBe('claude-code');
    expect(claudeCfg.label).toBe('Claude Code 1-Line CLI Setup');
    expect(claudeCfg.command).toBe(buildClaudeCodeMcpCommand(origin, projectId, token));

    // Unknown harness defaults cleanly to Claude Code
    const fallbackCfg = getHarnessMcpCliConfig('custom', origin, projectId, token);
    expect(fallbackCfg.id).toBe('claude-code');
  });
});
