import type { TargetType } from '../../common/enums/target-type.enum';

export type EvidenceField = 'title' | 'summary' | 'author' | 'content';

export interface AskTarget {
  targetType: TargetType;
  targetId: string;
}

export interface PublicSource extends AskTarget {
  title: string;
  summary: string;
  authors: string[];
  content: string;
}

export interface SourcePassage {
  field: EvidenceField;
  position: number;
  text: string;
  sourceText?: string; // Full indexed passage when the offered excerpt is shorter.
}

export interface Candidate extends AskTarget {
  title: string;
  passages: SourcePassage[];
}

export interface Evidence extends AskTarget, SourcePassage {
  title: string;
}

export function targetKey(target: AskTarget): string {
  return target.targetType + ':' + target.targetId;
}

export const CANDIDATE_LIMIT = 8;
