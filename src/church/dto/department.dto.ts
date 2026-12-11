import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

export class CreateDepartmentDto {
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  /** Display name of the person who leads it, for example "Sis. Ada". */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  leaderName?: string;
}

export class UpdateDepartmentDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  leaderName?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class DepartmentQueryDto {
  /** Admins can include departments that have been switched off. */
  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  includeInactive?: boolean;
}

export class AddDepartmentMemberDto {
  @IsUUID()
  userId!: string;

  /** For example "Choir director" or "Usher". */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  role?: string;
}

export class SetDepartmentRoleDto {
  @IsString()
  @MaxLength(60)
  role!: string;
}

export class AnnounceDto {
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  title!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(1000)
  message!: string;
}
