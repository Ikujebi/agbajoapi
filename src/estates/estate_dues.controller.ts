import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import {
  AuthUser,
  CurrentUser,
} from '../common/decorators/current-user.decorator';
import { PaymentsService } from '../payments/payments.service';
import { ChargesService } from './charges.service';
import { InvoicesService } from './invoices.service';
import { UnitsService } from './units.service';
import {
  AddOccupantDto,
  CreateChargeDto,
  CreateUnitsDto,
  InvoiceQueryDto,
  ManualPaymentDto,
  PayInvoiceDto,
  SetOwnerDto,
  UnitQueryDto,
  UpdateChargeDto,
  UpdateUnitDto,
  VoidInvoiceDto,
} from './dto/dues.dto';

@UseGuards(JwtAuthGuard)
@Controller()
export class EstateDuesController {
  constructor(
    private readonly units: UnitsService,
    private readonly charges: ChargesService,
    private readonly invoices: InvoicesService,
    private readonly payments: PaymentsService,
  ) {}

  // ---------- units ----------

  @Post('organizations/:orgId/units')
  createUnits(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Body() dto: CreateUnitsDto,
  ) {
    return this.units.create(user, orgId, dto);
  }

  @Get('organizations/:orgId/units')
  listUnits(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query() query: UnitQueryDto,
  ) {
    return this.units.list(user, orgId, query);
  }

  @Patch('units/:id')
  updateUnit(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateUnitDto,
  ) {
    return this.units.update(user, id, dto);
  }

  @Patch('units/:id/owner')
  setOwner(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetOwnerDto,
  ) {
    return this.units.setOwner(user, id, dto);
  }

  @Post('units/:id/occupants')
  addOccupant(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddOccupantDto,
  ) {
    return this.units.addOccupant(user, id, dto);
  }

  @Delete('occupancies/:id')
  endOccupancy(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.units.endOccupancy(user, id);
  }

  // ---------- charges ----------

  @Post('organizations/:orgId/charges')
  createCharge(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Body() dto: CreateChargeDto,
  ) {
    return this.charges.create(user, orgId, dto);
  }

  @Get('organizations/:orgId/charges')
  listCharges(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
  ) {
    return this.charges.list(user, orgId);
  }

  @Patch('charges/:id')
  updateCharge(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateChargeDto,
  ) {
    return this.charges.update(user, id, dto);
  }

  /** Bills units added since the last run, for the current period. */
  @Post('charges/:id/generate')
  generate(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.charges.generate(user, id);
  }

  // ---------- invoices: treasurer ----------

  @Get('organizations/:orgId/invoices')
  listInvoices(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query() query: InvoiceQueryDto,
  ) {
    return this.invoices.list(user, orgId, query);
  }

  @Get('organizations/:orgId/dues/summary')
  summary(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
  ) {
    return this.invoices.summary(user, orgId);
  }

  @Post('invoices/:id/payments')
  recordPayment(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ManualPaymentDto,
  ) {
    return this.invoices.recordPayment(user, id, dto);
  }

  @Post('invoices/:id/void')
  voidInvoice(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VoidInvoiceDto,
  ) {
    return this.invoices.voidInvoice(user, id, dto);
  }

  // ---------- invoices: residents ----------

  /** Declared before :id so "mine" is not read as an id. */
  @Get('invoices/mine')
  mine(@CurrentUser() user: AuthUser, @Query() query: InvoiceQueryDto) {
    return this.invoices.mine(user, query);
  }

  @Get('invoices/:id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.get(user, id);
  }

  /** Starts a Paystack payment. Pay the full balance, or send an amount to part-pay. */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('invoices/:id/pay')
  pay(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PayInvoiceDto,
  ) {
    return this.payments.initializeDues(user, id, dto.amount);
  }
}