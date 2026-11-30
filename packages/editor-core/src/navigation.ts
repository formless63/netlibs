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
