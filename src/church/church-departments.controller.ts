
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

import { ChurchDepartmentsService } from './church-departments.service';

import {
  AddDepartmentMemberDto,
  AnnounceDto,
  CreateDepartmentDto,
  DepartmentQueryDto,
  SetDepartmentRoleDto,
  UpdateDepartmentDto,
} from './dto/department.dto';

@UseGuards(JwtAuthGuard)
@Controller()
export class ChurchDepartmentsController {
  constructor(
    private readonly departments: ChurchDepartmentsService,
  ) {}

  // ---------- departments ----------

  @Post('organizations/:orgId/departments')
  create(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Body() dto: CreateDepartmentDto,
  ) {
    return this.departments.create(user, orgId, dto);
  }

  @Get('organizations/:orgId/departments')
  list(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query() query: DepartmentQueryDto,
  ) {
    return this.departments.list(
      user,
      orgId,
      query.includeInactive ?? false,
    );
  }

    @Get('departments/:id')
  getOne(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.departments.getOne(user, id);
  }

  @Get('organizations/:orgId/departments/mine')
  mine(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
  ) {
    return this.departments.mine(user, orgId);
  }

  @Patch('departments/:id')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDepartmentDto,
  ) {
    return this.departments.update(user, id, dto);
  }

  /**
   * Departments are deactivated rather than permanently deleted.
   */
  @Delete('departments/:id')
  deactivate(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.departments.deactivate(user, id);
  }

  // ---------- members ----------

  @Get('departments/:id/members')
  members(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.departments.members(user, id);
  }

    @Delete('departments/:id/membership')
  leave(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.departments.leave(user, id);
  }
  
  /**
   * An administrator adds an approved organization member.
   */
  @Post('departments/:id/members')
  addMember(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddDepartmentMemberDto,
  ) {
    return this.departments.addMember(user, id, dto);
  }

  /**
   * An administrator changes a department member's role.
   */
  @Patch('departments/:id/members/:userId/role')
  setRole(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId', ParseUUIDPipe) memberUserId: string,
    @Body() dto: SetDepartmentRoleDto,
  ) {
    return this.departments.setRole(
      user,
      id,
      memberUserId,
      dto,
    );
  }

  /**
   * An administrator removes a member, or a member leaves themselves.
   */
  @Delete('departments/:id/members/:userId')
  removeMember(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId', ParseUUIDPipe) memberUserId: string,
  ) {
    return this.departments.removeMember(
      user,
      id,
      memberUserId,
    );
  }

  // ---------- announcements ----------

  @Post('departments/:id/announcements')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  announce(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AnnounceDto,
  ) {
    return this.departments.announce(user, id, dto);
  }
}
