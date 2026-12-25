import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { Restaurant } from '../restaurants/entities/restaurant.entity.js';
import { GuestVerificationController } from './guest-verification.controller.js';
import { GuestVerificationService } from './guest-verification.service.js';

/** Orders only need the pure functions in guest-proof.ts, so nothing depends on this module. */
@Module({
  imports: [TypeOrmModule.forFeature([Restaurant]), AuthModule],
  controllers: [GuestVerificationController],
  providers: [GuestVerificationService],
})
export class GuestVerificationModule {}
