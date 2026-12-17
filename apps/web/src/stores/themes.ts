export type BuiltInThemeId = 'light' | 'sepia' | 'dark' | 'midnight';
export type ThemePreferenceId = BuiltInThemeId | 'system' | 'custom';
export type ThemeAppearance = 'light' | 'dark';

export interface ThemeColors {
  bg: string;
  surface: string;
  surfaceSubtle: string;
  border: string;
  borderStrong: string;
  text: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  editorBg: string;
  editorFg: string;
  editorGutter: string;
  editorActiveLine: string;
  pdfBackdrop: string;
}

export interface ThemeSyntaxColors {
  section: string;
  command: string;
  link: string;
  comment: string;
  math: string;
  brace: string;
  string: string;
  number: string;
  escape: string;
}

export interface ThemeDefinition {
  id: string;
  name: string;
  appearance: ThemeAppearance;
  colors: ThemeColors;
  syntax: ThemeSyntaxColors;
}

export interface ThemeConfig {
  preset: ThemePreferenceId;
  customAccent: string | null;
  editorFontSize: number;
  invertPdfInDark: boolean;
  customTheme: ThemeDefinition | null;
}

export const MIN_EDITOR_FONT_SIZE = 11;
export const MAX_EDITOR_FONT_SIZE = 22;
export const DEFAULT_EDITOR_FONT_SIZE = 13.5;

export interface PastelAccentSwatch {
  id: string;
  label: string;
  light: string;
  dark: string;
}

export const PASTEL_ACCENT_SWATCHES: readonly PastelAccentSwatch[] = [
  { id: 'sage', label: 'Sage', light: '#3F7A65', dark: '#86B89E' },
  { id: 'terracotta', label: 'Terracotta', light: '#B06A4B', dark: '#DBA58C' },
  { id: 'dusty_rose', label: 'Dusty Rose', light: '#A35D6F', dark: '#DBA2B0' },
  { id: 'warm_sand', label: 'Warm Sand', light: '#9A793A', dark: '#DFC48D' },
  { id: 'mist_teal', label: 'Mist Teal', light: '#3B7A82', dark: '#86BCC2' },
  { id: 'soft_lavender', label: 'Soft Lavender', light: '#74659C', dark: '#B9ADD9' },
  { id: 'neutral_slate', label: 'Neutral Slate', light: '#525866', dark: '#A7ADB8' },
];

export const THEME_PRESETS: Record<BuiltInThemeId, ThemeDefinition> = {
  light: {
    id: 'light',
    name: 'Light',
    appearance: 'light',
    colors: {
      bg: '#F8F9FA',
      surface: '#FFFFFF',
      surfaceSubtle: '#F3F4F6',
      border: '#E5E7EB',
      borderStrong: '#D1D5DB',
      text: '#111827',
      textSecondary: '#4B5563',
      textMuted: '#6B7280',
      accent: '#3F7A65',
      editorBg: '#FFFFFF',
      editorFg: '#1F2937',
      editorGutter: '#FBFBFD',
      editorActiveLine: 'rgba(63, 122, 101, 0.05)',
      pdfBackdrop: '#F1F3F5',
    },
    syntax: {
      section: '#3A6B5C',
      command: '#2E7068',
      link: '#A66B2B',
      comment: '#94918B',
      math: '#7D5C8C',
      brace: '#78756E',
      string: '#9E5466',
      number: '#3A6E82',
      escape: '#C04848',
    },
  },
  sepia: {
    id: 'sepia',
    name: 'Sepia',
    appearance: 'light',
    colors: {
      bg: '#F4EFE4',
      surface: '#FBF7EE',
      surfaceSubtle: '#EFE8D8',
      border: '#DDD3BE',
      borderStrong: '#C8BA9F',
      text: '#2C241B',
      textSecondary: '#5A4D3E',
      textMuted: '#7C6D5A',
      accent: '#9A4D1C',
      editorBg: '#FDFBF4',
      editorFg: '#2E251C',
      editorGutter: '#F6F0E2',
      editorActiveLine: 'rgba(154, 77, 28, 0.06)',
      pdfBackdrop: '#EAE2D2',
    },
    syntax: {
      section: '#8C3B14',
      command: '#2E6B5E',
      link: '#A15C07',
      comment: '#988974',
      math: '#6F3D8A',
      brace: '#7E6E58',
      string: '#7B3F6E',
      number: '#265E7E',
      escape: '#B83227',
    },
  },
  dark: {
    id: 'dark',
    name: 'Dark',
    appearance: 'dark',
    colors: {
      bg: '#0C0C0D',
      surface: '#121214',
      surfaceSubtle: '#1A1A1D',
      border: '#26262A',
      borderStrong: '#35353B',
      text: '#E8E6E3',
      textSecondary: '#A8A5A0',
      textMuted: '#78756F',
      accent: '#86B89E',
      editorBg: '#0E0E10',
      editorFg: '#E8E6E3',
      editorGutter: '#0A0A0C',
      editorActiveLine: 'rgba(134, 184, 158, 0.08)',
      pdfBackdrop: '#08080A',
    },
    syntax: {
      section: '#E2A88B',
      command: '#86B89E',
      link: '#DFC38B',
      comment: '#6E6B66',
      math: '#C3A8D8',
      brace: '#9A9690',
      string: '#D99AA6',
      number: '#93B8C8',
      escape: '#E09696',
    },
  },
  midnight: {
    id: 'midnight',
    name: 'Midnight',
    appearance: 'dark',
    colors: {
      bg: '#050506',
      surface: '#0A0A0C',
      surfaceSubtle: '#131316',
      border: '#1F1F24',
      borderStrong: '#2E2E35',
      text: '#ECEAE6',
      textSecondary: '#A8A6A1',
      textMuted: '#76746F',
      accent: '#8EB8A4',
      editorBg: '#060607',
      editorFg: '#ECEAE6',
      editorGutter: '#040405',
      editorActiveLine: 'rgba(142, 184, 164, 0.09)',
      pdfBackdrop: '#020203',
    },
    syntax: {
      section: '#E5AE92',
      command: '#8EB8A4',
      link: '#E2C892',
      comment: '#6B6964',
      math: '#C8B0DC',
      brace: '#9A9792',
      string: '#DDA0AC',
      number: '#98BCCB',
      escape: '#E49C9C',
    },
  },
};

