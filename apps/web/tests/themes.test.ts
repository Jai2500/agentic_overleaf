import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EDITOR_FONT_SIZE,
  DEFAULT_THEME_CONFIG,
  MAX_EDITOR_FONT_SIZE,
  MIN_EDITOR_FONT_SIZE,
  PASTEL_ACCENT_SWATCHES,
  THEME_PRESETS,
  clampEditorFontSize,
  exportThemeJson,
  isValidCssColor,
  parseCustomThemeJson,
  resolveActiveTheme,
  themeToCssVariables,
} from '../src/stores/themes';
import { useWorkspaceStore } from '../src/stores/workspaceStore';

describe('Configurable Frontend Theme System', () => {
  it('resolves built-in presets (light, sepia, dark, midnight) and system preference', () => {
    expect(resolveActiveTheme(DEFAULT_THEME_CONFIG, false).id).toBe('light');
    expect(resolveActiveTheme(DEFAULT_THEME_CONFIG, false).colors.accent).toBe('#3F7A65');
    expect(resolveActiveTheme({ ...DEFAULT_THEME_CONFIG, preset: 'sepia' }, true).id).toBe('sepia');
    expect(resolveActiveTheme({ ...DEFAULT_THEME_CONFIG, preset: 'dark' }, false).appearance).toBe(
      'dark',
    );
    expect(resolveActiveTheme({ ...DEFAULT_THEME_CONFIG, preset: 'dark' }, false).colors.bg).toBe(
      '#0C0C0D',
    );
    expect(
      resolveActiveTheme({ ...DEFAULT_THEME_CONFIG, preset: 'midnight' }, false).colors.bg,
    ).toBe('#050506');
    expect(PASTEL_ACCENT_SWATCHES).toHaveLength(7);
    expect(PASTEL_ACCENT_SWATCHES.every((s) => isValidCssColor(s.light) && isValidCssColor(s.dark))).toBe(true);

    // System preference follows prefers-color-scheme
    expect(resolveActiveTheme({ ...DEFAULT_THEME_CONFIG, preset: 'system' }, false).id).toBe(
      'light',
    );
    expect(resolveActiveTheme({ ...DEFAULT_THEME_CONFIG, preset: 'system' }, true).id).toBe('dark');
  });

  it('applies valid custom accent overrides and ignores invalid color strings', () => {
    const overridden = resolveActiveTheme(
      { ...DEFAULT_THEME_CONFIG, preset: 'dark', customAccent: '#10B981' },
      false,
    );
    expect(overridden.colors.accent).toBe('#10B981');

    const ignored = resolveActiveTheme(
      { ...DEFAULT_THEME_CONFIG, preset: 'dark', customAccent: 'javascript:alert(1)' },
      false,
    );
    expect(ignored.colors.accent).toBe(THEME_PRESETS.dark.colors.accent);
    expect(isValidCssColor('#4F46E5')).toBe(true);
    expect(isValidCssColor('rgba(79, 70, 229, 0.2)')).toBe(true);
    expect(isValidCssColor('expression(evil)')).toBe(false);
  });

  it('clamps editor font sizes and generates complete --cx-* CSS variables', () => {
    expect(clampEditorFontSize(8)).toBe(MIN_EDITOR_FONT_SIZE);
    expect(clampEditorFontSize(30)).toBe(MAX_EDITOR_FONT_SIZE);
    expect(clampEditorFontSize(Number.NaN)).toBe(DEFAULT_EDITOR_FONT_SIZE);
    expect(clampEditorFontSize(14.6)).toBe(14.5);

    const vars = themeToCssVariables(THEME_PRESETS.sepia, 15);
    expect(vars['--cx-bg']).toBe(THEME_PRESETS.sepia.colors.bg);
    expect(vars['--cx-surface']).toBe(THEME_PRESETS.sepia.colors.surface);
    expect(vars['--cx-editor-bg']).toBe(THEME_PRESETS.sepia.colors.editorBg);
    expect(vars['--cx-pdf-backdrop']).toBe(THEME_PRESETS.sepia.colors.pdfBackdrop);
    expect(vars['--cx-editor-font-size']).toBe('15px');
    expect(vars['--cx-syntax-command']).toBe(THEME_PRESETS.sepia.syntax.command);
  });

  it('exports and imports custom theme JSON with strict validation', () => {
    const exported = exportThemeJson(THEME_PRESETS.midnight);
    const parsed = parseCustomThemeJson(exported);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.theme.id).toBe('midnight');
      expect(parsed.theme.appearance).toBe('dark');
      expect(parsed.theme.colors.accent).toBe(THEME_PRESETS.midnight.colors.accent);
    }

    // Minimal partial theme fills defaults cleanly
    const partial = parseCustomThemeJson(
      JSON.stringify({
        name: 'Solar Academic',
        appearance: 'light',
        colors: { bg: '#FDF6E3', surface: '#EEE8D5', accent: '#268BD2' },
        syntax: { command: '#2AA198' },
      }),
    );
    expect(partial.ok).toBe(true);
    if (partial.ok) {
      expect(partial.theme.name).toBe('Solar Academic');
      expect(partial.theme.colors.bg).toBe('#FDF6E3');
      expect(partial.theme.colors.editorBg).toBe(THEME_PRESETS.light.colors.editorBg);
      expect(partial.theme.syntax.command).toBe('#2AA198');
    }

    // Rejects malformed JSON, missing colors, and unsafe color strings
    expect(parseCustomThemeJson('{bad json').ok).toBe(false);
    expect(parseCustomThemeJson(JSON.stringify({ name: 'NoColors' })).ok).toBe(false);
    expect(
      parseCustomThemeJson(
        JSON.stringify({ colors: { accent: 'url(javascript:alert(1))' } }),
      ).ok,
    ).toBe(false);
  });

  it('updates and resets theme preferences in workspaceStore', () => {
    const store = useWorkspaceStore.getState();
    store.resetTheme();
    expect(useWorkspaceStore.getState().theme.preset).toBe('light');
    expect(useWorkspaceStore.getState().theme.invertPdfInDark).toBe(false);

    store.setThemePreset('dark');
    store.setCustomAccent('#F59E0B');
    store.setEditorFontSize(16);
    store.setInvertPdfInDark(true);

    const updated = useWorkspaceStore.getState().theme;
    expect(updated.preset).toBe('dark');
    expect(updated.customAccent).toBe('#F59E0B');
    expect(updated.editorFontSize).toBe(16);
    expect(updated.invertPdfInDark).toBe(true);

    store.setCustomTheme({
      ...THEME_PRESETS.sepia,
      id: 'lab-paper',
      name: 'Lab Paper',
    });
    expect(useWorkspaceStore.getState().theme.preset).toBe('custom');
    expect(resolveActiveTheme(useWorkspaceStore.getState().theme, false).name).toBe('Lab Paper');

    store.resetTheme();
    expect(useWorkspaceStore.getState().theme).toEqual(DEFAULT_THEME_CONFIG);
  });
});
