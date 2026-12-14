import { useEffect, useMemo, useState } from 'react';
import {
  applyThemeToDocument,
  resolveActiveTheme,
  type ThemeConfig,
  type ThemeDefinition,
} from './themes';
import { useWorkspaceStore } from './workspaceStore';

function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function useResolvedTheme(): {
  activeTheme: ThemeDefinition;
  config: ThemeConfig;
  systemPrefersDark: boolean;
} {
  const config = useWorkspaceStore((s) => s.theme);
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(getSystemPrefersDark);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (ev: MediaQueryListEvent) => setSystemPrefersDark(ev.matches);
    setSystemPrefersDark(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  const activeTheme = useMemo(
    () => resolveActiveTheme(config, systemPrefersDark),
    [config, systemPrefersDark],
  );

  useEffect(() => {
    applyThemeToDocument(activeTheme, config.editorFontSize);
  }, [activeTheme, config.editorFontSize]);

  return { activeTheme, config, systemPrefersDark };
}
