/**
 * A linear pre-scan that bounds element nesting before the HTML parser sees the page. Deeply
 * nested markup (`<div>` × 100,000) makes tree building, selector matching and text walks
 * quadratic. An element that would open at `maxDepth` first closes the innermost open element
 * (an end tag is inserted, and that element's own end tag is removed later), so it becomes its
 * sibling: every element and its text are kept, and nesting shallower than the limit is
 * unchanged. The open-element rules mirror the parser's: void elements, raw-text elements, end
 * tags implied by a start tag, and self-closing tags inside SVG or MathML.
 */

const VOID = new Set(['area', 'base', 'basefont', 'br', 'col', 'command', 'embed', 'frame', 'hr', 'img', 'input', 'isindex', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes']);
const FORM = new Set(['input', 'option', 'optgroup', 'select', 'button', 'datalist', 'textarea']);
const P = new Set(['p']);
const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p']);
const IMPLIES_CLOSE = new Map<string, Set<string>>([
  ['tr', new Set(['tr', 'th', 'td'])],
  ['th', new Set(['th'])],
  ['td', new Set(['thead', 'th', 'td'])],
  ['a', new Set(['a'])],
  ['li', new Set(['li'])],
  ['p', P],
  ...['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((h) => [h, HEADINGS] as [string, Set<string>]),
  ...['select', 'input', 'output', 'button', 'datalist', 'textarea'].map((t) => [t, FORM] as [string, Set<string>]),
  ['option', new Set(['option'])],
  ['optgroup', new Set(['optgroup', 'option'])],
  ['dd', new Set(['dd', 'dt'])],
  ['dt', new Set(['dd', 'dt'])],
  ...['address', 'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'header', 'hr', 'main', 'nav', 'ol', 'pre', 'section', 'table', 'ul'].map(
    (t) => [t, P] as [string, Set<string>],
  ),
  ['rt', new Set(['rt', 'rp'])],
  ['rp', new Set(['rt', 'rp'])],
  ['tbody', new Set(['thead', 'tbody'])],
  ['tfoot', new Set(['thead', 'tbody'])],
]);

const NAME = /[a-zA-Z][^\s/>]*/y;

export interface DepthResult {
  html: string;
  /** Elements closed early so that the next one would not nest deeper than the limit. */
  dropped: number;
}

export function boundDepth(html: string, maxDepth: number): DepthResult {
  const stack: string[] = [];
  const open = new Map<string, number>();
  /** End tags still to come for elements closed early; they are removed when they arrive. */
  const pendingDropped = new Map<string, number>();
  const parts: string[] = [];
  let last = 0;
  let dropped = 0;
  let foreign = 0;
  let i = 0;
  const n = html.length;
  const endCache = new Map<string, RegExp>();

  const pop = (): void => {
    const name = stack.pop()!;
    open.set(name, open.get(name)! - 1);
    if (name === 'svg' || name === 'math') foreign--;
  };
  const cut = (from: number, to: number): void => {
    parts.push(html.slice(last, from));
    last = to;
  };
  /** Index just after the `>` closing a tag that starts at `from`, skipping quoted attribute values. */
  const tagEnd = (from: number): number => {
    let j = from;
    while (j < n) {
      const c = html.charCodeAt(j);
      if (c === 62) return j + 1;
      if (c === 34 || c === 39) {
        const q = html.indexOf(c === 34 ? '"' : "'", j + 1);
        if (q < 0) return n;
        j = q + 1;
        continue;
      }
      j++;
    }
    return n;
  };

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    const c = html[lt + 1];
    if (c === '!') {
      if (html.startsWith('<!--', lt)) {
        const end = html.indexOf('-->', lt + 4);
        i = end < 0 ? n : end + 3;
      } else {
        const end = html.indexOf('>', lt + 2);
        i = end < 0 ? n : end + 1;
      }
      continue;
    }
    if (c === '?') {
      const end = html.indexOf('>', lt + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const closing = c === '/';
    NAME.lastIndex = lt + (closing ? 2 : 1);
    const m = NAME.exec(html);
    if (!m) {
      i = lt + 1;
      continue;
    }
    const name = m[0].toLowerCase();
    const end = tagEnd(NAME.lastIndex);
    if (closing) {
      const pending = pendingDropped.get(name) ?? 0;
      if (pending > 0) {
        // Ends an element that was closed early: remove it, so it cannot close an ancestor.
        pendingDropped.set(name, pending - 1);
        cut(lt, end);
      } else if (!VOID.has(name) && (open.get(name) ?? 0) > 0) {
        while (stack.length > 0 && stack[stack.length - 1] !== name) pop();
        pop();
      }
      i = end;
      continue;
    }
    if (name === 'plaintext') break;
    if (RAW_TEXT.has(name)) {
      let re = endCache.get(name);
      if (!re) {
        re = new RegExp(`</${name}[\\s/>]`, 'ig');
        endCache.set(name, re);
      }
      re.lastIndex = end;
      const close = re.exec(html);
      i = close ? tagEnd(close.index + 2 + name.length) : n;
      continue;
    }
    const implies = IMPLIES_CLOSE.get(name);
    if (implies) while (stack.length > 0 && implies.has(stack[stack.length - 1]!)) pop();
    const selfClosing = html.charCodeAt(end - 2) === 47; // "/>"
    if (VOID.has(name) || (selfClosing && foreign > 0) || (name === 'form' && (open.get('form') ?? 0) > 0)) {
      i = end;
      continue;
    }
    if (stack.length >= maxDepth) {
      const top = stack[stack.length - 1]!;
      dropped++;
      pendingDropped.set(top, (pendingDropped.get(top) ?? 0) + 1);
      parts.push(html.slice(last, lt), `</${top}>`);
      last = lt;
      pop();
    }
    stack.push(name);
    open.set(name, (open.get(name) ?? 0) + 1);
    if (name === 'svg' || name === 'math') foreign++;
    i = end;
  }
  if (dropped === 0) return { html, dropped: 0 };
  parts.push(html.slice(last));
  return { html: parts.join(''), dropped };
}
