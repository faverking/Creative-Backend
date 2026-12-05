import { Schema } from 'mongoose';
import type { TargetType } from '../../common/enums/target-type.enum';
import type { EvidenceField } from './ask.types';

export interface IndexJob {
  _id: string;
  target_type: TargetType;
  target_id: string;
  revision: string;
  status: 'pending' | 'running' | 'ready' | 'failed';
  attempts: number;
  available_at: Date;
  queued_at: Date;
  token?: string;
  checkpoint?: number;
  source_hash?: string;
  reason?: string;
}

export interface IndexedPassage {
  target_key: string;
  target_type: TargetType;
  revision: string;
  field: EvidenceField;
  position: number;
  text: string;
  terms: string[];
  name_key?: string;
}

export const ASK_JOB = 'AskIndexJob';
export const ASK_PASSAGE = 'AskPassage';
export const jobSchema = new Schema<IndexJob>(
  {
    _id: String,
    target_type: String,
    target_id: String,
    revision: String,
    status: String,
    attempts: Number,
    available_at: Date,
    queued_at: Date,
    token: String,
    checkpoint: Number,
    source_hash: String,
    reason: String,
  },
  { collection: 'ask_index_jobs', versionKey: false },
);
jobSchema.index({ status: 1, available_at: 1 });

export const passageSchema = new Schema<IndexedPassage>(
  {
    target_key: String,
    target_type: String,
    revision: String,
    field: String,
    position: Number,
    text: String,
    terms: [String],
    name_key: String,
  },
  { collection: 'ask_passages', versionKey: false },
);
passageSchema.index({ target_key: 1, revision: 1, field: 1, position: 1 }, { unique: true });
passageSchema.index({ terms: 1, target_type: 1 });
passageSchema.index({ name_key: 1, target_type: 1 }, { sparse: true });
