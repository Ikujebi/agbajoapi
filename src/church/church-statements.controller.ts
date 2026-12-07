import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import {
  AuthUser,
  CurrentUser,
} from '../common/decorators/current-user.decorator';
import { ChurchStatementsService } from './church-statements.service';

export class GivingStatementQueryDto {
  /** Calendar year, for example 2026. Defaults to the current year. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year?: number;
}

const pdf = (file: { filename: string; buffer: Buffer }) =>
  new StreamableFile(file.buffer, {
    type: 'application/pdf',
    disposition: `attachment; filename="${file.filename}"`,
    length: file.buffer.length,
  });

@UseGuards(JwtAuthGuard)
@Controller()
export class ChurchStatementsController {
  constructor(private readonly statements: ChurchStatementsService) {}

  /** GET /api/organizations/:orgId/giving/statement?year= (your own, as JSON) */
  @Get('organizations/:orgId/giving/statement')
  mine(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query() query: GivingStatementQueryDto,
  ) {
    return this.statements.mine(user, orgId, query.year);
  }

  /** GET /api/organizations/:orgId/giving/statement/pdf?year= (your own, as a PDF) */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get('organizations/:orgId/giving/statement/pdf')
  async minePdf(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query() query: GivingStatementQueryDto,
  ) {
    return pdf(await this.statements.minePdf(user, orgId, query.year));
  }

  /**
   * GET /api/organizations/:orgId/members/:userId/giving-statement/pdf?year=
   * For treasurers (giving.manage). Anonymous gifts are left out.
   */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get('organizations/:orgId/members/:userId/giving-statement/pdf')
  async memberPdf(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('userId', ParseUUIDPipe) memberUserId: string,
    @Query() query: GivingStatementQueryDto,
  ) {
    return pdf(
      await this.statements.forMemberPdf(user, orgId, memberUserId, query.year),
    );
  }
}
