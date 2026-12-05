import { Injectable, Logger } from '@nestjs/common';
import { TargetType } from '../../common/enums/target-type.enum';
import { WorkspaceContentService } from '../../workspace/workspace-content.service';
import type { SearchScope } from '../dto/search.dto';
import { AskReaderRepository } from './ask-reader.repository';
import { AskModelService, type AskUsage } from './ask-model.service';
import type { AskDto } from './ask.dto';
import { targetKey, type AskTarget, type Candidate, type Evidence } from './ask.types';
import { excerpt, indexTerms, normalizeName, searchWords, visibleText } from './passage';

const scopeType: Record<Exclude<SearchScope, 'all'>, TargetType> = {
  articles: TargetType.ARTICLE,
  books: TargetType.BOOK,
  topics: TargetType.TOPIC,
  images: TargetType.IMAGE,
};
const numbers = '一二三四五六七八';
const ordinal = /第\s*([一二两三四五六七八九十\d]+)\s*[项条本份个张部]/u;
const pronoun =
  /^(?:请问|那么|那|请|再说说|看看|介绍一下|介绍下)*\s*(?:它|这(?:一)?(?:条|本|项|篇|份|个)|这次|此次|本次|该(?:资料|书|游戏|文章|图包|公告))/u;
const removeNavigation = (q: string) =>
  q
    .replace(
      /^(?:请问|麻烦|帮我|请|查找|找一下|查看|看看|打开|查一下|介绍一下|找|搜一下|搜索)+/u,
      '',
    )
    .replace(/[呢吗呀吧？?。！!\s]+$/u, '')
    .trim();
const insufficient = '公开资料不足以确认。';
const asksAuthor =
  /^的?(?:作者(?:是谁|是什么|有谁|有哪些|叫什么)?|谁(?:写|著|创作)的?|哪位作家写的)$/u;
const asksSummary =
  /^(?:的)?(?:简介|介绍|内容简介|主要内容|(?:主要)?(?:讲|说|介绍)了?什么|是(?:讲|关于)什么的)$/u;

export interface AskResult {
  answer: string;
  cards: (AskTarget & { title: string; summary: string; authorNames?: string[] })[];
  citations: (AskTarget & { id: number; field: string; position: number; quote: string })[];
  needsSelection: boolean;
}

function referredTargets(
  question: string,
  context: AskTarget[],
): { targets?: AskTarget[]; rest: string } {
  const match = ordinal.exec(question);
  if (match && context.length) {
    const printed = match[1].replace('两', '二');
    const index = /^\d+$/u.test(printed) ? Number(printed) - 1 : numbers.indexOf(printed);
    return {
      targets: context[index] ? [context[index]] : [],
      rest: removeNavigation(question.replace(match[0], '')),
    };
  }
  if (pronoun.test(question) && context.length) {
    return {
      targets: context,
      rest: removeNavigation(question.replace(pronoun, '').replace(/^的/u, '')),
    };
  }
  return { rest: question };
}

function localEvidence(candidates: Candidate[], groups: string[][]): Candidate[] {
  if (!groups.length) return [];
  return candidates.flatMap((c) => {
    const passages = c.passages.filter((p) => {
      const text = normalizeName(p.text);
      const title = normalizeName(c.title);
      return (
        p.field !== 'title' &&
        groups.every((g) => g.some((w) => text.includes(w) || title.includes(w))) &&
        groups[0].some((w) => text.includes(w))
      );
    });
    return passages.length ? [{ ...c, passages: passages.slice(0, 1) }] : [];
  });
}

@Injectable()
export class AskService {
  private readonly logger = new Logger(AskService.name);

  constructor(
    private readonly reader: AskReaderRepository,
    private readonly model: AskModelService,
    private readonly workspace: WorkspaceContentService,
  ) {}

