import { Module } from '@nestjs/common';
// PaymentsModule must export PaymentsService.
import { PaymentsModule } from '../payments/payments.module';
import { ChargesService } from './charges.service';
import { EstateDuesController } from './estate_dues.controller';
import { InvoicesService } from './invoices.service';
import { UnitsService } from './units.service';

@Module({
  imports: [PaymentsModule],
  controllers: [EstateDuesController],
  providers: [UnitsService, ChargesService, InvoicesService],
})
export class EstateDuesModule {}