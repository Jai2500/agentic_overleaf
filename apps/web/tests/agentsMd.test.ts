import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AGENTS_MD_STORAGE_KEY,
  STARTER_AGENTS_MD_TEMPLATE,
  clearSavedDefaultAgentsMd,
  readSavedDefaultAgentsMd,
  writeSavedDefaultAgentsMd,
} from '../src/components/AgentsMdModal';
import { buildClaudeCodeMcpCommand } from '../src/components/ConnectAgentModal';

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
      'claude mcp remove colatex 2>/dev/null || true; claude mcp add --transport http colatex "https://warm-sky-123.trycloudflare.com/mcp?project=prj_abc123" --header "Authorization: Bearer colatex_agt_secret"',
    );
  });
});
