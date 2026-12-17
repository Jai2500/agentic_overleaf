import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Proposal } from '@colatex/shared';
import {
  LinkedMarkdownMessage,
  LinkedMessageText,
  MAX_INLINE_LINE_LEN,
  MAX_MD_BLOCKS,
  MAX_MD_LINES,
  MAX_MD_TOTAL_CHARS,
  parseInlineMarkdown,
  parseMarkdownBlocks,
  sanitizeMarkdownLinkUrl,
} from '../src/components/LinkedMessageText';

function makeProposal(overrides: Partial<Proposal> & { id: string }): Proposal {
  return {
    project_id: 'prj_1',
    author_principal_id: 'usr_bob',
    owner_user_id: 'usr_bob',
    title: 'Tighten Theorem 1 proof',
    rationale: 'Clarity',
    description_md: '',
    status: 'open',
    visibility: 'team_visible',
    mergeability: 'clean',
    base_revision_id: 'rev_1',
    base_commit_oid: '0'.repeat(40),
    head_commit_oid: '1'.repeat(40),
    evaluated_against_head_oid: null,
    git_ref: `refs/proposals/${overrides.id}`,
    revision_number: 2,
    files_touched: ['main.tex'],
    proposed_assets: [],
    supersedes_proposal_ids: [],
    superseded_by_proposal_id: null,
    merged_revision_id: null,
    merged_by_principal_id: null,
    verification_badges: {
      compile_status: 'unchecked',
      ref_integrity: 'ok',
      novel_claim_flags: [],
      page_delta: null,
    },
    created_at: '2026-12-17T00:00:00.000Z',
    updated_at: '2026-12-17T00:00:00.000Z',
    ...overrides,
  };
}

const sampleProposal = makeProposal({
  id: 'prp_01a28252-df0b-7739-82ec-c6184bcd76ea',
  title: 'Move Table 2 to Appendix',
});

describe('parseMarkdownBlocks', () => {
  it('parses headings, fenced code blocks, lists with 1-level nesting, blockquotes, hr, and paragraphs', () => {
    const md = [
      '## Review Summary ##',
      '',
      'First line of paragraph',
      'second line with soft break.',
      '',
      '- Bullet one',
      '  - Nested child A',
      '  - Nested child B',
      '* Bullet two',
      '',
      '1. Step one',
      '2. Step two',
      '   1. Substep',
      '',
      '> Quoted reviewer point',
      '> continued here',
      '',
      '---',
      '',
      '```latex',
      '\\textbf{@alice} **not bold**',
      '```',
      '',
      '~~~bash',
      'colatex status',
      '~~~',
    ].join('\n');

    const blocks = parseMarkdownBlocks(md);
    expect(blocks).toEqual([
      { kind: 'heading', level: 2, text: 'Review Summary' },
      {
        kind: 'paragraph',
        lines: ['First line of paragraph', 'second line with soft break.'],
      },
      {
        kind: 'list',
        ordered: false,
        start: 1,
        items: [
          {
            text: 'Bullet one',
            children: { ordered: false, items: ['Nested child A', 'Nested child B'] },
          },
          { text: 'Bullet two' },
        ],
      },
      {
        kind: 'list',
        ordered: true,
        start: 1,
        items: [
          { text: 'Step one' },
          { text: 'Step two', children: { ordered: true, items: ['Substep'] } },
        ],
      },
      {
        kind: 'blockquote',
        lines: ['Quoted reviewer point', 'continued here'],
      },
      { kind: 'hr' },
      {
        kind: 'code_block',
        lang: 'latex',
        code: '\\textbf{@alice} **not bold**',
      },
      {
        kind: 'code_block',
        lang: 'bash',
        code: 'colatex status',
      },
    ]);
  });

  it('enforces MAX_MD_LINES and MAX_MD_BLOCKS DoS caps without dropping trailing text', () => {
    const tooManyLines = Array.from({ length: MAX_MD_LINES + 25 }, (_, i) => `line ${i}`).join(
      '\n',
    );
    const lineFallback = parseMarkdownBlocks(tooManyLines);
    expect(lineFallback).toHaveLength(1);
    expect(lineFallback[0]?.kind).toBe('plain_fallback');

    const tooManyBlocks = Array.from({ length: MAX_MD_BLOCKS + 10 }, (_, i) => `# H${i}`).join(
      '\n\n',
    );
    const blockCapped = parseMarkdownBlocks(tooManyBlocks);
    expect(blockCapped).toHaveLength(MAX_MD_BLOCKS + 1);
    expect(blockCapped[MAX_MD_BLOCKS]?.kind).toBe('plain_fallback');
    if (blockCapped[MAX_MD_BLOCKS]?.kind === 'plain_fallback') {
      expect(blockCapped[MAX_MD_BLOCKS].text).toContain(`# H${MAX_MD_BLOCKS + 9}`);
    }

    const hugeChars = 'a'.repeat(MAX_MD_TOTAL_CHARS + 100);
    const charFallback = parseMarkdownBlocks(hugeChars);
    expect(charFallback).toEqual([{ kind: 'plain_fallback', text: hugeChars }]);
  });

  it('strips heading trailing hashes in strictly O(N) time without ReDoS on 64 KB heading input', () => {
    const evilHeading = `# ${' '.repeat(31_000)}#${' '.repeat(31_000)}x`;
    const start = performance.now();
    const blocks = parseMarkdownBlocks(evilHeading);
    const elapsedMs = performance.now() - start;

    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe('heading');
    expect(elapsedMs).toBeLessThan(50);

    // Also verify non-space-preceded trailing hash stays intact while space-preceded closes
    expect(parseMarkdownBlocks('# C++#')).toEqual([{ kind: 'heading', level: 1, text: 'C++#' }]);
    expect(parseMarkdownBlocks('## Section 2 ###   ')).toEqual([
      { kind: 'heading', level: 2, text: 'Section 2' },
    ]);
  });
});

