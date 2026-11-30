const CONTENT_TAGS = new Set(
  'a b blockquote br code div em h1 h2 h3 h4 h5 h6 hr i img li ol p pre s small span strong sub sup table tbody td th thead tfoot tr u ul'.split(
    ' ',
  ),
);
const VOID_TAGS = new Set(['br', 'hr', 'img']);
const SUPPRESSED_TAGS = new Set([
  'head',
  'script',
  'style',
  'iframe',
  'object',
  'template',
  'svg',
  'math',
  'form',
  'noscript',
  'textarea',
]);
const TEXT_BREAK_TAGS = new Set([
  'br',
  'hr',
  'div',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'tr',
  'blockquote',
  'pre',
]);
const CSS_PROPERTIES = new Set(
  (
    'color background background-color font font-family font-size font-weight font-style line-height letter-spacing ' +
    'text-align text-decoration white-space vertical-align display box-sizing overflow-wrap word-break ' +
    'width min-width max-width height min-height max-height margin margin-top margin-right margin-bottom margin-left ' +
    'padding padding-top padding-right padding-bottom padding-left border border-color border-style border-width ' +
    'border-top border-right border-bottom border-left border-radius border-collapse border-spacing table-layout'
  ).split(' '),
);
const CSS_COLOR_FUNCTION = /\b(?:rgb|rgba|hsl|hsla)\([\d\s.,%+-]+\)/gi;
const CSS_VALUE = /^[a-z0-9#.,% "'/+!-]+$/i;
const HEX_OR_COLOR_NAME = /^(?:#[a-f\d]{3,8}|[a-z]{1,24})$/i;
const SIZE = /^\d{1,4}%?$/;
const TEXT_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
};

export function escapeEmailHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character]!,
  );
}

function decodeEntities(value: string): string {
  return value.replace(/&(#(?:x[\da-f]+|\d+)|[a-z][a-z\d]*);/gi, (entity, code: string) => {
    if (!code.startsWith('#')) return Object.hasOwn(TEXT_ENTITIES, code) ? TEXT_ENTITIES[code]! : entity;
    const isHex = code[1]?.toLowerCase() === 'x';
    const point = Number.parseInt(code.slice(isHex ? 2 : 1), isHex ? 16 : 10);
    return point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff)
      ? String.fromCodePoint(point)
      : '�';
  });
}

function safeStyle(value: string): string {
  return value
    .split(';')
    .flatMap((declaration) => {
      const colon = declaration.indexOf(':');
      if (colon < 0) return [];
      const property = declaration.slice(0, colon).trim().toLowerCase();
      const cssValue = declaration.slice(colon + 1).trim();
      if (!CSS_PROPERTIES.has(property) || !CSS_VALUE.test(cssValue.replace(CSS_COLOR_FUNCTION, 'color')))
        return [];
      return [property + ':' + cssValue];
    })
    .join(';');
}

function safeUrl(value: string, protocolPattern: RegExp): string {
  if (!protocolPattern.test(value) || /[\s\\]/.test(value)) return '';
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) return '';
  }
  const url = URL.parse(value);
  return url && !url.username && !url.password ? url.href : '';
}

function readAttributes(raw: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of raw.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g)) {
    const name = match[1]!.toLowerCase();
    if (!attributes.has(name)) {
      attributes.set(name, decodeEntities(match[2] ?? match[3] ?? match[4] ?? '').trim());
    }
  }
  return attributes;
}

function sanitizeAttributes(tag: string, attributes: Map<string, string>): { html: string; text: string } {
  const output: string[] = [];
  const add = (name: string, value: string) => {
    if (value) output.push(' ' + name + '="' + escapeEmailHtml(value) + '"');
  };
  add('style', safeStyle(attributes.get('style') ?? ''));
  for (const [name, pattern] of [
    ['width', SIZE],
    ['height', SIZE],
    ['border', SIZE],
    ['cellspacing', SIZE],
    ['cellpadding', SIZE],
    ['colspan', SIZE],
    ['rowspan', SIZE],
    ['bgcolor', HEX_OR_COLOR_NAME],
    ['align', /^(left|center|right|justify)$/i],
    ['valign', /^(top|middle|bottom)$/i],
  ] as const) {
    const value = attributes.get(name) ?? '';
    if (pattern.test(value)) add(name, value);
  }
  if (tag === 'table') add('role', 'presentation');
  if (tag === 'a') {
    const href = safeUrl(attributes.get('href') ?? '', /^https?:\/\//i);
    add('href', href);
    return { html: output.join(''), text: href };
  }
  if (tag === 'img') {
    const src = safeUrl(attributes.get('src') ?? '', /^https:\/\//i);
    if (!src) return { html: '', text: '' };
    const alt = attributes.get('alt') ?? '';
    add('src', src);
    output.push(' alt="' + escapeEmailHtml(alt) + '" referrerpolicy="no-referrer"');
    return { html: output.join(''), text: alt };
  }
  return { html: output.join(''), text: '' };
}

/** Chỉ xuất tag và thuộc tính được dựng lại từ danh sách cho phép. */
export function sanitizePastedEmail(source: string): { html: string; text: string; hasImage: boolean } {
  const html: string[] = [];
  const text: string[] = [];
  const open: { tag: string; link: string }[] = [];
  let suppressed = '';
  let hasImage = false;

  for (const token of source.matchAll(
    /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<(\/?)([a-z][\w:-]*)(?=[\s/>])((?:[^"'<>]|"[^"]*"|'[^']*')*)>|[^<]+|</gi,
  )) {
    const [raw, slash, name, attributes] = token;
    const inputTag = name?.toLowerCase();
    if (suppressed) {
      if (slash && inputTag === suppressed) suppressed = '';
      continue;
    }
    if (!inputTag) {
      if (raw!.startsWith('<!')) continue;
      const value = decodeEntities(raw!);
      html.push(escapeEmailHtml(value));
      text.push(value);
      continue;
    }
    if (SUPPRESSED_TAGS.has(inputTag) && !slash) {
      suppressed = inputTag;
      continue;
    }
    const tag = inputTag === 'body' ? 'div' : inputTag;
    if (!CONTENT_TAGS.has(tag)) continue;
    if (slash) {
      const index = open.findLastIndex((entry) => entry.tag === tag);
      if (index < 0) continue;
      for (const entry of open.splice(index).reverse()) {
        html.push('</' + entry.tag + '>');
        if (entry.link) text.push(' (' + entry.link + ')');
      }
      if (TEXT_BREAK_TAGS.has(tag)) text.push('\n');
      continue;
    }
    const sanitized = sanitizeAttributes(tag, readAttributes(attributes ?? ''));
    if (tag === 'img') {
      if (!sanitized.html) continue;
      hasImage = true;
      if (sanitized.text) text.push(sanitized.text);
    }
    if (TEXT_BREAK_TAGS.has(tag)) text.push('\n');
    html.push('<' + tag + sanitized.html + '>');
    if (!VOID_TAGS.has(tag)) open.push({ tag, link: tag === 'a' ? sanitized.text : '' });
  }
  for (const entry of open.reverse()) {
    html.push('</' + entry.tag + '>');
    if (entry.link) text.push(' (' + entry.link + ')');
  }
  return {
    html: html.join(''),
    text: text
      .join('')
      .replace(/[^\S\r\n]+/g, ' ')
      .replace(/\r\n?|\n/g, '\n')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
    hasImage,
  };
}
