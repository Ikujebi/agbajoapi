import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';

import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { SuperAdminGuard } from '../common/guards/super-admin.guard';
import {
  AuthUser,
  CurrentUser,
} from '../common/decorators/current-user.decorator';
import { AdminManageService } from './admin-manage.service';
import { AdminStatsService } from './admin-stats.service';
import {
  AdminOrgQueryDto,
  AdminUserQueryDto,
  AuditQueryDto,
  SetUserStatusDto,
  StatsQueryDto,
  UpdateOrgAdminDto,
} from './dto/admin.dto';

/** Every route here is for platform super admins only. */
@UseGuards(JwtAuthGuard, SuperAdminGuard)
@Controller('admin')
export class AdminController {
  constructor(
    private readonly stats: AdminStatsService,
    private readonly manage: AdminManageService,
  ) {}

  // ---------- numbers ----------

  /** GET /api/admin/stats/overview */
  @Get('stats/overview')
  overview() {
    return this.stats.overview();
  }

  /** GET /api/admin/stats/signups?days=30 */
  @Get('stats/signups')
  signups(@Query() query: StatsQueryDto) {
    return this.stats.signups(query.days);
  }

  /** GET /api/admin/stats/payments?days=30 */
  @Get('stats/payments')
  payments(@Query() query: StatsQueryDto) {
    return this.stats.payments(query.days);
  }

  // ---------- users ----------

  /** GET /api/admin/users?q=&status=active|inactive&cursor= */
  @Get('users')
  listUsers(@Query() query: AdminUserQueryDto) {
    return this.manage.listUsers(query);
  }

  @Get('users/:id')
  getUser(@Param('id', ParseUUIDPipe) id: string) {
    return this.manage.getUser(id);
  }

  /** PATCH /api/admin/users/:id/status  { isActive } */
  @Patch('users/:id/status')
  setUserStatus(
    @CurrentUser() admin: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetUserStatusDto,
  ) {
    return this.manage.setUserStatus(admin, id, dto);
  }

  // ---------- organizations ----------

  /** GET /api/admin/organizations?type=&q=&verified=&active= */
  @Get('organizations')
  listOrganizations(@Query() query: AdminOrgQueryDto) {
    return this.manage.listOrganizations(query);
  }

  /** PATCH /api/admin/organizations/:id  { isVerified?, isActive? } */
  @Patch('organizations/:id')
  updateOrganization(
    @CurrentUser() admin: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateOrgAdminDto,
  ) {
    return this.manage.updateOrganization(admin, id, dto);
  }

  // ---------- audit trail ----------

  /** GET /api/admin/audit-logs?organizationId=&actorId=&entityType=&action= */
  @Get('audit-logs')
  auditLogs(@Query() query: AuditQueryDto) {
    return this.manage.auditLogs(query);
  }
}
