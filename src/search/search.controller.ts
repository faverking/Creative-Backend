import {
  Body,
  Controller,
  Get,
  Post,
  Query,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { isIP } from 'node:net';
import type { Response } from 'express';
import { AskDto } from './ask/ask.dto';
import { AskService } from './ask/ask.service';
import { sendAskStream } from './ask/ask-stream';
import { Public } from '../common/decorators/public.decorator';
import { FeaturedQueryDto, FullTextSearchDto, QuickSearchDto } from './dto/search.dto';
import { SearchService } from './search.service';

@Controller('search')
export class SearchController {
  constructor(
    private readonly searchService: SearchService,
    private readonly askService: AskService,
    private readonly config: ConfigService,
  ) {}

  @Public()
  @Post('ask')
  @Throttle({
    default: {
      limit: 10,
      ttl: 60_000,
      getTracker: (req) => {
        const peer: string = req.socket.remoteAddress ?? '';
        const forwarded =
          String(req.headers['x-forwarded-for'] ?? '')
            .split(',')
            .pop()
            ?.trim() ?? '';
        return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer) && isIP(forwarded)
          ? forwarded
          : peer;
      },
    },
  })
  ask(@Body() input: AskDto, @Res() response: Response) {
    if (!this.config.get<boolean>('ASK_ENABLED', true))
      throw new ServiceUnavailableException('站内问答尚未开放');
    return sendAskStream(this.askService, input, response);
  }

  @Public()
  @Get('fulltext')
  fullText(@Query() query: FullTextSearchDto) {
    return this.searchService.fullTextSearch(query);
  }

  @Public()
  @Get('quick')
  quick(@Query() query: QuickSearchDto) {
    return this.searchService.quickSearch(query);
  }

  @Public()
  @Get('featured')
  featured(@Query() query: FeaturedQueryDto) {
    return this.searchService.featured(query);
  }

  @Public()
  @Get()
  search(@Query() query: FullTextSearchDto) {
    return this.searchService.fullTextSearch(query);
  }
}
