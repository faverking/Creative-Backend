import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'node:crypto';
import type { ClientSession, Model } from 'mongoose';
import { setTimeout as delay } from 'node:timers/promises';
import { MongoTransactionService } from '../../infra/database/mongo-transaction.service';
import { runAgentAttempt } from '../../infra/agent-sdk/run-attempt';
import { ASK_JOB, ASK_PASSAGE, type IndexedPassage, type IndexJob } from './ask-index.schema';
import { indexTerms, normalizeName, sourceHash, sourcePassages } from './passage';
import { PublicSourceRepository } from './public-source.repository';
import type { SourcePassage } from './ask.types';

const BATCH = 64;
const LEASE_MS = 90_000;

@Injectable()
export class AskIndexWorker {
  private readonly logger = new Logger(AskIndexWorker.name);

  constructor(
    @InjectModel(ASK_JOB) private readonly jobs: Model<IndexJob>,
    @InjectModel(ASK_PASSAGE) private readonly rows: Model<IndexedPassage>,
    private readonly sources: PublicSourceRepository,
    private readonly transactions: MongoTransactionService,
  ) {}

  async workOne(stop: AbortSignal): Promise<boolean> {
    const due = { status: { $in: ['pending', 'running'] }, available_at: { $lte: new Date() } };
    const job = await this.jobs.findOne(due).sort({ available_at: 1, _id: 1 }).lean().exec();
    if (!job) return false;
    const identity = { _id: job._id, revision: job.revision };
    const token = randomUUID();
    const owned = { ...identity, token, status: 'running' };
    const leaseEnd = () => new Date(Date.now() + LEASE_MS);
    const changeStatus = async (status: 'pending' | 'failed', reason: string) => {
      const result = await this.jobs
        .updateOne(owned, {
          $set: { status, reason, available_at: new Date(Date.now() + 1000 * (job.attempts + 1)) },
          $unset: { token: 1 },
        })
        .exec();
      if (result.modifiedCount)
        this.logger.warn({ event: 'ask_index_attempt', key: job._id, status, reason });
    };
    // Touch the job inside the same transaction as every passage write. A superseding edit,
    // deletion or lease claim then either wins the write conflict or invalidates this token.
    const withLease = async (operation: (session?: ClientSession) => Promise<void>) => {
      await this.transactions.runInTransaction(async (session) => {
        const held = await this.jobs
          .updateOne(owned, { $set: { available_at: leaseEnd() } }, { session })
          .exec();
        if (!held.matchedCount) throw new Error('index_lease_lost');
        await operation(session);
      });
    };
    let resumeAt = job.checkpoint ?? 0;
    await runAgentAttempt(
      {
        begin: async () => {
          const claimed = await this.jobs
            .updateOne(
              { ...identity, ...due, attempts: job.attempts },
              {
                $set: { token, status: 'running', available_at: leaseEnd() },
                $inc: { attempts: 1 },
              },
            )
            .exec();
          return claimed.modifiedCount ? token : null;
        },
        get: async () => ({ status: (await this.jobs.exists(owned)) ? 'running' : 'cancelled' }),
        step: async (_id, name) => (Number(name) <= resumeAt ? true : undefined),
        checkpoint: async (_id, _token, name) => {
          const saved = await this.jobs
            .updateOne(owned, { $max: { checkpoint: Number(name) } })
            .exec();
          if (!saved.matchedCount) throw new Error('index_lease_lost');
        },
        retry: (_id, _token, reason) => changeStatus('pending', reason),
        fail: (_id, _token, reason) => changeStatus(stop.aborted ? 'pending' : 'failed', reason),
      },
      job._id,
      {
        stop,
        lastAttempt: job.attempts >= 2 && !stop.aborted,
        timeoutMs: 75_000,
        retryable: () => true,
        failureCode: (_err, timedOut) => (timedOut ? 'timeout' : 'index_failed'),
      },
      async ({ checkpoint, signal }) => {
        const source = await this.sources.current(
          { targetType: job.target_type, targetId: job.target_id },
          true,
        );
        const fingerprint = source && sourceHash(source);
        if (fingerprint && job.source_hash !== fingerprint) {
          // An earlier release can edit the source without issuing a new revision.
          // Its old checkpoints and partially written passages must be reset together.
          resumeAt = 0;
          await withLease(async (session) => {
            if (job.attempts > 0) {
              await this.rows
                .deleteMany({ target_key: job._id, revision: job.revision }, { session })
                .exec();
            }
            await this.jobs
              .updateOne(
                owned,
                {
                  $set: { source_hash: fingerprint },
                  $unset: { checkpoint: 1 },
                },
                { session },
              )
              .exec();
          });
        }
        let number = 0;
        let batch: SourcePassage[] = [];
        const flush = async () => {
          await checkpoint(String(++number), async () => {
            const records = batch.map((p) => ({
              ...p,
              target_key: job._id,
              target_type: job.target_type,
              revision: job.revision,
              terms: indexTerms(p.text),
              ...(p.field === 'title' && { name_key: normalizeName(p.text) }),
            }));
            await withLease(async (session) => {
              await this.rows.bulkWrite(
                records.map((row) => ({
                  updateOne: {
                    filter: {
                      target_key: job._id,
                      revision: job.revision,
                      field: row.field,
                      position: row.position,
                    },
                    update: { $set: row },
                    upsert: true,
                  },
                })),
                { session },
              );
            });
            return true;
          });
          batch = [];
        };
        if (source) {
          for (const p of sourcePassages(source)) {
            batch.push(p);
            if (batch.length === BATCH) await flush();
          }
          if (batch.length) await flush();
        }
        signal.throwIfAborted();
        await withLease(async (session) => {
          await this.rows
            .deleteMany(
              {
                target_key: job._id,
                ...(source && { revision: { $ne: job.revision } }),
              },
              { session },
            )
            .exec();
          if (source) {
            await this.jobs
              .updateOne(
                owned,
                {
                  $set: { status: 'ready' },
                  $unset: { token: 1, reason: 1 },
                },
                { session },
              )
              .exec();
          } else {
            await this.jobs.deleteOne(owned, { session }).exec();
          }
        });
      },
    );
    return true;
  }

  async run(signal: AbortSignal) {
    let nextReport = 0;
    while (!signal.aborted) {
      try {
        if (Date.now() >= nextReport) {
          const oldest = await this.jobs
            .findOne({ status: { $in: ['pending', 'running'] } })
            .sort({ queued_at: 1 })
            .lean()
            .exec();
          this.logger.log({
            event: 'ask_index_backlog',
            oldestMs: oldest ? Date.now() - oldest.queued_at.getTime() : 0,
          });
          nextReport = Date.now() + 60_000;
        }
        if (await this.workOne(signal)) continue;
      } catch (error) {
        if (!signal.aborted)
          this.logger.warn({
            event: 'ask_index_retry',
            error: error instanceof Error ? error.name : 'unknown',
          });
      }
      await delay(1000, undefined, { signal }).catch(() => undefined);
    }
  }
}
