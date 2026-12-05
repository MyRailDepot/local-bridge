import { Module } from '@nestjs/common';
import { BridgeGateway } from './bridge.gateway';
import { CentralModule } from '../central/central.module';
import { AuthModule } from '../auth/auth.module';
import { DriveSessionModule } from '../drive-session/drive-session.module';
import { SensorSessionModule } from '../sensor-session/sensor-session.module';

@Module({
  imports:   [CentralModule, AuthModule, DriveSessionModule, SensorSessionModule],
  providers: [BridgeGateway],
})
export class GatewayModule {}
