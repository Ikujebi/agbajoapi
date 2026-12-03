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
import { IsDateString, IsOptional } from 'class-validator';

import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import {
  AuthUser,
  CurrentUser,
} from '../common/decorators/current-user.decorator';
import { ReceiptsService } from './receipts.service';

export class StatementQueryDto {
  /** Start of the period. Defaults to 1 January of the year of "to". */
  @IsOptional()
  @IsDateString()
  from?: string;

  /** End of the period. Defaults to now. */
  @IsOptional()
  @IsDateString()
  to?: string;
}

const pdf = (file: { filename: string; buffer: Buffer }) =>
  new StreamableFile(file.buffer, {
    type: 'application/pdf',
    disposition: `attachment; filename="${file.filename}"`,
    length: file.buffer.length,
  });

@UseGuards(JwtAuthGuard)
@Controller()
export class ReceiptsController {
  constructor(private readonly receipts: ReceiptsService) {}

  /**
   * GET /api/receipts/:id/pdf
   * :id is the payment record id, found in the "payments" list of an invoice.
   */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get('receipts/:id/pdf')
  async receipt(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return pdf(await this.receipts.receiptPdf(user, id));
  }

  /** GET /api/units/:id/statement?from=&to= (the same data, as JSON for the app) */
  @Get('units/:id/statement')
  statement(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: StatementQueryDto,
  ) {
    return this.receipts.statementData(user, id, query.from, query.to);
  }

  /** GET /api/units/:id/statement/pdf?from=&to= */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get('units/:id/statement/pdf')
  async statementPdf(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: StatementQueryDto,
  ) {
    return pdf(await this.receipts.statementPdf(user, id, query.from, query.to));
  }

  /** GET /api/organizations/:orgId/dues/report/pdf (needs dues.view) */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Get('organizations/:orgId/dues/report/pdf')
  async report(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
  ) {
    return pdf(await this.receipts.reportPdf(user, orgId));
  }
}

/** Open to anyone, so a receipt can be checked without signing in. */
@Controller('receipts')
export class ReceiptVerificationController {
  constructor(private readonly receipts: ReceiptsService) {}

  /** GET /api/receipts/verify/:number */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get('verify/:number')
  verify(@Param('number') number: string) {
    return this.receipts.verify(number);
  }
}
