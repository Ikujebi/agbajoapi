import {
  Body,
  Controller,
  FileTypeValidator,
  Get,
  MaxFileSizeValidator,
  Param,
  ParseFilePipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';

import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import {
  AuthUser,
  CurrentUser,
} from '../common/decorators/current-user.decorator';
import { TicketsService } from './tickets.service';
import {
  CommentDto,
  CreateTicketDto,
  MyTicketQueryDto,
  TicketQueryDto,
  UpdateTicketDto,
} from './dto/ticket.dto';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

@UseGuards(JwtAuthGuard)
@Controller()
export class TicketsController {
  constructor(private readonly tickets: TicketsService) {}

  // ---------- raise and read ----------

  /** POST /api/organizations/:orgId/tickets */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('organizations/:orgId/tickets')
  create(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Body() dto: CreateTicketDto,
  ) {
    return this.tickets.create(user, orgId, dto);
  }

  /** GET /api/organizations/:orgId/tickets (staff queue) */
  @Get('organizations/:orgId/tickets')
  list(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query() query: TicketQueryDto,
  ) {
    return this.tickets.list(user, orgId, query);
  }

  /** GET /api/organizations/:orgId/tickets/summary (staff) */
  @Get('organizations/:orgId/tickets/summary')
  summary(
    @CurrentUser() user: AuthUser,
    @Param('orgId', ParseUUIDPipe) orgId: string,
  ) {
    return this.tickets.summary(user, orgId);
  }

  /** Declared before :id so "mine" is not read as an id. */
  @Get('tickets/mine')
  mine(@CurrentUser() user: AuthUser, @Query() query: MyTicketQueryDto) {
    return this.tickets.mine(user, query);
  }

  @Get('tickets/:id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.tickets.get(user, id);
  }

  // ---------- staff ----------

  /** PATCH /api/tickets/:id  { status?, priority?, category?, assigneeId? } */
  @Patch('tickets/:id')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateTicketDto,
  ) {
    return this.tickets.update(user, id, dto);
  }

  // ---------- conversation ----------

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('tickets/:id/comments')
  comment(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CommentDto,
  ) {
    return this.tickets.comment(user, id, dto);
  }

  /** POST /api/tickets/:id/images (multipart, field name "file") */
  @Post('tickets/:id/images')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: MAX_IMAGE_BYTES } }),
  )
  addImage(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile(
      new ParseFilePipe({
        validators: [
          new MaxFileSizeValidator({ maxSize: MAX_IMAGE_BYTES }),
          new FileTypeValidator({ fileType: /^image\/(jpeg|png|webp|avif)$/ }),
        ],
      }),
    )
    file: Express.Multer.File,
  ) {
    return this.tickets.addImage(user, id, file);
  }

  /** The person who raised a resolved ticket says it is not fixed. */
  @Post('tickets/:id/reopen')
  reopen(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.tickets.reopen(user, id);
  }

  /** Withdraws or closes a ticket. */
  @Post('tickets/:id/close')
  close(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.tickets.close(user, id);
  }
}
