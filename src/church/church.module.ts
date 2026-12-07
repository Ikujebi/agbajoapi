import { Module } from '@nestjs/common';

import { PaymentsModule } from '../payments/payments.module';

import { ChurchAccessService } from './church-access.service';
import { ChurchEventsService } from './church-events.service';
import { ChurchGivingService } from './dto/church-giving.service';
import { ChurchController } from './church.controller';
import { ChurchStatementsController } from './church-statements.controller';
import { ChurchStatementsService } from './church-statements.service';
import { DocumentsModule } from '../documents/documents.module';

@Module({
  imports: [PaymentsModule, DocumentsModule],
  controllers: [
    ChurchController,
    ChurchStatementsController,
  ],
  providers: [
    ChurchAccessService,
    ChurchEventsService,
    ChurchGivingService,
    ChurchStatementsService,
  ],
})
export class ChurchModule {}