export const BUILTIN_THEME_ORDER: readonly BuiltInThemeId[] = [
  'light',
  'sepia',
  'dark',
  'midnight',
];

export const DEFAULT_THEME_CONFIG: ThemeConfig = {
  preset: 'light',
  customAccent: null,
  editorFontSize: DEFAULT_EDITOR_FONT_SIZE,
  invertPdfInDark: false,
  customTheme: null,
};

const SAFE_COLOR_RE =
  /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.,\s/%]+\)|hsla?\(\s*[\d.,\s/%deg]+\))$/;

export function isValidCssColor(value: unknown): value is string {
  return typeof value === 'string' && SAFE_COLOR_RE.test(value.trim());
}

export function clampEditorFontSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_EDITOR_FONT_SIZE;
  const clamped = Math.max(MIN_EDITOR_FONT_SIZE, Math.min(MAX_EDITOR_FONT_SIZE, size));
  return Math.round(clamped * 2) / 2;
}

export function resolveActiveTheme(
  config: ThemeConfig,
  systemPrefersDark: boolean,
): ThemeDefinition {
  let base: ThemeDefinition;
  if (config.preset === 'system') {
    base = systemPrefersDark ? THEME_PRESETS.dark : THEME_PRESETS.light;
  } else if (config.preset === 'custom') {
    const candidate = config.customTheme;
    base =
      candidate &&
      typeof candidate === 'object' &&
      candidate.colors &&
      candidate.syntax
        ? candidate
        : THEME_PRESETS.light;
  } else {
    base = THEME_PRESETS[config.preset] ?? THEME_PRESETS.light;
  }

  if (config.customAccent && isValidCssColor(config.customAccent)) {
    return {
      ...base,
      colors: {
        ...base.colors,
        accent: config.customAccent.trim(),
      },
    };
  }
  return base;
}

export function themeToCssVariables(
  theme: ThemeDefinition,
  editorFontSize: number = DEFAULT_EDITOR_FONT_SIZE,
): Record<string, string> {
  const safeFont = clampEditorFontSize(editorFontSize);
  return {
    '--cx-bg': theme.colors.bg,
    '--cx-surface': theme.colors.surface,
    '--cx-surface-subtle': theme.colors.surfaceSubtle,
    '--cx-border': theme.colors.border,
    '--cx-border-strong': theme.colors.borderStrong,
    '--cx-text': theme.colors.text,
    '--cx-text-secondary': theme.colors.textSecondary,
    '--cx-text-muted': theme.colors.textMuted,
    '--cx-accent': theme.colors.accent,
    '--cx-editor-bg': theme.colors.editorBg,
    '--cx-editor-fg': theme.colors.editorFg,
    '--cx-editor-gutter': theme.colors.editorGutter,
    '--cx-editor-active-line': theme.colors.editorActiveLine,
    '--cx-pdf-backdrop': theme.colors.pdfBackdrop,
    '--cx-editor-font-size': `${safeFont}px`,
    '--cx-syntax-section': theme.syntax.section,
    '--cx-syntax-command': theme.syntax.command,
    '--cx-syntax-link': theme.syntax.link,
    '--cx-syntax-comment': theme.syntax.comment,
    '--cx-syntax-math': theme.syntax.math,
    '--cx-syntax-brace': theme.syntax.brace,
    '--cx-syntax-string': theme.syntax.string,
    '--cx-syntax-number': theme.syntax.number,
    '--cx-syntax-escape': theme.syntax.escape,
  };
}

export function applyThemeToDocument(
  theme: ThemeDefinition,
  editorFontSize: number = DEFAULT_EDITOR_FONT_SIZE,
): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.theme = theme.id;
  root.dataset.appearance = theme.appearance;
  root.style.colorScheme = theme.appearance;
  const vars = themeToCssVariables(theme, editorFontSize);
  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value);
  }
}

