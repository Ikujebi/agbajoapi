import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller';
import { AdminManageService } from './admin-manage.service';
import { AdminStatsService } from './admin-stats.service';

@Module({
  controllers: [AdminController],
  providers: [AdminStatsService, AdminManageService],
})
export class AdminModule {}
