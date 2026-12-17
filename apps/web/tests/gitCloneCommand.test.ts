import { describe, expect, it } from 'vitest';
import { buildGitCloneCommand } from '../src/components/ConnectAgentModal';

describe('buildGitCloneCommand', () => {
  it('injects colatex:<token>@ into HTTP origins including explicit ports', () => {
    expect(
      buildGitCloneCommand('http://127.0.0.1:8443', 'prj_abc123', 'colatex_agt_secret'),
    ).toBe("git clone 'http://colatex:colatex_agt_secret@127.0.0.1:8443/git/prj_abc123.git'");

    expect(
      buildGitCloneCommand('http://192.168.1.42:8443/', 'prj_lan', 'tok_42'),
    ).toBe("git clone 'http://colatex:tok_42@192.168.1.42:8443/git/prj_lan.git'");
  });

  it('injects colatex:<token>@ into HTTPS origins (e.g. Cloudflare Tunnel / reverse proxy)', () => {
    expect(
      buildGitCloneCommand(
        'https://paper-hub.trycloudflare.com',
        'prj_wan_99',
        'colatex_agt_wan_token',
      ),
    ).toBe(
      "git clone 'https://colatex:colatex_agt_wan_token@paper-hub.trycloudflare.com/git/prj_wan_99.git'",
    );

    expect(
      buildGitCloneCommand(
        'https://colatex.lab.edu:9443/subpath/',
        'prj_lab',
        'colatex_agt_<MINT_TOKEN_ABOVE>',
      ),
    ).toBe(
      "git clone 'https://colatex:colatex_agt_%3CMINT_TOKEN_ABOVE%3E@colatex.lab.edu:9443/git/prj_lab.git'",
    );
  });
});
