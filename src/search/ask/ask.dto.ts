import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsEnum,
  IsIn,
  IsMongoId,
  IsOptional,
  IsString,
  Length,
  ValidateNested,
} from 'class-validator';
import { TargetType } from '../../common/enums/target-type.enum';
import { SEARCH_SCOPES, type SearchScope } from '../dto/search.dto';
import { CANDIDATE_LIMIT, targetKey } from './ask.types';

class AskTargetDto {
  @IsEnum(TargetType)
  targetType!: TargetType;

  @IsMongoId()
  @Transform(({ value }) => (typeof value === 'string' ? value.toLowerCase() : value))
  targetId!: string;
}

export class AskDto {
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @Length(1, 2000)
  question!: string;

  @IsOptional()
  @IsIn(SEARCH_SCOPES)
  scope?: SearchScope;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(CANDIDATE_LIMIT)
  @ArrayUnique((target: AskTargetDto | null) => target && targetKey(target))
  @ValidateNested({ each: true })
  @Type(() => AskTargetDto)
  contextTargets?: AskTargetDto[];
}