  async ask(
    input: AskDto,
    signal: AbortSignal,
    progress: (stage: 'searching' | 'verifying') => Promise<void>,
    traceId = '',
  ) {
    const start = performance.now();
    const usage: AskUsage = { openai: 0, deepseek: 0, inputTokens: 0, outputTokens: 0 };
    let candidateCount = 0;
    let outcome = 'error';
    try {
      await progress('searching');
      signal.throwIfAborted();
      const type = input.scope && input.scope !== 'all' ? scopeType[input.scope] : undefined;
      const context = referredTargets(input.question, input.contextTargets ?? []);
      let targets = context.targets?.filter((t) => !type || t.targetType === type);
      const quoted = /《([^》]+)》/u.exec(context.rest);
      let rest = removeNavigation(
        quoted ? context.rest.replace(quoted[0], '').replace(/^的/u, '') : context.rest,
      );
      const subject = quoted?.[1] ?? rest;
      let direct: Candidate[] = [];
      let unavailable = false;
      if (targets) {
        direct = await this.reader.identities(targets);
        unavailable = direct.length === 0;
        targets = direct;
      } else if (subject) {
        const found = await this.reader.find([], { name: subject, type });
        const identities = await this.reader.identities(found);
        direct = identities.filter((c) => normalizeName(c.title) === normalizeName(subject));
        if (quoted || direct.length) targets = direct;
      }
      const names = new Set(
        direct.flatMap((c) =>
          c.passages
            .filter(
              (p) => p.field === 'author' && normalizeName(rest).includes(normalizeName(p.text)),
            )
            .map((p) => normalizeName(p.text)),
        ),
      );
      if (names.size && (quoted || context.targets)) {
        direct = direct.filter((c) =>
          c.passages.some((p) => p.field === 'author' && names.has(normalizeName(p.text))),
        );
        targets = direct;
        rest = normalizeName(rest);
        for (const name of names) rest = rest.replaceAll(name, '');
        rest = rest
          .replace(
            /^(?:[\s，,（）()]|作者[为是]?|所著|所写的|著的?|写的|创作的|的|这本书|那本书)+/u,
            '',
          )
          .trim();
      }
      const authorQuestion = asksAuthor.test(rest);
      const summaryQuestion = asksSummary.test(rest);
      const ambiguousReference = Boolean(
        context.targets && !ordinal.test(input.question) && direct.length > 1,
      );
      const directAnswer =
        direct.length > 0 &&
        (ambiguousReference ||
          !rest ||
          (!quoted && !context.targets) ||
          authorQuestion ||
          summaryQuestion);
      let candidates: Candidate[];
      if (directAnswer) {
        let field: 'title' | 'author' | 'summary' = 'title';
        if (!ambiguousReference && summaryQuestion) field = 'summary';
        else if (!ambiguousReference && (authorQuestion || names.size)) field = 'author';
        candidates = direct
          .map((c) => ({
            ...c,
            passages: c.passages
              .filter(
                (p) =>
                  p.field === field &&
                  (field !== 'author' || !names.size || names.has(normalizeName(p.text))),
              )
              .slice(0, 2),
          }))
          .filter((c) => c.passages.length);
      } else if (targets && !targets.length) {
        candidates = [];
      } else {
        const words = searchWords(rest);
        candidates = await this.reader.find(indexTerms(rest).slice(0, 96), { type, targets });
        candidateCount = candidates.length;
        signal.throwIfAborted();
        const decision = await this.model.decide(input.question, candidates, signal, usage, (c) =>
          this.reader.verify(c),
        );
        signal.throwIfAborted();
        if (decision?.action === 'cite') {
          candidates = decision.selections.map(({ candidate, passage }) => ({
            ...candidate,
            passages: [passage],
          }));
        } else if (decision?.action === 'none') candidates = [];
        else if (decision?.action === 'rewrite') {
          const revised = await this.reader.find(decision.groups.flat().flatMap(indexTerms), {
            type,
            targets,
          });
          // A rewrite locates material. The chosen excerpt still has to support the question.
          candidates = localEvidence(revised, decision.groups);
        } else
          candidates = localEvidence(
            candidates,
            words.map((w) => [w]),
          );
      }
      if (directAnswer) candidateCount = candidates.length;
      signal.throwIfAborted();
      await progress('verifying');
      const summaries = await this.workspace.getContentSummaryMap(candidates);
      const evidence: Evidence[] = [];
      const cards: AskResult['cards'] = [];
      const verified = await this.reader.verify(candidates);
      for (const current of verified) {
        const summary = summaries.get(targetKey(current));
        if (!summary || summary.title !== current.title) continue;
        if (!cards.some((c) => targetKey(c) === targetKey(current))) {
          cards.push({
            targetType: current.targetType,
            targetId: current.targetId,
            title: summary.title,
            summary: excerpt(visibleText(current.summary).replace(/\s+/gu, ' ').trim(), []),
            ...(current.authorNames.length > 0 && { authorNames: current.authorNames }),
          });
        }
        for (const p of current.passages)
          evidence.push({
            targetType: current.targetType,
            targetId: current.targetId,
            title: current.title,
            ...p,
          });
      }
      signal.throwIfAborted();
      const citations = evidence.map((e, i) => ({
        id: i + 1,
        targetType: e.targetType,
        targetId: e.targetId,
        field: e.field,
        position: e.position,
        quote: e.text,
      }));
      const repeatedTitle =
        new Set(cards.map((card) => normalizeName(card.title))).size < cards.length;
      const needsSelection = cards.length > 1 && (directAnswer || repeatedTitle);
      let sentences = evidence.map((item, index) => {
        const reference = `[${index + 1}]`;
        if (item.field === 'title') return `找到《${item.title}》。${reference}`;
        const verb = item.field === 'author' ? '的作者为' : '记载';
        return `《${item.title}》${verb}“${item.text}”。${reference}`;
      });
      if (needsSelection) sentences.unshift('有多项公开资料符合，请选择要查看的一项。');
      if (!sentences.length) {
        if (context.targets && !unavailable) {
          unavailable = (await this.reader.identities(targets ?? [])).length === 0;
        }
        sentences = [unavailable ? '指定的资料当前不可用。' : insufficient];
      }
      const result: AskResult = { answer: sentences.join('\n'), cards, citations, needsSelection };
      outcome = cards.length ? 'answered' : 'empty';
      return { result, sentences };
    } finally {
      this.logger.log({
        event: 'search_ask',
        traceId,
        candidates: candidateCount,
        outcome: signal.aborted ? 'cancelled' : outcome,
        elapsedMs: Math.round(performance.now() - start),
        ...usage,
      });
    }
  }
}
