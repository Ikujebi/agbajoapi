import { Module } from '@nestjs/common';

import { PaymentsModule } from '../payments/payments.module';
import { DocumentsModule } from '../documents/documents.module';

import { ChurchAccessService } from './church-access.service';
import { ChurchEventsService } from './church-events.service';
import { ChurchGivingService } from './dto/church-giving.service';
import { ChurchController } from './church.controller';
import { ChurchStatementsController } from './church-statements.controller';
import { ChurchStatementsService } from './church-statements.service';
import { ChurchDepartmentsController } from './church-departments.controller';
import { ChurchDepartmentsService } from './church-departments.service';

@Module({
  imports: [PaymentsModule, DocumentsModule],
  controllers: [
    ChurchController,
    ChurchStatementsController,
    ChurchDepartmentsController,
  ],
  providers: [
    ChurchAccessService,
    ChurchEventsService,
    ChurchGivingService,
    ChurchStatementsService,
    ChurchDepartmentsService,
  ],
})
export class ChurchModule {}