describe('parseInlineMarkdown & sanitizeMarkdownLinkUrl', () => {
  it('parses bold, italic, strikethrough, inline code vs `prp_...` pills, mentions, and ignores emails/math', () => {
    const text =
      '**@alice** and *check* ~~old~~ `const x = **raw** @bob;` vs `prp_01a28252-df0b-7739-82ec-c6184bcd76ea` and `prp_missing999` (2 * 3 * 4, email alice@example.com, @claude-bot).';
    const nodes = parseInlineMarkdown(text, [sampleProposal], {
      highlightHandle: 'alice',
      highlightAllMention: true,
    });

    expect(nodes).toEqual([
      {
        kind: 'bold',
        children: [{ kind: 'mention', raw: '@alice', handle: 'alice', isSelf: true }],
      },
      { kind: 'text', value: ' and ' },
      { kind: 'italic', children: [{ kind: 'text', value: 'check' }] },
      { kind: 'text', value: ' ' },
      { kind: 'strike', children: [{ kind: 'text', value: 'old' }] },
      { kind: 'text', value: ' ' },
      { kind: 'code', value: 'const x = **raw** @bob;' },
      { kind: 'text', value: ' vs ' },
      {
        kind: 'proposal',
        rawId: 'prp_01a28252-df0b-7739-82ec-c6184bcd76ea',
        proposal: sampleProposal,
      },
      { kind: 'text', value: ' and ' },
      { kind: 'unknown_proposal', rawId: 'prp_missing999' },
      { kind: 'text', value: ' (2 * 3 * 4, email alice@example.com, ' },
      { kind: 'mention', raw: '@claude-bot', handle: 'claude-bot', isSelf: false },
      { kind: 'text', value: ').' },
    ]);
  });

  it('accepts strictly http/https links and rejects javascript:, data:, vbscript:, file:, and control chars', () => {
    expect(sanitizeMarkdownLinkUrl('https://arxiv.org/abs/2401.00001')).toBe(
      'https://arxiv.org/abs/2401.00001',
    );
    expect(sanitizeMarkdownLinkUrl('http://localhost:8443/docs')).toBe(
      'http://localhost:8443/docs',
    );
    expect(sanitizeMarkdownLinkUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeMarkdownLinkUrl('JAVASCRIPT:alert(1)')).toBeNull();
    expect(sanitizeMarkdownLinkUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeMarkdownLinkUrl('vbscript:msgbox(1)')).toBeNull();
    expect(sanitizeMarkdownLinkUrl('file:///etc/passwd')).toBeNull();
    expect(sanitizeMarkdownLinkUrl('https://example.com/\u0007bad')).toBeNull();
    expect(sanitizeMarkdownLinkUrl('https://arxiv.org@evil.com/paper')).toBeNull();
    expect(sanitizeMarkdownLinkUrl('https://user:pass@evil.com/paper')).toBeNull();

    const mixed =
      'Safe [TeX](https://en.wikipedia.org/wiki/TeX_(typesetting)) vs [xss1](javascript:alert(1)) vs [xss2](data:text/html,hi) vs [xss3](vbscript:1) vs [spoof](https://arxiv.org@evil.com/paper).';
    const nodes = parseInlineMarkdown(mixed);
    const links = nodes.filter((n) => n.kind === 'link');
    expect(links).toHaveLength(1);
    expect(links[0]).toEqual({
      kind: 'link',
      label: [{ kind: 'text', value: 'TeX' }],
      href: 'https://en.wikipedia.org/wiki/TeX_(typesetting)',
    });
    const combinedText = nodes
      .filter((n) => n.kind === 'text')
      .map((n) => n.value)
      .join('');
    expect(combinedText).toContain('[xss1](javascript:alert(1))');
    expect(combinedText).toContain('[xss2](data:text/html,hi)');
    expect(combinedText).toContain('[xss3](vbscript:1)');
    expect(combinedText).toContain('[spoof](https://arxiv.org@evil.com/paper)');
  });

  it('preserves starred LaTeX environments and commands without mangling them into italic', () => {
    const latexLine =
      'Use \\begin{align*} instead of \\begin{equation*}; compare \\section*{A} and \\subsection*{B} with *real italic*, (*parens*), and ~~*struck*~~.';
    const html = renderToStaticMarkup(
      React.createElement(LinkedMessageText, {
        text: latexLine,
        enableInlineMarkdown: true,
      }),
    );

    expect(html).toContain('\\begin{align*} instead of \\begin{equation*}');
    expect(html).toContain('\\section*{A} and \\subsection*{B}');
    expect(html).toContain('<em class="italic">real italic</em>');
    expect(html).toContain('(<em class="italic">parens</em>)');
    expect(html).toContain('<del class="line-through opacity-75"><em class="italic">struck</em></del>');
  });

  it('falls back to plain text on lines exceeding MAX_INLINE_LINE_LEN and stays strictly O(N) on adversarial delimiters', () => {
    const huge = `**${'a'.repeat(MAX_INLINE_LINE_LEN + 50)}**`;
    const hugeNodes = parseInlineMarkdown(huge);
    expect(hugeNodes).toEqual([{ kind: 'text', value: huge }]);

    const adversarial =
      '['.repeat(1500) + '**'.repeat(1000) + '*'.repeat(1500) + '~~'.repeat(1000) + '`'.repeat(1500);
    const start1 = performance.now();
    const res1 = parseInlineMarkdown(adversarial);
    expect(res1.length).toBeGreaterThan(0);
    expect(performance.now() - start1).toBeLessThan(50);

    // ~8 KB repeated `[` before `a](https://example.com)` (within MAX_INLINE_LINE_LEN) must stay strictly O(N)
    const evilBrackets = `${'['.repeat(7970)}a](https://example.com)`;
    const start2 = performance.now();
    const res2 = parseInlineMarkdown(evilBrackets);
    expect(performance.now() - start2).toBeLessThan(50);
    expect(res2.some((n) => n.kind === 'link' && n.href === 'https://example.com/')).toBe(true);
  });
});

