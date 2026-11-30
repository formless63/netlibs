/**
 * The id `RenderDocument` generates for a heading without an authored anchor: ASCII, lowercase,
 * hyphen-separated and always starting with a letter. Repeats get `-2`, `-3`…
 */
export function slugifyHeading(value: string): string {
  const slug = value
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return /^[a-z]/.test(slug) ? slug : `section${slug ? `-${slug}` : ''}`;
}

/**
 * The fragment GitHub-flavored Markdown renderers give a heading with this text
 * (`## Back up & restore` is `#back-up--restore`). Repeats get `-1`, `-2`…
 */
export function markdownHeadingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}
