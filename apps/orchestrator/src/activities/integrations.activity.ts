import { Injectable } from '@nestjs/common';
import { Activity, ActivityMethod } from 'nestjs-temporal-core';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { Integration } from '@prisma/client';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';

@Injectable()
@Activity()
export class IntegrationsActivity {
  constructor(
    private _integrationService: IntegrationService,
    private _refreshIntegrationService: RefreshIntegrationService
  ) {}

  @ActivityMethod()
  async getIntegrationsById(id: string, orgId: string) {
    return this._integrationService.getIntegrationById(orgId, id);
  }

  async refreshToken(integration: Integration) {
    return this._refreshIntegrationService.refresh(
      await this._integrationService.decryptTokens(integration)
    );
  }

  // DappGo patch: the refresh cycle's own activity (the cycle used the
  // publish path's refreshToken). Returns only whether the refresh worked,
  // never the tokens: an activity result is stored in the workflow history.
  // A passing provider error is thrown (Temporal retries it) instead of
  // flagging the channel; only a definitive OAuth answer flags it.
  @ActivityMethod()
  async refreshTokenForCycle(integration: Integration): Promise<boolean> {
    return !!(await this._refreshIntegrationService.refresh(
      await this._integrationService.decryptTokens(integration),
      '',
      { cycle: true }
    ));
  }

  @ActivityMethod()
  async encryptStoredTokens(afterId?: string) {
    return this._integrationService.encryptStoredTokens(afterId);
  }
}
