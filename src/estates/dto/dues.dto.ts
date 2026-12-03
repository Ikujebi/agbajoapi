import { ChargeFrequency, ChargeType, InvoiceStatus } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

// ---------- units ----------

export class UnitInputDto {
  @IsString()
  @MinLength(1)
  @MaxLength(30)
  unitNumber!: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  building?: string;

  /** For example "3-bedroom flat" or "duplex". Charges can target a unit type. */
  @IsOptional()
  @IsString()
  @MaxLength(50)
  unitType?: string;
}

export class CreateUnitsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => UnitInputDto)
  units!: UnitInputDto[];
}

export class UpdateUnitDto {
  @IsOptional()
  @IsString()
  @MaxLength(50)
  building?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  unitType?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class SetOwnerDto {
  /** Leave out to clear the owner. */
  @IsOptional()
  @IsUUID()
  userId?: string;
}

export class AddOccupantDto {
  @IsUUID()
  userId!: string;

  /** The primary occupant is the person invoices are addressed to. */
  @IsOptional()
  @IsBoolean()
  isPrimary?: boolean;
}

export class UnitQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(50)
  q?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  building?: string;
}

// ---------- charges ----------

export class CreateChargeDto {
  @IsString()
  @MinLength(3)
  @MaxLength(100)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  /** DUES are regular service charges. A LEVY is a one-off special collection. */
  @IsEnum(ChargeType)
  type!: ChargeType;

  /** Naira per unit. */
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(1_000_000_000)
  amount!: number;

  @IsEnum(ChargeFrequency)
  frequency!: ChargeFrequency;

  /** Day of the month payment is due, 1 to 28. Required for recurring charges. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(28)
  dueDay?: number;

  /** Required for one-off levies. */
  @IsOptional()
  @IsDateString()
  dueDate?: string;

  /** Defaults to now. */
  @IsOptional()
  @IsDateString()
  startsOn?: string;

  @IsOptional()
  @IsDateString()
  endsOn?: string;

  /** Only bill units of this type, for example "duplex". */
  @IsOptional()
  @IsString()
  @MaxLength(50)
  unitType?: string;
}

export class UpdateChargeDto {
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  /** Applies to invoices created from now on. Existing invoices keep their amount. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(1_000_000_000)
  amount?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(28)
  dueDay?: number;

  @IsOptional()
  @IsDateString()
  endsOn?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

// ---------- invoices ----------

export class InvoiceQueryDto {
  @IsOptional()
  @IsEnum(InvoiceStatus)
  status?: InvoiceStatus;

  @IsOptional()
  @IsUUID()
  chargeId?: string;

  @IsOptional()
  @IsUUID()
  unitId?: string;

  /** Unpaid or part-paid and past the due date. */
  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  overdue?: boolean;

  @IsOptional()
  @IsUUID()
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class ManualPaymentDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(1_000_000_000)
  amount!: number;

  @IsIn(['CASH', 'BANK_TRANSFER', 'OTHER'])
  method!: 'CASH' | 'BANK_TRANSFER' | 'OTHER';

  /** Transfer reference or receipt number. Each reference can be used once per invoice. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;

  @IsOptional()
  @IsDateString()
  paidAt?: string;
}

export class PayInvoiceDto {
  /** Leave out to pay the full balance. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(100)
  @Max(1_000_000_000)
  amount?: number;
}

export class VoidInvoiceDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}