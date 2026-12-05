import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model, PipelineStage } from 'mongoose';
import { TargetType } from '../../common/enums/target-type.enum';
import { ASK_PASSAGE, type IndexedPassage } from './ask-index.schema';
import {
  CANDIDATE_LIMIT,
  targetKey,
  type AskTarget,
  type Candidate,
  type SourcePassage,
} from './ask.types';
import { excerpt, normalizeName, sourcePassages } from './passage';
import { PublicSourceRepository } from './public-source.repository';

interface RankedTarget {
  key: string;
  revision: string;
  type: TargetType;
  id: string;
}
type Offered = AskTarget & { title?: string; passages: SourcePassage[] };

@Injectable()
export class AskReaderRepository {
  constructor(
    @InjectModel(ASK_PASSAGE) private readonly passages: Model<IndexedPassage>,
    private readonly sources: PublicSourceRepository,
  ) {}

  async find(
    words: string[],
    options: { name?: string; type?: TargetType; targets?: AskTarget[] } = {},
  ): Promise<Candidate[]> {
    if (!options.name && !words.length && !options.targets?.length) return [];
    const filter: Record<string, unknown> = {};
    if (options.type) filter.target_type = options.type;
    if (options.targets) filter.target_key = { $in: options.targets.map(targetKey) };
    if (options.name) filter.name_key = normalizeName(options.name);
    else if (words.length) filter.terms = { $in: words };
    else filter.field = 'title';
    const rank = {
      $add: [
        { $multiply: [4, { $size: { $setIntersection: ['$terms', { $literal: words }] } }] },
        {
          $switch: {
            branches: [
              { case: { $eq: ['$field', 'title'] }, then: 2 },
              { case: { $eq: ['$field', 'author'] }, then: 2 },
            ],
            default: 0,
          },
        },
      ],
    };
    const ranked = await this.passages
      .aggregate<RankedTarget>([
        { $match: filter },
        { $group: { _id: { key: '$target_key', revision: '$revision' }, score: { $max: rank } } },
        {
          $lookup: {
            from: 'ask_index_jobs',
            localField: '_id.key',
            foreignField: '_id',
            as: 'job',
          },
        },
        { $unwind: '$job' },
        { $match: { 'job.status': 'ready', $expr: { $eq: ['$_id.revision', '$job.revision'] } } },
        { $sort: { score: -1, '_id.key': 1 } },
        { $limit: CANDIDATE_LIMIT },
        {
          $project: {
            _id: 0,
            key: '$_id.key',
            revision: '$_id.revision',
            type: '$job.target_type',
            id: '$job.target_id',
          },
        },
      ])
      .allowDiskUse(true)
      .exec();
    const offered = await Promise.all(
      ranked.map(async (hit): Promise<Offered> => {
        const query: PipelineStage[] = [
          {
            $match: {
              target_key: hit.key,
              revision: hit.revision,
              ...(words.length && { terms: { $in: words } }),
            },
          },
          { $addFields: { rank } },
          { $sort: { rank: -1, position: 1, field: 1 } },
          { $limit: 2 },
          { $project: { _id: 0, text: 1, position: 1, field: 1 } },
        ];
        const rows = await this.passages.aggregate<SourcePassage>(query).exec();
        return {
          targetId: hit.id,
          targetType: hit.type,
          passages: rows.map((p) => ({ ...p, sourceText: p.text, text: excerpt(p.text, words) })),
        };
      }),
    );
    const verified = await this.verify(offered);
    return verified.filter(
      (c) => !options.name || normalizeName(c.title) === normalizeName(options.name),
    );
  }

  // Read the canonical public fields again. Queries made here never enter a detail/visit handler.
  async verify(
    offered: Offered[],
  ): Promise<(Candidate & { summary: string; authorNames: string[] })[]> {
    const bodyTypes = new Set(
      offered.filter((c) => c.passages.some((p) => p.field === 'content')).map((c) => c.targetType),
    );
    const sources = await this.loadPublic(offered, bodyTypes);
    const checked: (Candidate & { summary: string; authorNames: string[] })[] = [];
    for (const candidate of offered) {
      const source = sources.get(targetKey(candidate));
      if (!source || (candidate.title !== undefined && candidate.title !== source.title)) continue;
      const passages: SourcePassage[] = [];
      for (const current of sourcePassages(source)) {
        const p = candidate.passages.find(
          (entry) => entry.position === current.position && entry.field === current.field,
        );
        if (p && (p.sourceText ?? p.text) === current.text) passages.push(p);
        if (passages.length === candidate.passages.length) break;
      }
      if (passages.length)
        checked.push({
          targetType: source.targetType,
          targetId: source.targetId,
          title: source.title,
          summary: source.summary,
          authorNames: source.authors,
          passages,
        });
    }
    return checked;
  }

  async identities(targets: AskTarget[]): Promise<Candidate[]> {
    const sources = await this.loadPublic(targets);
    return targets.flatMap((target) => {
      const source = sources.get(targetKey(target));
      if (!source) return [];
      const passages: SourcePassage[] = [];
      for (const p of sourcePassages(source)) {
        passages.push({ ...p, sourceText: p.text, text: excerpt(p.text, []) });
        if (p.field === 'summary') break;
      }
      return [{ ...target, title: source.title, passages }];
    });
  }

  private async loadPublic(targets: AskTarget[], bodyTypes = new Set<TargetType>()) {
    const groups = await Promise.all(
      Object.values(TargetType).map((type) => {
        const ids = targets.filter((t) => t.targetType === type).map((t) => t.targetId);
        return ids.length ? this.sources.byIds(type, ids, bodyTypes.has(type)) : [];
      }),
    );
    return new Map(groups.flat().map((source) => [targetKey(source), source]));
  }
}
