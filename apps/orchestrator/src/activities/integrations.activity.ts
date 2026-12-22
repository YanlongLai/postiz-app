import { Injectable } from '@nestjs/common';
import { Activity, ActivityMethod } from 'nestjs-temporal-core';
import { Context } from '@temporalio/activity';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { Integration } from '@prisma/client';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';

// The Temporal attempt of the running activity (1 outside an activity).
const currentAttempt = () => {
  try {
    return Context.current().info.attempt;
  } catch {
    return 1;
  }
};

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

  // DappGo patch: the two activities of refreshTokenWorkflowV2. Inputs and
  // results are stored in the workflow history, so they carry ids, a flag and
  // an expiry time, never the channel row with its tokens.
  @ActivityMethod()
  async refreshCycleState(
    id: string,
    orgId: string
  ): Promise<{ live: boolean; expiresAt: number }> {
    const integration = await this._integrationService.getIntegrationById(orgId, id);
    return {
      live:
        !!integration &&
        !integration.deletedAt &&
        !integration.inBetweenSteps &&
        !integration.refreshNeeded,
      expiresAt: integration?.tokenExpiration?.getTime() ?? 0,
    };
  }

  // A passing provider error is thrown (Temporal retries it) instead of
  // flagging the channel; only a definitive OAuth answer flags it. The channel
  // is read here on every attempt, so a retry never uses old tokens and ends
  // when the channel was deleted or flagged meanwhile.
  @ActivityMethod()
  async refreshTokenForCycle(id: string, orgId: string): Promise<boolean> {
    if (!(await this.refreshCycleState(id, orgId)).live) {
      return false;
    }
    return !!(await this._refreshIntegrationService.refresh(
      await this._integrationService.getIntegrationById(orgId, id),
      '',
      { cycle: true, attempt: currentAttempt() }
    ));
  }

  @ActivityMethod()
  async encryptStoredTokens(afterId?: string) {
    return this._integrationService.encryptStoredTokens(afterId);
  }
}
