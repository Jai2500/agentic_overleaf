export function isTerminalToggleShortcut(e: {
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  code?: string;
  key?: string;
}): boolean {
  return Boolean(
    e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      (e.code === 'Backquote' || e.key === '`' || e.key === '~'),
  );
}
