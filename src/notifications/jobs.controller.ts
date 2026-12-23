import {
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { NotificationsService } from './notifications.service.js';

@ApiTags('jobs')
@ApiBearerAuth()
@Roles('ADMIN', 'SUPER_ADMIN')
@Controller({ path: 'admin/jobs', version: '1' })
export class JobsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get('failed')
  @ApiOperation({ summary: 'List failed notification jobs' })
  failed() {
    return this.notifications.listFailed();
  }

  @Post(':jobId/retry')
  @HttpCode(200)
  @ApiOperation({ summary: 'Retry a failed notification job' })
  async retry(@Param('jobId') jobId: string) {
    const result = await this.notifications.retryFailed(jobId);
    if (!result) {
      throw new NotFoundException('Job not found');
    }
    return result;
  }
}
