import { forwardRef, Inject, Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { Integration } from '@prisma/client';
import {
  IntegrationManager,
  socialIntegrationList,
} from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import {
  AuthTokenDetails,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { TemporalService } from 'nestjs-temporal-core';
import { timer } from '@gitroom/helpers/utils/timer';

// Answers that mean the channel's token can no longer be refreshed: only these
// flag a channel from the refresh cycle. A provider's own RefreshToken or
// Disconnect failure (Threads: "Error validating access token"), Google's
// invalid_grant / unauthorized_client / deleted_client, a missing refresh
// token, Meta's OAuthException code 190.
// invalid_client is NOT here: it means the server's own OAuth app credentials
// are wrong, which must not flag every user's channel.
const DEFINITIVE_REFRESH_ERROR =
  /invalid_grant|unauthorized_client|deleted_client|No refresh token is set|token (?:has been )?(?:expired or )?revoked|refresh token (?:is )?(?:invalid|expired)|Error validating access token|has not authorized application|"code"\s*:\s*190\b/i;
// DappGo patch: a bare OAuthException (no code 190) is also what Meta answers
// during a passing outage. In the cycle, the refresh call is repeated within
// the same attempt (after 10 s, then 30 s); only a third bare OAuthException
// in a row counts as final. Meta marks passing errors is_transient or answers
// with a rate-limit code: those are never final.
const BARE_OAUTH_EXCEPTION = /OAuthException/i;
const META_PASSING_ERROR = /"is_transient"\s*:\s*true|"code"\s*:\s*(?:1|2|4|17|32|341|613)\b/i;
export const BARE_OAUTH_WAITS_MS = [10_000, 30_000];
const refreshErrorText = (err: any) =>
  [
    err?.message,
    err?.response?.data?.error,
    err?.response?.data?.error_description,
    typeof err?.response?.data === 'string' ? err.response.data : '',
    ...(Array.isArray(err?.details) ? err.details.map((d: any) => d?.json || '') : []),
  ]
    .filter((part) => typeof part === 'string' && part)
    .join(' ');
export const isDefinitiveRefreshError = (err: any) => {
  if (err?.type === 'refresh_token' || err?.type === 'disconnect') return true;
  return DEFINITIVE_REFRESH_ERROR.test(refreshErrorText(err));
};
const isBareOAuthError = (err: any) => {
  const text = refreshErrorText(err);
  return BARE_OAUTH_EXCEPTION.test(text) && !META_PASSING_ERROR.test(text);
};

@Injectable()
export class RefreshIntegrationService implements OnApplicationBootstrap {
  constructor(
    private _integrationManager: IntegrationManager,
    @Inject(forwardRef(() => IntegrationService))
    private _integrationService: IntegrationService,
    private _temporalService: TemporalService
  ) {}
  // DappGo patch: at boot (the RUN_CRON process), every live channel of a
  // provider with a refresh cycle gets one if it has none, so channels that
  // never publish or were connected before cycles existed are covered too.
  onApplicationBootstrap() {
    if (!process.env.RUN_CRON) return;
    setTimeout(() => {
      this.ensureAllRefreshWorkflows().catch((err) =>
        console.warn('Could not start refresh cycles at boot:', (err as Error)?.message || String(err))
      );
    }, 30_000).unref?.();
  }

  async ensureAllRefreshWorkflows() {
    const providers = socialIntegrationList
      .filter((p) => p.refreshCron)
      .map((p) => p.identifier);
    const live = await this._integrationService.liveIntegrationsOf(providers);
    let started = 0;
    for (const row of live) {
      const provider = this._integrationManager.getSocialIntegration(row.providerIdentifier);
      if (await this.ensureRefreshWorkflow(row.organizationId, row.id, provider)) started += 1;
    }
    console.log(`Refresh cycles ensured at boot: ${started} of ${live.length} channels`);
    return started;
  }

  // options.cycle: called by the refresh cycle itself. A refresh error that is
  // not definitive (a Google 5xx, a timeout) is thrown instead of flagging the
  // channel: the activity retries, and the cycle never disconnects a channel
  // over a passing error. The publish path keeps its behaviour.
  async refresh(
    integration: Integration,
    cause = '',
    options: { cycle?: boolean } = {}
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

    const refresh = await this.refreshProcess(integration, socialProvider, cause, options);

    if (!refresh) {
      return false as const;
    }

    await this._integrationService.createOrUpdateIntegration(
      undefined,
      // a root that is a page id (older channels) names no login: other
      // organizations' channels of that page can belong to other logins
      !!socialProvider.oneTimeToken &&
        !socialProvider.isPageId?.(integration.rootInternalId || ''),
      integration.organizationId,
      integration.name,
      // the cycle keeps the stored picture: passing it stores another copy of
      // the file on every refresh, hourly for YouTube
      options.cycle ? undefined : integration.picture!,
      'social',
      integration.internalId,
      integration.providerIdentifier,
      refresh.accessToken,
      refresh.refreshToken,
      refresh.expiresIn,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      // stored only if no reconnect moved the channel meanwhile
      integration.rootInternalId
    );

    // DappGo patch: a refresh from anywhere (a publish, a token-error retry)
    // makes sure the channel's refresh cycle runs, so a cycle that ended
    // restarts by itself. USE_EXISTING: the cycle calls this method itself and
    // must never be replaced from inside its own activity, and a channel whose
    // first-version cycle still runs keeps it (both share the workflow id). Not awaited: a slow
    // Temporal call never delays a refresh.
    void this.ensureRefreshWorkflow(
      integration.organizationId,
      integration.id,
      socialProvider
    );

    return refresh;
  }

  public async ensureRefreshWorkflow(
    orgId: string,
    id: string,
    integration: SocialProvider
  ) {
    if (!integration?.refreshCron) {
      return false;
    }
    try {
      const client = this._temporalService?.client?.getRawClient?.();
      if (!client) return false;
      await client.workflow.start(`refreshTokenWorkflowV2`, {
          workflowId: `refresh_${id}`,
          args: [{ integrationId: id, organizationId: orgId }],
          taskQueue: 'main',
          workflowIdConflictPolicy: 'USE_EXISTING',
        });
      return true;
    } catch (err) {
      console.warn(
        `Could not ensure the refresh cycle of integration ${id}:`,
        (err as Error)?.message || String(err)
      );
      return false;
    }
  }

  public async setBetweenSteps(integration: Integration, cause = '') {
    await this._integrationService.setBetweenRefreshSteps(integration.id);
    await this._integrationService.informAboutRefreshError(
      integration.organizationId,
      integration,
      cause
    );
  }

  public async startRefreshWorkflow(orgId: string, id: string, integration: SocialProvider) {
    if (!integration.refreshCron) {
      return false;
    }

    return this._temporalService.client
      .getRawClient()
      ?.workflow.start(`refreshTokenWorkflowV2`, {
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
    options: { cycle?: boolean } = {}
  ): Promise<AuthTokenDetails | false> {
    let refreshError: any = undefined;
    // DappGo patch: without a refresh token the provider can only fail, and
    // the cycle would retry that every 30 minutes without telling anyone.
    // Count it as final: the channel is flagged and its owner told once.
    const call = () =>
      socialProvider
        .refreshToken(integration.refreshToken)
        .then((result) => {
          refreshError = undefined;
          return result;
        })
        .catch((err) => {
          refreshError = err;
          return false as const;
        });
    let refresh: false | AuthTokenDetails = false;
    if (!integration.refreshToken) {
      refreshError = {
        type: 'refresh_token',
        message: 'No refresh token is stored for this channel',
      };
    } else {
      refresh = await call();
      if (options.cycle) {
        for (const wait of BARE_OAUTH_WAITS_MS) {
          if (!refreshError || !isBareOAuthError(refreshError)) break;
          await timer(wait);
          refresh = await call();
        }
      }
    }

    if (
      options.cycle &&
      refreshError &&
      !isDefinitiveRefreshError(refreshError) &&
      !isBareOAuthError(refreshError)
    ) {
      throw new Error(
        `Refresh of ${integration.providerIdentifier} integration ${integration.id} failed, will retry: ` +
          String(refreshError?.message || refreshError?.name || 'error').slice(0, 200)
      );
    }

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
        // Message only: a provider may throw its parsed response body
        refreshError?.message ||
          String(refreshError?.name || 'no access token returned')
      );

      // informAboutRefreshError (with the failure cause) already notifies
      // the user, and refreshNeeded sets the same flag disconnectChannel
      // would — calling disconnectChannel here sent a second, cause-less
      // copy of the same email for every failed refresh.
      // A channel that is already flagged keeps failing on every later
      // refresh attempt (e.g. hourly analytics polling of an expired token),
      // so only the attempt that flagged it notifies.
      const flagged = await this._integrationService.refreshNeeded(
        integration.organizationId,
        integration.id
      );

      if (flagged) {
        await this._integrationService.informAboutRefreshError(
          integration.organizationId,
          integration,
          socialProvider.refreshErrorMessage?.(refreshError) || cause
        );
      }

      return false;
    }

    if (
      !socialProvider.reConnect ||
      integration.rootInternalId === integration.internalId
    ) {
      return refresh;
    }

    let reConnect;
    try {
      reConnect = await socialProvider.reConnect(
        integration.rootInternalId,
        integration.internalId,
        refresh.accessToken
      );
    } catch (err: any) {
      console.error(
        `Could not reconnect ${integration.providerIdentifier} integration ${integration.id} after a successful token refresh`,
        err?.response?.data || err?.message || err
      );
      // DappGo patch: for a provider whose channel token is the refreshed
      // token itself (YouTube), a failed channel lookup must not throw the new
      // token away: the old one is already replaced at the provider. Store it
      // under the channel's own id and name; the lookup runs again next time.
      // "Channel not found" means the account lost the channel: that stays a
      // failure, so the channel gets flagged instead of failing at upload.
      if (
        socialProvider.reConnectKeepsRefreshedToken &&
        !/Channel not found/i.test(String(err?.message || ''))
      ) {
        return {
          ...refresh,
          id: integration.internalId,
          name: integration.name,
          picture: integration.picture || '',
          username: integration.profile || '',
        };
      }
      // In the cycle a lost channel would otherwise be retried every 30
      // minutes without telling anyone: flag it and tell the owner once.
      if (options.cycle && /Channel not found/i.test(String(err?.message || ''))) {
        const flagged = await this._integrationService.refreshNeeded(
          integration.organizationId,
          integration.id
        );
        if (flagged) {
          await this._integrationService.informAboutRefreshError(
            integration.organizationId,
            integration,
            String(err.message).slice(0, 300)
          );
        }
        return false;
      }
      throw err;
    }

    return {
      ...refresh,
      ...reConnect,
    };
  }
}
