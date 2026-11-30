/** The anchor a URL fragment names, or null for none. Malformed escapes are taken literally. */
export function anchorFromHash(hash: string): string | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Whether a navigation changes only the fragment, which keeps the editor mounted and so cannot lose
 * unsaved edits. For a router's navigation blocker.
 */
export function navigationStaysOnPage(
  current: { pathname: string; search: unknown },
  next: { pathname: string; search: unknown }
): boolean {
  return (
    current.pathname === next.pathname &&
    JSON.stringify(current.search) === JSON.stringify(next.search)
  );
}
