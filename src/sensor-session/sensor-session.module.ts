import { Module } from '@nestjs/common';
import { SensorSessionService } from './sensor-session.service';

@Module({
  providers: [SensorSessionService],
  exports:   [SensorSessionService],
})
export class SensorSessionModule {}
