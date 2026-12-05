import { Module } from '@nestjs/common';
import { SensorSessionModule } from '../sensor-session/sensor-session.module';
import { DriveSessionModule } from '../drive-session/drive-session.module';
import { AutomationService } from './automation.service';

@Module({
  imports: [SensorSessionModule, DriveSessionModule],
  providers: [AutomationService],
})
export class AutomationModule {}
