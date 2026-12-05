import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'node:crypto';
import type { ClientSession, Model, Types } from 'mongoose';
import { TargetType } from '../../common/enums/target-type.enum';
import { MongoTransactionService } from '../../infra/database/mongo-transaction.service';
import { ASK_JOB, ASK_PASSAGE, type IndexedPassage, type IndexJob } from './ask-index.schema';
import { targetKey, type AskTarget } from './ask.types';
import { PublicSourceRepository } from './public-source.repository';
import { sourceHash } from './passage';

@Injectable()
export class AskIndexQueue {
  constructor(
    @InjectModel(ASK_JOB) private readonly jobs: Model<IndexJob>,
    @InjectModel(ASK_PASSAGE) private readonly passages: Model<IndexedPassage>,
    private readonly transactions: MongoTransactionService,
    private readonly sources: PublicSourceRepository,
  ) {}

  async write<T extends { _id: Types.ObjectId } | null>(
    type: TargetType,
    mutate: (session?: ClientSession) => Promise<T>,
  ): Promise<T> {
    return this.transactions.runInTransaction(async (session) => {
      const result = await mutate(session);
      if (result)
        await this.enqueue({ targetType: type, targetId: result._id.toHexString() }, session);
      return result;
    });
  }

  private pending(target: AskTarget): IndexJob {
    const now = new Date();
    return {
      _id: targetKey(target),
      target_type: target.targetType,
      target_id: target.targetId,
      revision: randomUUID(),
      status: 'pending',
      attempts: 0,
      queued_at: now,
      available_at: now,
    };
  }

  async enqueue(target: AskTarget, session?: ClientSession): Promise<void> {
    await this.jobs
      .replaceOne({ _id: targetKey(target) }, this.pending(target), { upsert: true, session })
      .exec();
  }

  async backfill(signal?: AbortSignal): Promise<number> {
    await Promise.all([this.jobs.createIndexes(), this.passages.createIndexes()]);
    let queued = 0;
    for await (const target of this.sources.publicTargets()) {
      signal?.throwIfAborted();
      const key = targetKey(target);
      const existing = await this.jobs.findById(key).lean().exec();
      if (!existing) {
        const added = await this.jobs
          .updateOne({ _id: key }, { $setOnInsert: this.pending(target) }, { upsert: true })
          .exec();
        queued += added.upsertedCount;
      } else if (existing.status === 'failed' || existing.status === 'ready') {
        const source = await this.sources.current(target, true);
        if (!source || (existing.status === 'ready' && sourceHash(source) === existing.source_hash))
          continue;
        const result = await this.jobs
          .replaceOne(
            { _id: key, revision: existing.revision, status: existing.status },
            this.pending(target),
          )
          .exec();
        queued += result.modifiedCount;
      }
    }
    // An intervening release without indexing may have removed or hidden sources.
    const jobs = this.jobs.find({}, { target_type: 1, target_id: 1, revision: 1 }).lean().cursor();
    try {
      for await (const job of jobs) {
        signal?.throwIfAborted();
        if (
          await this.sources.current(
            { targetType: job.target_type, targetId: job.target_id },
            false,
          )
        )
          continue;
        await this.transactions.runInTransaction(async (session) => {
          const removed = await this.jobs
            .deleteOne({ _id: job._id, revision: job.revision }, { session })
            .exec();
          if (removed.deletedCount)
            await this.passages.deleteMany({ target_key: job._id }, { session }).exec();
        });
      }
    } finally {
      await jobs.close();
    }
    return queued;
  }

  async remove(targetType: TargetType, targetId: string, session?: ClientSession): Promise<void> {
    const key = targetKey({ targetType, targetId });
    await this.jobs.deleteOne({ _id: key }, { session }).exec();
    await this.passages.deleteMany({ target_key: key }, { session }).exec();
  }
}
