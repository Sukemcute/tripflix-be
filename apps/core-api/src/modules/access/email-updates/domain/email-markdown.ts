import { escapeEmailHtml } from './pasted-email-html.js';

function markdownUrl(value: string, isImage: boolean, webOrigin?: string): string {
  const url = URL.parse(value);
  if (
    !/^https?:\/\//i.test(value) ||
    !url ||
    url.username ||
    url.password ||
    (isImage &&
      url.protocol !== 'https:' &&
      !(url.origin === webOrigin && /^\/email-images\/[a-f0-9-]{36}$/.test(url.pathname)))
  )
    return '';
  return url.href;
}

function renderInline(source: string, webOrigin?: string): { html: string; text: string } {
  const html: string[] = [];
  const text: string[] = [];
  let start = 0;
  for (const match of source.matchAll(
    /(!?)\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|_([^_\n]+)_|\x60([^\x60\n]+)\x60/g,
  )) {
    const [token, image, label, target, bold, boldAlt, emphasis, emphasisAlt, code] = match;
    const before = source.slice(start, match.index);
    html.push(escapeEmailHtml(before));
    text.push(before);
    start = match.index + token.length;
    if (label !== undefined && target) {
      const url = markdownUrl(target, image === '!', webOrigin);
      const labelHtml = escapeEmailHtml(label);
      if (url && image) {
        html.push(
          '<img src="' +
            escapeEmailHtml(url) +
            '" alt="' +
            labelHtml +
            '" style="max-width:100%;height:auto" referrerpolicy="no-referrer">',
        );
        text.push(label);
      } else if (url) {
        html.push('<a style="color:#006C63" href="' + escapeEmailHtml(url) + '">' + labelHtml + '</a>');
        text.push(label + ' (' + url + ')');
      } else {
        html.push(labelHtml);
        text.push(label);
      }
      continue;
    }
    const value = bold ?? boldAlt ?? emphasis ?? emphasisAlt ?? code ?? token;
    const tag = bold || boldAlt ? 'strong' : code ? 'code' : 'em';
    const nested = code ? { html: escapeEmailHtml(value), text: value } : renderInline(value, webOrigin);
    html.push('<' + tag + '>' + nested.html + '</' + tag + '>');
    text.push(nested.text);
  }
  const tail = source.slice(start);
  html.push(escapeEmailHtml(tail));
  text.push(tail);
  return { html: html.join(''), text: text.join('') };
}

/** Tập cú pháp Markdown dùng để soạn email. Mọi văn bản nguồn đều được thoát trước khi dựng HTML. */
export function renderEmailMarkdown(source: string, webOrigin?: string): { html: string; text: string } {
  const html: string[] = [];
  const text: string[] = [];
  let list: 'ul' | 'ol' | undefined;
  let paragraph: string[] = [];
  let codeLines: string[] | undefined;

  function flushParagraph() {
    if (!paragraph.length) return;
    const lines = paragraph.map((line) => renderInline(line, webOrigin));
    html.push('<p style="margin:0 0 16px">' + lines.map((line) => line.html).join('<br>') + '</p>');
    text.push(lines.map((line) => line.text).join('\n'), '');
    paragraph = [];
  }
  function closeList() {
    if (list) {
      html.push('</' + list + '>');
      text.push('');
      list = undefined;
    }
  }
  function flushCode(lines: string[]) {
    const code = lines.join('\n');
    html.push(
      '<pre style="white-space:pre-wrap;overflow-wrap:anywhere;background:#E7F7F4;padding:12px"><code>' +
        escapeEmailHtml(code) +
        '</code></pre>',
    );
    text.push(code, '');
  }

  for (const original of source.replace(/\r\n?/g, '\n').split('\n')) {
    const line = original.trim();
    if (/^\x60{3}/.test(line)) {
      flushParagraph();
      closeList();
      if (codeLines) {
        flushCode(codeLines);
        codeLines = undefined;
      } else {
        codeLines = [];
      }
      continue;
    }
    if (codeLines) {
      codeLines.push(original);
      continue;
    }
    const item = /^(?:([-+*])|(\d{1,4})[.)])\s+(.+)$/.exec(line);
    if (item) {
      flushParagraph();
      const kind = item[2] ? 'ol' : 'ul';
      if (list !== kind) {
        closeList();
        list = kind;
        html.push('<' + kind + ' style="margin:0 0 16px;padding-left:24px">');
      }
      const body = renderInline(item[3]!, webOrigin);
      html.push('<li>' + body.html + '</li>');
      text.push((item[2] ? item[2] + '.' : '-') + ' ' + body.text);
      continue;
    }
    closeList();
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const quote = /^>\s+(.+)$/.exec(line);
    if (heading || quote) {
      flushParagraph();
      const match = heading ?? quote!;
      const tag = heading ? 'h' + heading[1]!.length : 'blockquote';
      const body = renderInline(match.at(-1)!, webOrigin);
      html.push('<' + tag + ' style="margin:0 0 16px;color:#006C63">' + body.html + '</' + tag + '>');
      text.push(body.text, '');
    } else if (line) {
      paragraph.push(line);
    } else {
      flushParagraph();
    }
  }

  if (codeLines) flushCode(codeLines);
  flushParagraph();
  closeList();
  return { html: html.join(''), text: text.join('\n').trim() };
}
