import { Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection, Model } from 'mongoose';
import { Article } from '../../articles/schemas/article.schema';
import { BookDetail } from '../../books/schemas/book.schema';
import { TargetType } from '../../common/enums/target-type.enum';
import {
  buildApprovedPublicFilter,
  buildPublicArticleFilter,
} from '../../common/utils/public-content-filter.util';
import { ImagePackage } from '../../images/schemas/image.schema';
import { Topic } from '../../topics/schemas/topic.schema';
import type { AskTarget, PublicSource } from './ask.types';

const names = {
  [TargetType.ARTICLE]: Article.name,
  [TargetType.BOOK]: BookDetail.name,
  [TargetType.IMAGE]: ImagePackage.name,
  [TargetType.TOPIC]: Topic.name,
};

interface StoredSource {
  title?: string;
  name?: string;
  desc: string;
  content?: string;
  author?: string[];
}

@Injectable()
export class PublicSourceRepository {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  private model(type: TargetType): Model<StoredSource> {
    return this.connection.model<StoredSource>(names[type]);
  }

  private filter(type: TargetType) {
    return type === TargetType.ARTICLE ? buildPublicArticleFilter() : buildApprovedPublicFilter();
  }

  async current(target: AskTarget, withBody: boolean): Promise<PublicSource | null> {
    const rows = await this.byIds(target.targetType, [target.targetId], withBody);
    return rows[0] ?? null;
  }

  async byIds(type: TargetType, ids: string[], withBody: boolean): Promise<PublicSource[]> {
    const rows = await this.model(type)
      .find(
        { _id: { $in: ids }, ...this.filter(type) },
        { title: 1, name: 1, desc: 1, author: 1, ...(withBody && { content: 1 }) },
      )
      .lean()
      .exec();
    return rows.map((row) => ({
      targetType: type,
      targetId: String(row._id),
      title: row.name ?? row.title ?? '',
      summary: row.desc ?? '',
      authors: row.author ?? [],
      content: row.content ?? '',
    }));
  }

  async *publicTargets(): AsyncGenerator<AskTarget> {
    for (const targetType of Object.values(TargetType)) {
      const cursor = this.model(targetType)
        .find(this.filter(targetType), { _id: 1 })
        .sort({ _id: 1 })
        .lean()
        .cursor();
      try {
        for await (const row of cursor) yield { targetType, targetId: String(row._id) };
      } finally {
        await cursor.close();
      }
    }
  }
}
