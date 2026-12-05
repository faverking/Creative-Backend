import { Parser } from 'htmlparser2';
import { createHash } from 'node:crypto';
import type { EvidenceField, PublicSource, SourcePassage } from './ask.types';

const blockElements = new Set(
  'p div br li ul ol h1 h2 h3 h4 h5 h6 blockquote tr td th section article pre hr'.split(' '),
);
const hiddenElements = new Set(['script', 'style', 'template', 'noscript', 'iframe', 'head']);
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const ignoredWords = new Set(
  '的 了 吗 呢 在 是 有 和 与 那 这 我 想 请 问 一个 哪个 哪些 什么 怎么 如何 是否 哪条 哪份 一下 这个 里面 提到 资料 帮我 请问 查看 打开 找到 查找 请帮我 有什么 它 条 第二条 多少 哪一个 是什么 有哪些'.split(
    ' ',
  ),
);

export function sourceHash(source: PublicSource): string {
  return createHash('sha256')
    .update(JSON.stringify([source.title, source.summary, source.authors, source.content]))
    .digest('hex');
}

export function normalizeName(text: string): string {
  return text.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
}

export function searchWords(value: string): string[] {
  const words = new Set<string>();
  for (const part of segmenter.segment(normalizeName(value))) {
    if (part.isWordLike && !ignoredWords.has(part.segment)) words.add(part.segment);
  }
  return [...words];
}

export function indexTerms(text: string): string[] {
  const words = new Set(searchWords(text));
  for (const [run] of text.matchAll(/\p{Script=Han}{2,}/gu)) {
    const characters = Array.from(run);
    for (let i = 1; i < characters.length; i++) words.add(characters[i - 1] + characters[i]);
  }
  return [...words];
}

export function visibleText(value: string): string {
  if (!/<\/?[a-z][\s\S]*?>/iu.test(value)) return value;
  const pieces: string[] = [];
  const suppressed: boolean[] = [];
  const parser = new Parser({
    onopentag(name, attributes) {
      const hidden =
        Boolean(suppressed.at(-1)) ||
        hiddenElements.has(name) ||
        Object.hasOwn(attributes, 'hidden') ||
        attributes['aria-hidden'] === 'true' ||
        /(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/iu.test(attributes.style ?? '');
      suppressed.push(hidden);
      if (!hidden && blockElements.has(name)) pieces.push('\n');
    },
    onclosetag(name) {
      if (!suppressed.pop() && blockElements.has(name)) pieces.push('\n');
    },
    ontext(value) {
      if (!suppressed.at(-1)) pieces.push(value);
    },
  });
  parser.end(value);
  return pieces.join('');
}

// Bound individual index rows even for pasted text without paragraph separators.
function* passages(field: EvidenceField, value: string): Generator<SourcePassage> {
  let position = 0;
  for (const line of visibleText(value).split(/[\r\n]+/u)) {
    const text = line.replace(/\s+/gu, ' ').trim();
    if (!text) continue;
    const nextWindow = /.{1,240}/guy;
    for (let start = 0; start < text.length; ) {
      nextWindow.lastIndex = start;
      const part = nextWindow.exec(text)![0];
      const window = Array.from(part);
      const last = start + part.length === text.length;
      let end = window.length;
      if (!last) {
        for (let i = end - 1; i >= 120; i--) {
          if (/[。！？；.!?;]/u.test(window[i])) {
            end = i + 1;
            break;
          }
        }
      }
      yield { field, position: ++position, text: window.slice(0, end).join('') };
      const step = end === 240 && !last ? end - 32 : end;
      start += window.slice(0, step).join('').length;
    }
  }
}

export function* sourcePassages(source: PublicSource): Generator<SourcePassage> {
  yield { field: 'title', position: 1, text: source.title };
  for (const [index, author] of source.authors.entries()) {
    yield { field: 'author', position: index + 1, text: author };
  }
  yield* passages('summary', source.summary);
  yield* passages('content', source.content);
}

export function excerpt(text: string, words: string[]): string {
  const chars = Array.from(text);
  if (chars.length <= 120) return text;
  const lower = text.toLowerCase();
  const at =
    words
      .map((w) => lower.indexOf(w))
      .filter((i) => i >= 0)
      .sort((a, b) => a - b)[0] ?? 0;
  const start = Math.min(
    chars.length - 120,
    Math.max(0, Array.from(text.slice(0, at)).length - 24),
  );
  return chars.slice(start, start + 120).join('');
}