export function exportThemeJson(theme: ThemeDefinition): string {
  return JSON.stringify(theme, null, 2);
}

const REQUIRED_COLOR_KEYS: Array<keyof ThemeColors> = [
  'bg',
  'surface',
  'surfaceSubtle',
  'border',
  'borderStrong',
  'text',
  'textSecondary',
  'textMuted',
  'accent',
  'editorBg',
  'editorFg',
  'editorGutter',
  'editorActiveLine',
  'pdfBackdrop',
];

const REQUIRED_SYNTAX_KEYS: Array<keyof ThemeSyntaxColors> = [
  'section',
  'command',
  'link',
  'comment',
  'math',
  'brace',
  'string',
  'number',
  'escape',
];

export function parseCustomThemeJson(
  raw: string,
): { ok: true; theme: ThemeDefinition } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Invalid JSON syntax.' };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'Theme JSON must be an object.' };
  }

  const obj = parsed as Record<string, unknown>;
  const appearance: ThemeAppearance = obj.appearance === 'dark' ? 'dark' : 'light';
  const fallback = appearance === 'dark' ? THEME_PRESETS.dark : THEME_PRESETS.light;

  const name =
    typeof obj.name === 'string' && obj.name.trim().length > 0
      ? obj.name.trim().slice(0, 64)
      : 'Custom Theme';
  const id =
    typeof obj.id === 'string' && /^[a-z0-9_-]{1,32}$/i.test(obj.id.trim())
      ? obj.id.trim().toLowerCase()
      : 'custom';

  if (!obj.colors || typeof obj.colors !== 'object') {
    return { ok: false, error: 'Missing required "colors" object.' };
  }

  const rawColors = obj.colors as Record<string, unknown>;
  const colors = { ...fallback.colors };
  let validColorCount = 0;

  for (const key of REQUIRED_COLOR_KEYS) {
    if (rawColors[key] !== undefined) {
      if (!isValidCssColor(rawColors[key])) {
        return { ok: false, error: `Invalid CSS color for colors.${key}.` };
      }
      colors[key] = rawColors[key].trim();
      validColorCount += 1;
    }
  }
  if (validColorCount === 0) {
    return { ok: false, error: 'At least one valid color must be provided in "colors".' };
  }

  const syntax = { ...fallback.syntax };
  if (obj.syntax !== undefined) {
    if (!obj.syntax || typeof obj.syntax !== 'object') {
      return { ok: false, error: '"syntax" must be an object if provided.' };
    }
    const rawSyntax = obj.syntax as Record<string, unknown>;
    for (const key of REQUIRED_SYNTAX_KEYS) {
      if (rawSyntax[key] !== undefined) {
        if (!isValidCssColor(rawSyntax[key])) {
          return { ok: false, error: `Invalid CSS color for syntax.${key}.` };
        }
        syntax[key] = rawSyntax[key].trim();
      }
    }
  }

  return {
    ok: true,
    theme: {
      id,
      name,
      appearance,
      colors,
      syntax,
    },
  };
}

/**
 * Validates hydrated `ThemeConfig` loaded from `localStorage` so malformed or
 * poisoned `customTheme` payloads can never throw in `themeToCssVariables`.
 */
export function sanitizeThemeConfig(
  raw: unknown,
  fallback: ThemeConfig = DEFAULT_THEME_CONFIG,
): ThemeConfig {
  if (!raw || typeof raw !== 'object') {
    return fallback;
  }
  const obj = raw as Record<string, unknown>;

  let customTheme: ThemeDefinition | null = null;
  if (obj.customTheme && typeof obj.customTheme === 'object') {
    try {
      const validated = parseCustomThemeJson(JSON.stringify(obj.customTheme));
      if (validated.ok) {
        customTheme = validated.theme;
      }
    } catch {
      customTheme = null;
    }
  }

  let preset: ThemePreferenceId = fallback.preset;
  if (
    obj.preset === 'system' ||
    obj.preset === 'custom' ||
    (typeof obj.preset === 'string' && Object.prototype.hasOwnProperty.call(THEME_PRESETS, obj.preset))
  ) {
    preset = obj.preset as ThemePreferenceId;
  }
  if (preset === 'custom' && !customTheme) {
    preset = 'light';
  }

  const customAccent =
    typeof obj.customAccent === 'string' && isValidCssColor(obj.customAccent)
      ? obj.customAccent.trim()
      : null;

  const editorFontSize =
    typeof obj.editorFontSize === 'number'
      ? clampEditorFontSize(obj.editorFontSize)
      : fallback.editorFontSize;

  const invertPdfInDark =
    typeof obj.invertPdfInDark === 'boolean' ? obj.invertPdfInDark : fallback.invertPdfInDark;

  return {
    preset,
    customAccent,
    editorFontSize,
    invertPdfInDark,
    customTheme,
  };
}
