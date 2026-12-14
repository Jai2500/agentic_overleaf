import { describe, expect, it } from 'vitest';
import { checkLatexSyntax } from '@colatex/latex-merge';
import { escapeLatexText, getProjectTemplate } from '../src/kernel/templates.js';

describe('Project LaTeX templates & title escaping', () => {
  it('escapes all LaTeX special characters in a single pass without double-escaping', () => {
    expect(escapeLatexText('test_project.tex')).toBe('test\\_project.tex');
    expect(escapeLatexText('A & B 100% #1 $x^2~y')).toBe(
      'A \\& B 100\\% \\#1 \\$x\\textasciicircum{}2\\textasciitilde{}y',
    );
    expect(escapeLatexText('\\alpha{foo}')).toBe('\\textbackslash{}alpha\\{foo\\}');
  });

  it('produces valid LaTeX without inputenc across all templates for special-char project names', () => {
    const templates: Array<'blank' | 'article' | 'neurips'> = ['blank', 'article', 'neurips'];
    const trickyNames = ['test_project.tex', 'A & B 100% #1 $x^2~y', 'Path\\To\\{Draft}'];

    for (const tpl of templates) {
      for (const name of trickyNames) {
        const { mainTex, refsBib } = getProjectTemplate(tpl, name);
        expect(mainTex).not.toContain('inputenc');
        expect(mainTex).toContain(`\\title{${escapeLatexText(name)}}`);
        expect(checkLatexSyntax(mainTex).valid).toBe(true);
        expect(refsBib).toContain('@inproceedings{vaswani2017attention');
      }
    }
  });
});