describe('LinkedMarkdownMessage & LinkedMessageText React rendering', () => {
  it('renders pure React JSX with safe links, proposal buttons, mention pills, fenced code, and escaped raw HTML', () => {
    const md = [
      '### Findings',
      '',
      '- **@alice** please review `prp_01a28252-df0b-7739-82ec-c6184bcd76ea` with @bob',
      '- Ref: [arXiv](https://arxiv.org/abs/2401.00001) and [bad](javascript:alert(1))',
      '',
      '```tex',
      '\\section{Intro} <script>alert(1)</script> @alice **raw**',
      '```',
    ].join('\n');

    const html = renderToStaticMarkup(
      React.createElement(LinkedMarkdownMessage, {
        text: md,
        proposals: [sampleProposal],
        onOpenProposal: () => {},
        highlightHandle: 'alice',
        highlightAllMention: true,
      }),
    );

    expect(html).toContain('<h3');
    expect(html).toContain('<ul');
    expect(html).toContain('<strong');
    expect(html).toContain('bg-amber-100/90');
    expect(html).toContain('@alice');
    expect(html).toContain('bg-indigo-50');
    expect(html).toContain('@bob');
    expect(html).toContain('Move Table 2 to Appendix');
    expect(html).toContain('href="https://arxiv.org/abs/2401.00001"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    // Inside fenced code block, @alice and **raw** are NOT converted to pills/strong
    expect(html).toContain('<pre');
    expect(html).toContain('\\section{Intro} &lt;script&gt;alert(1)&lt;/script&gt; @alice **raw**');
  });

  it('supports enableInlineMarkdown on LinkedMessageText for synthesis bullets without wrapping in block tags', () => {
    const html = renderToStaticMarkup(
      React.createElement(LinkedMessageText, {
        text: '**Consensus:** adopt `prp_01a28252` with @alice and `\\cite{foo}`.',
        proposals: [sampleProposal],
        onOpenProposal: () => {},
        highlightHandle: 'alice',
        enableInlineMarkdown: true,
      }),
    );

    expect(html).toContain('<strong');
    expect(html).toContain('Move Table 2 to Appendix');
    expect(html).toContain('bg-amber-100/90');
    expect(html).toContain('<code');
    expect(html).toContain('\\cite{foo}');
    expect(html).not.toMatch(/<p[\s>]/);
    expect(html).not.toMatch(/<div[\s>]/);
  });
});
