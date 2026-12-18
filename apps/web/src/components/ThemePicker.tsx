import React, { useState } from 'react';
import {
  Palette,
  Monitor,
  Minus,
  Plus,
  Copy,
  Check,
  Upload,
  RotateCcw,
  ChevronDown,
  ChevronUp,
  Moon,
  X,
} from 'lucide-react';
import {
  BUILTIN_THEME_ORDER,
  MAX_EDITOR_FONT_SIZE,
  MIN_EDITOR_FONT_SIZE,
  PASTEL_ACCENT_SWATCHES,
  THEME_PRESETS,
  exportThemeJson,
  parseCustomThemeJson,
  type ThemePreferenceId,
} from '../stores/themes';
import { useResolvedTheme } from '../stores/useResolvedTheme';
import {
  SYNC_POLL_INTERVAL_OPTIONS,
  useWorkspaceStore,
  type AutocompleteAcceptKey,
} from '../stores/workspaceStore';

export const ThemePicker: React.FC = () => {
  const { activeTheme, config } = useResolvedTheme();
  const setThemePreset = useWorkspaceStore((s) => s.setThemePreset);
  const setCustomAccent = useWorkspaceStore((s) => s.setCustomAccent);
  const setEditorFontSize = useWorkspaceStore((s) => s.setEditorFontSize);
  const setInvertPdfInDark = useWorkspaceStore((s) => s.setInvertPdfInDark);
  const setCustomTheme = useWorkspaceStore((s) => s.setCustomTheme);
  const resetTheme = useWorkspaceStore((s) => s.resetTheme);
  const autocompleteAcceptKey = useWorkspaceStore((s) => s.autocompleteAcceptKey);
  const setAutocompleteAcceptKey = useWorkspaceStore((s) => s.setAutocompleteAcceptKey);
  const syncPollIntervalMs = useWorkspaceStore((s) => s.syncPollIntervalMs);
  const setSyncPollIntervalMs = useWorkspaceStore((s) => s.setSyncPollIntervalMs);

  const [open, setOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [jsonInput, setJsonInput] = useState('');
  const [importStatus, setImportStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const [copiedJson, setCopiedJson] = useState(false);

  const handleExportCopy = async () => {
    try {
      await navigator.clipboard.writeText(exportThemeJson(activeTheme));
      setCopiedJson(true);
      setTimeout(() => setCopiedJson(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleImportJson = () => {
    const res = parseCustomThemeJson(jsonInput);
    if (!res.ok) {
      setImportStatus({ ok: false, msg: res.error });
      return;
    }
    setCustomTheme(res.theme);
    setImportStatus({ ok: true, msg: `Applied "${res.theme.name}"` });
    setJsonInput('');
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="p-1.5 rounded-md text-gray-500 hover:bg-gray-100 hover:text-gray-900 transition-colors inline-flex items-center gap-1"
        title={`Theme: ${activeTheme.name} (click to customize)`}
        aria-label="Theme settings"
      >
        <Palette className="w-4 h-4" />
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-80 bg-white rounded-xl border border-gray-200 shadow-xl p-3.5 space-y-3.5 z-50 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-gray-900">Appearance &amp; Theme</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={resetTheme}
                className="inline-flex items-center gap-1 text-[11px] text-gray-500 hover:text-gray-900"
                title="Reset to default Light theme"
              >
                <RotateCcw className="w-3 h-3" />
                Reset
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="text-gray-400 hover:text-gray-700"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Built-in Presets + System */}
          <div className="grid grid-cols-5 gap-1.5">
            {BUILTIN_THEME_ORDER.map((id) => {
              const preset = THEME_PRESETS[id];
              const selected = config.preset === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setThemePreset(id)}
                  className={`flex flex-col items-center gap-1 p-1.5 rounded-lg border transition-all ${
                    selected
                      ? 'border-indigo-500 ring-1 ring-indigo-500/40 bg-indigo-50/40'
                      : 'border-gray-200 hover:border-gray-300'
                  }`}
                >
                  <span
                    className="w-7 h-5 rounded border flex items-center justify-center overflow-hidden"
                    style={{
                      backgroundColor: preset.colors.surface,
                      borderColor: preset.colors.borderStrong,
                    }}
                  >
                    <span
                      className="w-2.5 h-2.5 rounded-full"
                      style={{ backgroundColor: preset.colors.accent }}
                    />
                  </span>
                  <span className="text-[10px] font-medium text-gray-700">{preset.name}</span>
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => setThemePreset('system' satisfies ThemePreferenceId)}
              className={`flex flex-col items-center gap-1 p-1.5 rounded-lg border transition-all ${
                config.preset === 'system'
                  ? 'border-indigo-500 ring-1 ring-indigo-500/40 bg-indigo-50/40'
                  : 'border-gray-200 hover:border-gray-300'
              }`}
              title="Follow operating system light/dark preference"
            >
              <span className="w-7 h-5 rounded border border-gray-300 bg-gray-100 flex items-center justify-center text-gray-700">
                <Monitor className="w-3.5 h-3.5" />
              </span>
              <span className="text-[10px] font-medium text-gray-700">System</span>
            </button>
          </div>

          {/* 1-Click Pastel Accent Swatch Bar */}
          <div className="space-y-1.5 pt-1 border-t border-gray-100">
            <div className="flex items-center justify-between">
              <span className="text-gray-700 font-medium">Accent Color</span>
              {config.customAccent && (
                <button
                  type="button"
                  onClick={() => setCustomAccent(null)}
                  className="text-[10px] text-gray-500 hover:text-gray-900 underline"
                >
                  Default
                </button>
              )}
            </div>
            <div className="flex items-center justify-between gap-1.5" role="group" aria-label="Pastel accent swatches">
              {PASTEL_ACCENT_SWATCHES.map((swatch) => {
                const hex = activeTheme.appearance === 'dark' ? swatch.dark : swatch.light;
                const currentAccent = activeTheme.colors.accent.toLowerCase();
                const isSelected =
                  currentAccent === swatch.light.toLowerCase() ||
                  currentAccent === swatch.dark.toLowerCase();
                return (
                  <button
                    key={swatch.id}
                    type="button"
                    onClick={() => setCustomAccent(hex)}
                    title={`${swatch.label} (${hex})`}
                    aria-label={`${swatch.label} accent`}
                    aria-pressed={isSelected}
                    style={{ backgroundColor: hex }}
                    className={`w-6 h-6 rounded-full flex items-center justify-center transition-transform ${
                      isSelected
                        ? 'scale-110 ring-2 ring-offset-2 ring-[var(--cx-text)] ring-offset-[var(--cx-surface)]'
                        : 'opacity-85 hover:opacity-100 hover:scale-105'
                    }`}
                  >
                    {isSelected && (
                      <Check
                        className="w-3 h-3"
                        style={{ color: activeTheme.appearance === 'dark' ? '#0B0C0D' : '#FFFFFF' }}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Editor Font Size Stepper */}
          <div className="flex items-center justify-between pt-1 border-t border-gray-100">
            <span className="text-gray-700 font-medium">Editor Font Size</span>
            <div className="inline-flex items-center gap-1.5">
              <button
                type="button"
                disabled={config.editorFontSize <= MIN_EDITOR_FONT_SIZE}
                onClick={() => setEditorFontSize(config.editorFontSize - 0.5)}
                className="p-1 rounded border border-gray-200 hover:bg-gray-100 disabled:opacity-35"
                aria-label="Decrease editor font size"
              >
                <Minus className="w-3 h-3" />
              </button>
              <span className="font-mono text-[11px] w-11 text-center text-gray-800">
                {config.editorFontSize.toFixed(1)}px
              </span>
              <button
                type="button"
                disabled={config.editorFontSize >= MAX_EDITOR_FONT_SIZE}
                onClick={() => setEditorFontSize(config.editorFontSize + 0.5)}
                className="p-1 rounded border border-gray-200 hover:bg-gray-100 disabled:opacity-35"
                aria-label="Increase editor font size"
              >
                <Plus className="w-3 h-3" />
              </button>
            </div>
          </div>

          {/* Autocomplete Accept Key Selector */}
          <div className="flex items-center justify-between gap-2 pt-1 border-t border-gray-100">
            <span className="text-gray-700 font-medium">Autocomplete Key</span>
            <div
              className="inline-flex rounded-md bg-gray-100 p-0.5 border border-gray-200"
              role="group"
              aria-label="Autocomplete accept key"
            >
              {(
                [
                  { id: 'tab_and_enter', label: 'Tab & Enter' },
                  { id: 'tab', label: 'Tab' },
                  { id: 'enter', label: 'Enter' },
                ] as Array<{ id: AutocompleteAcceptKey; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setAutocompleteAcceptKey(opt.id)}
                  className={`px-1.5 py-0.5 rounded text-[10px] font-medium transition-colors ${
                    autocompleteAcceptKey === opt.id
                      ? 'bg-white text-gray-900 shadow-xs'
                      : 'text-gray-500 hover:text-gray-800'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* Collaboration Sync Refresh Interval */}
          <div
            className="flex items-center justify-between gap-2 pt-1 border-t border-gray-100"
            title="SSE pushes changes live. This interval controls background/fallback refresh for proposals, discussions, and comments (paused in background tabs)."
          >
            <span className="text-gray-700 font-medium">Sync Refresh</span>
            <div
              className="inline-flex rounded-md bg-gray-100 p-0.5 border border-gray-200"
              role="group"
              aria-label="Collaboration sync refresh interval"
            >
              {SYNC_POLL_INTERVAL_OPTIONS.map((opt) => (
                <button
                  key={opt.ms}
                  type="button"
                  onClick={() => setSyncPollIntervalMs(opt.ms)}
                  className={`px-1.5 py-0.5 rounded text-[10px] font-medium transition-colors ${
                    syncPollIntervalMs === opt.ms
                      ? 'bg-white text-gray-900 shadow-xs'
                      : 'text-gray-500 hover:text-gray-800'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* Invert PDF in Dark Mode Toggle */}
          <label className="flex items-center justify-between cursor-pointer py-0.5">
            <span className="inline-flex items-center gap-1.5 text-gray-700 font-medium">
              <Moon className="w-3.5 h-3.5 text-gray-500" />
              Invert PDF in dark mode
            </span>
            <input
              type="checkbox"
              checked={config.invertPdfInDark}
              onChange={(e) => setInvertPdfInDark(e.target.checked)}
              className="rounded border-gray-300 text-indigo-600"
            />
          </label>

          {/* Collapsible Custom Accent & Import/Export JSON */}
          <div className="border-t border-gray-100 pt-2">
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              className="w-full flex items-center justify-between text-[11px] font-medium text-gray-600 hover:text-gray-900"
            >
              <span>Custom Accent &amp; Theme JSON</span>
              {advancedOpen ? (
                <ChevronUp className="w-3.5 h-3.5" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" />
              )}
            </button>

            {advancedOpen && (
              <div className="mt-2.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-gray-600">Accent Color</span>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="color"
                      value={
                        (config.customAccent ?? activeTheme.colors.accent).startsWith('#')
                          ? config.customAccent ?? activeTheme.colors.accent
                          : '#3F7A65'
                      }
                      onChange={(e) => setCustomAccent(e.target.value)}
                      className="w-6 h-6 rounded border border-gray-300 cursor-pointer p-0 bg-transparent"
                      aria-label="Pick custom accent color"
                    />
                    <input
                      type="text"
                      value={config.customAccent ?? activeTheme.colors.accent}
                      onChange={(e) => setCustomAccent(e.target.value)}
                      className="w-20 font-mono text-[11px] rounded border border-gray-300 px-1.5 py-0.5"
                    />
                    {config.customAccent && (
                      <button
                        type="button"
                        onClick={() => setCustomAccent(null)}
                        className="text-[10px] text-gray-500 hover:text-gray-900 underline"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] text-gray-600">Theme JSON</span>
                    <button
                      type="button"
                      onClick={() => void handleExportCopy()}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-gray-200 text-[10px] font-medium text-gray-700 hover:bg-gray-50"
                    >
                      {copiedJson ? (
                        <Check className="w-3 h-3 text-emerald-600" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                      {copiedJson ? 'Copied JSON' : 'Export Current'}
                    </button>
                  </div>
                  <textarea
                    value={jsonInput}
                    onChange={(e) => {
                      setJsonInput(e.target.value);
                      setImportStatus(null);
                    }}
                    rows={3}
                    placeholder='Paste custom theme JSON ({ "name": "...", "appearance": "dark", "colors": { ... } })'
                    className="w-full font-mono text-[10.5px] rounded-lg border border-gray-300 p-2 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                  />
                  <div className="flex items-center justify-between gap-2">
                    {importStatus ? (
                      <span
                        className={`text-[10.5px] truncate ${
                          importStatus.ok ? 'text-emerald-600' : 'text-red-600'
                        }`}
                      >
                        {importStatus.msg}
                      </span>
                    ) : (
                      <span className="text-[10px] text-gray-400">
                        Persisted in localStorage
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={!jsonInput.trim()}
                      onClick={handleImportJson}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-gray-900 text-white text-[10.5px] font-medium hover:bg-gray-800 disabled:opacity-40 shrink-0"
                    >
                      <Upload className="w-3 h-3" />
                      Import
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
