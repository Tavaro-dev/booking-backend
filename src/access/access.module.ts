import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module.js';
import { AccessController } from './access.controller.js';
import { AccessService } from './access.service.js';

@Module({
  imports: [PrismaModule],
  controllers: [AccessController],
  providers: [AccessService],
})
export class AccessModule {}
