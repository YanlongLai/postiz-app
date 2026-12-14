import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { Integration } from '@prisma/client';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import {
  AuthTokenDetails,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { TemporalService } from 'nestjs-temporal-core';
import { timer } from '@gitroom/helpers/utils/timer';

@Injectable()
export class RefreshIntegrationService {
  constructor(
    private _integrationManager: IntegrationManager,
    @Inject(forwardRef(() => IntegrationService))
    private _integrationService: IntegrationService,
    private _temporalService: TemporalService
  ) {}
  async refresh(
    integration: Integration,
    cause = '',
    markOnFailure = true
  ): Promise<false | AuthTokenDetails> {
    const socialProvider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    const remaining = integration.tokenExpiration
      ? new Date(integration.tokenExpiration).getTime() - Date.now()
      : 0;
    // Threads stores a 58-day lifetime. A publish may have refreshed the token
    // while the cron slept on its old deadline: another background refresh
    // within 24 hours would be rejected. Explicit token-error recovery still
    // gets one attempt, even if the stored expiry was inaccurate.
    if (
      integration.providerIdentifier === 'threads' &&
      !cause &&
      remaining > 57 * 24 * 60 * 60 * 1000
    ) {
      return {
        id: integration.internalId,
        name: integration.name,
        username: integration.profile || '',
        accessToken: integration.token,
        refreshToken: integration.refreshToken,
        expiresIn: Math.floor(remaining / 1000),
      };
    }

    const refresh = await this.refreshProcess(
      integration,
      socialProvider,
      cause,
      markOnFailure
    );

    if (!refresh) {
      return false as const;
    }

    await this._integrationService.createOrUpdateIntegration(
      undefined,
      !!socialProvider.oneTimeToken,
      integration.organizationId,
      integration.name,
      integration.picture!,
      'social',
      integration.internalId,
      integration.providerIdentifier,
      refresh.accessToken,
      refresh.refreshToken,
      refresh.expiresIn
    );

    return refresh;
  }

  public async setBetweenSteps(
    integration: Integration,
    cause = '',
    error = ''
  ) {
    await this._integrationService.setBetweenRefreshSteps(integration.id);
    await this._integrationService.informAboutRefreshError(
      integration.organizationId,
      integration,
      cause,
      `The sign-in was renewed, but the channel could not be confirmed with the provider${
        error ? ` (${error})` : ''
      }`
    );
  }

  // Analytics is a read. Channels whose provider has a refresh cron keep a
  // fresh token on their own, so the read leaves them alone. Providers without
  // one (their access tokens only last an hour) were only refreshed by a
  // publish, so their analytics stayed empty and asked for a reconnect: renew
  // the token here, but a failure never flags the channel or notifies, and
  // returns false so the caller shows no data.
  public async refreshForRead(
    integration: Integration
  ): Promise<false | AuthTokenDetails> {
    const socialProvider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    if (!socialProvider || socialProvider.refreshCron) {
      return false;
    }

    try {
      const refresh = await this.refresh(integration, '', false);
      if (!refresh || !refresh.accessToken) {
        return false;
      }

      if (socialProvider.refreshWait) {
        await timer(10000);
      }

      return refresh;
    } catch (err: any) {
      console.log(
        `Token refresh for a read failed for integration ${integration.id}`,
        err?.message || err
      );
      return false;
    }
  }

  public async startRefreshWorkflow(orgId: string, id: string, integration: SocialProvider) {
    if (!integration.refreshCron) {
      return false;
    }

    return this._temporalService.client
      .getRawClient()
      ?.workflow.start(`refreshTokenWorkflow`, {
        workflowId: `refresh_${id}`,
        args: [{integrationId: id, organizationId: orgId}],
        taskQueue: 'main',
        workflowIdConflictPolicy: 'TERMINATE_EXISTING',
      });
  }

  private async refreshProcess(
    integration: Integration,
    socialProvider: SocialProvider,
    cause = '',
    markOnFailure = true
  ): Promise<AuthTokenDetails | false> {
    let refreshError: any = undefined;
    const refresh: false | AuthTokenDetails = await socialProvider
      .refreshToken(integration.refreshToken)
      .catch((err) => {
        refreshError = err;
        return false as const;
      });

    if (!refresh || !refresh.accessToken) {
      // Two flows can refresh the same channel at once (two posts, a post and
      // analytics). A provider that replaces the refresh token on every
      // refresh (TikTok: the old refresh token stops working as soon as a new
      // one is issued) rejects the second one while the first is still
      // storing its tokens: wait for them and reuse them instead of flagging
      // the channel. Ported from upstream gitroomhq/postiz-app 878636e8.
      for (let attempt = 0; attempt < 3; attempt++) {
        const stored = await this._integrationService.getIntegrationById(
          integration.organizationId,
          integration.id
        );
        if (
          !stored ||
          stored.refreshNeeded ||
          stored.inBetweenSteps ||
          stored.deletedAt
        ) {
          break;
        }
        if (
          stored.internalId === integration.internalId &&
          stored.providerIdentifier === integration.providerIdentifier &&
          stored.refreshToken &&
          stored.refreshToken !== integration.refreshToken &&
          stored.token !== integration.token &&
          stored.tokenExpiration &&
          stored.tokenExpiration.getTime() > Date.now()
        ) {
          return {
            id: stored.internalId,
            name: stored.name,
            username: stored.profile || '',
            picture: stored.picture || '',
            accessToken: stored.token,
            refreshToken: stored.refreshToken,
            expiresIn: Math.floor(
              (stored.tokenExpiration.getTime() - Date.now()) / 1000
            ),
          };
        }
        if (attempt < 2) {
          await timer(1000 * (attempt + 1));
        }
      }

      console.error(
        `Could not refresh ${integration.providerIdentifier} integration ${integration.id}`,
        refreshError?.message || refreshError || 'no access token returned'
      );

      // A read (analytics) never flags the channel: the publish path will
      // try again and flag it there if the sign-in is really gone.
      if (!markOnFailure) {
        return false;
      }

      // informAboutRefreshError (with the failure cause) already notifies
      // the user, and refreshNeeded sets the same flag disconnectChannel
      // would — calling disconnectChannel here sent a second, cause-less
      // copy of the same email for every failed refresh.
      await this._integrationService.refreshNeeded(
        integration.organizationId,
        integration.id
      );

      await this._integrationService.informAboutRefreshError(
        integration.organizationId,
        integration,
        cause,
        `The provider did not accept the stored sign-in (${
          refreshError?.message || refreshError || 'no access token returned'
        })`
      );

      return false;
    }

    if (
      !socialProvider.reConnect ||
      integration.rootInternalId === integration.internalId
    ) {
      return refresh;
    }

    const reConnect = await socialProvider.reConnect(
      integration.rootInternalId,
      integration.internalId,
      refresh.accessToken
    );

    return {
      ...refresh,
      ...reConnect,
    };
  }
}
