import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { Injectable } from '@nestjs/common';
import {
  Activity,
  ActivityMethod,
  TemporalService,
} from 'nestjs-temporal-core';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { StoryFrameReceiptContext } from '@gitroom/nestjs-libraries/dtos/posts/story.frame.receipt.dto';
import { selectedPostWorkflow } from '@gitroom/nestjs-libraries/temporal/post.workflow.version';
import {
  NotificationService,
  NotificationType,
} from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { Integration, Post, State } from '@prisma/client';
import {
  FINALIZE_GRACE_MINUTES,
  LATE_POST_MARK,
  latePostReason,
} from '@gitroom/orchestrator/activities/late.post';
import { isStopping, stopRequested } from '@gitroom/orchestrator/stopping';
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { ApplicationFailure } from '@temporalio/activity';
import {
  isBeforeConnectError,
  isTransientNetworkError,
} from '@gitroom/nestjs-libraries/integrations/network.errors';
import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  PendingCheckResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { timer } from '@gitroom/helpers/utils/timer';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { WebhooksService } from '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { TypedSearchAttributes } from '@temporalio/common';
import {
  organizationId,
  postId as postIdSearchParam,
} from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import {
  heartbeatNow,
  setHeartbeatDetails,
  withHeartbeat,
} from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import {
  BadBody,
  Disconnect,
  PublishedWithError,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';

type PublicationPost = Pick<
  Post,
  'id' | 'intervalInDays' | 'state' | 'releaseId' | 'releaseURL'
>;

// Instagram answers some media failures with "please try again": it could not
// fetch or create one carousel child, and the same file works minutes later
// (DappGo EN lost ~1-3 posts a week this way). These come from postPending's
// container creation, before media_publish, so nothing is visible yet; a retry
// still first asks Instagram whether the post exists. Session, block, auth
// and every other error keep failing immediately, as before.
export const INSTAGRAM_TRANSIENT_MEDIA_ERRORS = [
  'Failed to create media, please try again',
  'Media fetch failed, please try again',
  'Timeout downloading media, please try again',
];
// At most 2 retries, 3 minutes apart. A retry that would end the wait past
// INSTAGRAM_MEDIA_RETRY_BUDGET_MS after the publish step began is skipped, so even
// a workflow version with a 10-minute postSocialPending limit keeps room for
// the create itself (the live versions allow 30 minutes).
export const INSTAGRAM_MEDIA_RETRY_DELAYS_MS = [3 * 60 * 1000, 3 * 60 * 1000];
export const INSTAGRAM_MEDIA_RETRY_BUDGET_MS = 6.5 * 60 * 1000;
const INSTAGRAM_PROVIDERS = ['instagram', 'instagram-standalone'];
// Instagram can refuse media_publish and publish all the same, and the look-up
// right after it can miss that. Look again this long after the refusal before
// the post is marked ERROR. media_publish is never sent a second time.
export const INSTAGRAM_CONFIRM_AFTER_MS = [60_000, 180_000, 420_000];
type RejectedPublish = {
  at: string;
  checks: number;
  message: string;
  json: string;
  status?: number;
};
// Providers whose finalize step is what makes the post visible, in one go.
// Others finalize content that is already live (a thumbnail, a label, the next
// story frame or subreddit), where "not sent" would be wrong.
const FINALIZE_PUBLISHES = [
  ...INSTAGRAM_PROVIDERS,
  'linkedin-page',
  'threads',
];

export function isInstagramTransientMediaError(
  providerIdentifier: string,
  err: unknown
) {
  return (
    INSTAGRAM_PROVIDERS.includes(providerIdentifier) &&
    err instanceof BadBody &&
    INSTAGRAM_TRANSIENT_MEDIA_ERRORS.includes(err.message)
  );
}

// Meta Graph also marks some failures as temporary in the response itself:
// `is_transient: true`, or error code 1 ("unknown error") / 2 ("service
// temporarily unavailable"). On 2026-12-13 four Facebook and Instagram legs
// failed this way (FB code 2 is_transient on "upload images slides", IG code
// 1) and, as bad_body, were never retried. They get the same bounded retry as
// the Instagram messages above, on Facebook and Instagram only, matched on the
// Graph error fields rather than on message text.
const META_RETRY_PROVIDERS = ['facebook', ...INSTAGRAM_PROVIDERS];
const META_TRANSIENT_CODES = [1, 2];

export function metaGraphErrorIsTransient(body: unknown) {
  if (typeof body !== 'string' || !body) return false;
  try {
    const error = JSON.parse(body)?.error;
    return (
      !!error &&
      typeof error === 'object' &&
      (error.is_transient === true ||
        META_TRANSIENT_CODES.includes(Number(error.code)))
    );
  } catch {
    // BadBody truncates long bodies; read the fields from the raw text
    return (
      /"is_transient"\s*:\s*true/.test(body) ||
      /"error"\s*:\s*\{[^{}]*"code"\s*:\s*[12]\s*[,}]/.test(body)
    );
  }
}

// A Facebook mp4 goes to /videos with published:true, visible at once, and
// published_posts may not list it while it processes: a lookup could miss it
// and a retry would upload it twice. Those posts are never retried.
export function metaRetryUnsafe(
  providerIdentifier: string,
  posts: { media?: { path?: string }[] }[]
) {
  return (
    providerIdentifier === 'facebook' &&
    posts.some((post) =>
      (post.media || []).some((media) => hasExtension(media?.path, 'mp4'))
    )
  );
}

// One call publishes and nothing can say afterwards whether it did: a Facebook
// video (see metaRetryUnsafe) and TikTok. Such a create is never sent again.
function cannotBeConfirmed(
  providerIdentifier: string,
  posts: { media?: { path?: string }[] }[]
) {
  return (
    providerIdentifier.startsWith('tiktok') ||
    metaRetryUnsafe(providerIdentifier, posts)
  );
}

// An answer that says what happened. Anything else after the request left, such
// as a body cut after HTTP 200, may hide a post that is live.
const isPlatformAnswer = (err: unknown) =>
  err instanceof BadBody ||
  err instanceof RefreshToken ||
  err instanceof Disconnect ||
  err instanceof PublishedWithError;

export function isMetaTransientError(providerIdentifier: string, err: unknown) {
  if (
    !META_RETRY_PROVIDERS.includes(providerIdentifier) ||
    !(err instanceof BadBody)
  ) {
    return false;
  }
  return (
    isInstagramTransientMediaError(providerIdentifier, err) ||
    metaGraphErrorIsTransient((err as any).details?.[0]?.json)
  );
}

// Drops fields the workflow and downstream activities never read — biggest wins are `error` (grows per retry) and `childrenPost` (Prisma side-loads it on every recursive row).
function slimPost(post: any) {
  if (!post) return post;
  const {
    error,
    childrenPost,
    tags,
    description,
    title,
    submittedForOrderId,
    submittedForOrganizationId,
    submittedForOrder,
    submittedForOrganization,
    lastMessageId,
    parentPostId,
    approvedSubmitForOrder,
    deletedAt,
    createdAt,
    updatedAt,
    payoutProblems,
    comments,
    errors,
    ...rest
  } = post;
  return rest;
}

// A genuinely missed occurrence (dead workflow) is only recovered by the
// missing-posts sweep, which runs every hour - so anything later than the
// sweep period plus retry margin is a stale anchor, not a missed publish.
const REANCHOR_GRACE_MS = 2 * 60 * 60 * 1000;

// A repeat post keeps its original anchor publishDate forever (updatePost only
// flips the state, the calendar expands occurrences virtually). If the workflow
// gets that raw past date, any (re)start - an accidental edit resetting the
// state to QUEUE, or a missing-posts sweep poke - sleeps 0 and publishes
// instantly, machine-gunning the channel. Roll the returned date forward to the
// next occurrence on the anchor grid instead, so fresh starts wait for the next
// real occurrence. Only for the initial QUEUE run: repeat chain children
// (postNow) run against a PUBLISHED post and must keep publishing immediately.
// Occurrences missed within the grace window still catch up and post.
function reanchorInterval(post: any) {
  if (!post?.intervalInDays || post.state !== State.QUEUE) {
    return post;
  }

  const interval = post.intervalInDays * 24 * 60 * 60 * 1000;
  const late = Date.now() - new Date(post.publishDate).getTime();
  if (late <= REANCHOR_GRACE_MS) {
    return post;
  }

  const next =
    new Date(post.publishDate).getTime() +
    Math.ceil(late / interval) * interval;

  return { ...post, publishDate: new Date(next) };
}

@Injectable()
@Activity()
export class PostActivity {
  constructor(
    private _postService: PostsService,
    private _notificationService: NotificationService,
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _webhookService: WebhooksService,
    private _temporalService: TemporalService,
    private _subscriptionService: SubscriptionService
  ) {}

  @ActivityMethod()
  async getIntegrationById(orgId: string, id: string) {
    return this._integrationService.getIntegrationById(orgId, id);
  }

  @ActivityMethod()
  async searchForMissingThreeHoursPosts() {
    const workflowType = selectedPostWorkflow();
    const list = await this._postService.searchForMissingThreeHoursPosts();
    for (const post of list) {
      // the list can be long, the post may have been published since it was loaded
      const current = await this._postService.getPostState(post.id);
      if (current?.state !== 'QUEUE') {
        continue;
      }

      await this._temporalService.client
        .getRawClient()
        .workflow.signalWithStart(workflowType, {
          workflowId: `post_${post.id}`,
          taskQueue: 'main',
          signal: 'poke',
          workflowIdConflictPolicy: 'USE_EXISTING',
          signalArgs: [],
          args: [
            {
              taskQueue: post.integration.providerIdentifier
                .split('-')[0]
                .toLowerCase(),
              postId: post.id,
              organizationId: post.organizationId,
            },
          ],
          typedSearchAttributes: new TypedSearchAttributes([
            {
              key: postIdSearchParam,
              value: post.id,
            },
            {
              key: organizationId,
              value: post.organizationId,
            },
          ]),
        });
    }
  }

  // true when it is the first post of its channel with a note
  @ActivityMethod()
  async setPostNote(id: string, note: string) {
    return this._postService.setNote(id, note);
  }

  @ActivityMethod()
  async updatePost(id: string, postId: string, releaseURL: string) {
    await this._postService.updatePost(id, postId, releaseURL);
  }

  @ActivityMethod()
  async getPost(orgId: string, postId: string) {
    if (process.env.STRIPE_SECRET_KEY) {
      const subscription = await this._subscriptionService.getSubscription(
        orgId
      );
      if (!subscription) {
        return false;
      }
    }
    const post = await this._postService.getPostById(postId, orgId);
    if (post.deletedAt) {
      return false;
    }

    return reanchorInterval(post);
  }

  @ActivityMethod()
  async getPostsList(orgId: string, postId: string) {
    if (process.env.STRIPE_SECRET_KEY) {
      const subscription = await this._subscriptionService.getSubscription(
        orgId
      );
      if (!subscription) {
        return [];
      }
    }

    const getPosts = await this._postService.getPostsRecursively(
      postId,
      true,
      orgId
    );
    if (!getPosts || getPosts.length === 0 || getPosts[0].parentPostId) {
      return [];
    }

    // only the root drives the pre-publish sleep and the repeat schedule,
    // the rest are comments
    const [root, ...comments] = getPosts.map(slimPost);
    return [reanchorInterval(root), ...comments];
  }

  @ActivityMethod()
  async isCommentable(integration: Integration) {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    return !!getIntegration.comment;
  }

  @ActivityMethod()
  async postComment(
    postId: string,
    lastPostId: string | undefined,
    integration: Integration,
    posts: Post[]
  ) {
    integration = await this._integrationService.decryptTokens(integration);

    // kept only for in-flight postWorkflowV108 runs, which set a
    // heartbeatTimeout on this activity - removing the sender would kill
    // them. Under V109+ (no heartbeatTimeout) this is a no-op and can be
    // dropped once all V108 executions have drained
    return withHeartbeat(() =>
      this.handleDisconnect(integration, async (integration) => {
        const getIntegration = this._integrationManager.getSocialIntegration(
          integration.providerIdentifier
        );

        const newPosts = await this._postService.updateTags(
          integration.organizationId,
          posts
        );

        const mappedPosts = await Promise.all(
          (newPosts || []).map(async (p) => ({
            id: p.id,
            message: stripHtmlValidation(
              getIntegration.editor,
              p.content,
              true,
              false,
              !/<\/?[a-z][\s\S]*>/i.test(p.content),
              getIntegration.mentionFormat
            ),
            settings: JSON.parse(p.settings || '{}'),
            media: await this._postService.updateMedia(
              p.id,
              JSON.parse(p.image || '[]'),
              getIntegration?.convertToJPEG || false
            ),
          }))
        );
        const publish = () =>
          getIntegration.comment(
            integration.internalId,
            postId,
            lastPostId,
            integration.token,
            mappedPosts,
            integration
          );
        const assertOnTime = () =>
          this.assertCommentNotLate(integration, posts[0]);
        if (integration.providerIdentifier !== 'threads') {
          await assertOnTime();
          heartbeatNow();
          return publish();
        }
        const confirmed = await this.confirmedPublication(integration, posts);
        if (confirmed) return confirmed;
        return this.publishWithReconciliation(
          integration,
          posts,
          mappedPosts.map((post) => ({
            ...post,
            replyToId: lastPostId || postId,
          })),
          publish,
          assertOnTime
        );
      })
    );
  }

  private throwIfLate(
    integration: Integration,
    post: Parameters<typeof latePostReason>[0],
    graceMinutes = 0
  ) {
    const late = latePostReason(post, Date.now(), graceMinutes);
    if (late) {
      throw new BadBody(
        integration.providerIdentifier,
        JSON.stringify({}),
        Buffer.from('{}'),
        late
      );
    }
  }

  // A comment is planned `delay` minutes after the post or comment before it
  // went out. Measured from that, not from the planned date of the post, so a
  // comment under a post that was late but sent is not stopped.
  private async assertCommentNotLate(integration: Integration, comment?: Post) {
    if (!comment) return;
    const row = await this._postService.getPostById(
      comment.id,
      integration.organizationId
    );
    // a failed comment would also end a repeat series
    if (!row?.parentPostId || row.intervalInDays) return;
    const parent = await this._postService.getPostById(
      row.parentPostId,
      integration.organizationId
    );
    if (!parent?.publishedAt) return;
    const delay = Math.max(0, Number(comment.delay) || 0);
    this.throwIfLate(integration, {
      publishDate: new Date(
        new Date(parent.publishedAt).getTime() + delay * 60_000
      ),
      image: row.image,
    });
  }

  // After an outage a workflow can reach the finalize step long after the
  // planned time. Repeat posts are left alone: the planned time of a later
  // occurrence is not stored.
  private assertFinalizeNotLate(
    integration: Integration,
    pendingData: any,
    row: Pick<Post, 'publishDate' | 'intervalInDays' | 'image'>
  ) {
    if (
      !FINALIZE_PUBLISHES.includes(integration.providerIdentifier) ||
      pendingData?.postType === 'stories' ||
      row.intervalInDays
    ) {
      return;
    }
    this.throwIfLate(integration, row, FINALIZE_GRACE_MINUTES);
  }

  @ActivityMethod()
  async postSocial(integration: Integration, posts: Post[]) {
    return this.postSocialInternal(integration, posts, false);
  }

  // Used by postWorkflowV106 and up: providers that implement `postPending`
  // return a `pending` response the workflow resolves via checkPostStatus /
  // finalizePost. Older workflow versions keep calling `postSocial` and get
  // the old blocking behavior.
  @ActivityMethod()
  async postSocialPending(integration: Integration, posts: Post[]) {
    return this.postSocialInternal(integration, posts, true);
  }

  // For the providers with refreshRepeat: a token the platform rejects on the
  // finalize call means nothing was published, so the token is refreshed and
  // the call runs once more here, inside the activity. The workflows - frozen
  // once on main - refresh the token as well, but then go back to
  // checkPostStatus first, where a provider that arms and confirms its create
  // finds its own confirmed attempt and stops with a "may have already
  // published" warning for a post that was never created. When the token
  // cannot be refreshed the error goes to the workflow like before.
  private async refreshAndRepeat<T>(
    integration: Integration,
    func: (integration: Integration) => Promise<T>,
    beforeRepeat?: () => Promise<void>
  ): Promise<T> {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      return await func(integration);
    } catch (err) {
      if (!(err instanceof RefreshToken) || !getIntegration.refreshRepeat) {
        throw err;
      }

      setHeartbeatDetails(`${integration.providerIdentifier}: refresh token`);
      const refresh = await this._refreshIntegrationService
        .refresh(integration, err.message || '')
        .catch(() => false as const);
      if (!refresh || !refresh.accessToken) {
        throw err;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      // DappGo: the repeat is a second mutation attempt. Where the provider
      // can list its recent posts, the caller marks the post so the repeat
      // first checks the platform and never re-sends an accepted create.
      await beforeRepeat?.();

      return func({
        ...integration,
        token: refresh.accessToken,
        refreshToken: refresh.refreshToken || integration.refreshToken,
      });
    }
  }

  // A token rejected during finalize normally means nothing was created, but
  // a finalizer can make several calls and the rejection can come after the
  // create. Marking the attempt as uncertain makes the repeat reconcile with
  // the platform first (findRecentPublication). Stories keep their
  // container/receipt recovery and are not marked.
  private async markRepeatUncertain(
    integration: Integration,
    pendingData: any,
    postId: string | undefined,
    startedAt: string
  ) {
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    const id = pendingData?.__publicationPost?.id || postId;
    if (!id || !provider.findRecentPublication) return;
    const row = await this._postService.getPostById(
      id,
      integration.organizationId
    );
    if (!row || JSON.parse(row.settings || '{}').post_type === 'story') return;
    await this._postService.setPublishAttemptUncertain(
      id,
      integration.organizationId,
      startedAt
    );
  }

  // A Disconnect error means the platform will keep rejecting this channel no
  // matter how many token refreshes (e.g. TikTok's daily active user cap):
  // mark the channel as needing a re-connect and notify the user, then rethrow
  // as BadBody so every workflow version - frozen once on main - treats it as
  // a terminal error without needing a new workflow.
  private async handleDisconnect<T>(
    integration: Integration,
    func: (integration: Integration) => Promise<T>
  ): Promise<T> {
    try {
      return await this.withThreadsToken(integration, func);
    } catch (err) {
      if (err instanceof Disconnect) {
        try {
          await this._integrationService.disconnectChannel(
            integration.organizationId,
            integration,
            err.message
          );
        } catch (e) {
          /**empty**/
        }

        throw new BadBody(
          integration.providerIdentifier,
          JSON.stringify({}),
          Buffer.from('{}'),
          err.message
        );
      }

      // The post is live but a follow-up mutation failed: keep its platform
      // id / URL on the post, then fail it as BadBody like any other error.
      if (err instanceof PublishedWithError) {
        try {
          await this._postService.updateResolvedRelease(
            err.postDbId,
            integration.organizationId,
            err.releaseId,
            err.releaseURL
          );
        } catch (e) {
          /**empty**/
        }

        throw new BadBody(
          integration.providerIdentifier,
          JSON.stringify({}),
          Buffer.from('{}'),
          err.message
        );
      }

      throw err;
    }
  }

  private async withThreadsToken<T>(
    integration: Integration,
    publish: (integration: Integration) => Promise<T>
  ): Promise<T> {
    if (integration.providerIdentifier !== 'threads') {
      return publish(integration);
    }

    // Workflows may carry a token captured days ago. Always use the persisted
    // credentials, including refreshes made by the cron or a previous activity.
    let current = await this._integrationService.getIntegrationById(
      integration.organizationId,
      integration.id
    );
    if (!current || current.deletedAt) {
      throw new BadBody(
        'threads',
        '{}',
        '{}',
        'Threads channel is unavailable'
      );
    }

    const failure = (message: string) =>
      new BadBody('threads', '{}', '{}', message);
    let refreshed = false;
    const refresh = async () => {
      const token = await this._refreshIntegrationService
        .refresh(current, 'Threads access token expired or expires soon')
        .catch(() => false as const);
      if (!token || !token.accessToken) {
        throw failure(
          'Threads token refresh failed. Please reconnect your Threads channel.'
        );
      }

      refreshed = true;
      current = {
        ...current,
        token: token.accessToken,
        refreshToken: token.refreshToken,
      };
    };

    // Threads stores a conservative 58-day lifetime. Refresh a day before
    // that deadline, well past the 24-hour minimum token age for refresh.
    if (
      current.tokenExpiration &&
      new Date(current.tokenExpiration).getTime() <=
        Date.now() + 24 * 60 * 60 * 1000
    ) {
      await refresh();
    }

    try {
      return await publish(current);
    } catch (err) {
      if (!(err instanceof RefreshToken)) {
        throw err;
      }
      // Only an explicit token rejection proves the mutation did not happen.
      // Never retry timeouts, transport errors or a successful publish's reads.
      if (!refreshed) {
        await refresh();
        try {
          return await publish(current);
        } catch (retryError) {
          if (!(retryError instanceof RefreshToken)) {
            throw retryError;
          }
        }
      }

      // A terminal failure prevents the workflow's generic refresh loop from
      // refreshing again after our single recovery attempt.
      throw failure(
        'Threads access token expired after refresh. Please reconnect your Threads channel.'
      );
    }
  }

  private async postSocialInternal(
    integration: Integration,
    posts: Post[],
    allowPending: boolean
  ) {
    // DappGo (#15): a persisted platform id wins over every other check, so a
    // retry of an already published post never reaches the provider again.
    const confirmed = await this.confirmedPublication(integration, posts);
    if (confirmed) return confirmed;

    // The channel still holds the account id of the login step: no page was
    // selected, so the platform would reject the post. Thrown as BadBody so
    // every workflow version - frozen once on main - fails the post with this
    // message without needing a new workflow. A finished channel can hold the
    // page id in both fields, so a provider that knows its page ids is asked.
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    if (
      getIntegration?.pageRequiredToPost &&
      !!integration.rootInternalId &&
      integration.internalId === integration.rootInternalId &&
      !getIntegration.isPageId?.(integration.internalId)
    ) {
      throw new BadBody(
        integration.providerIdentifier,
        JSON.stringify({}),
        Buffer.from('{}'),
        'The connection of this channel was not finished. Please finish connecting it and select the page or account to post to, then try again.'
      );
    }

    integration = await this._integrationService.decryptTokens(integration);

    // kept only for in-flight postWorkflowV108 runs, which set a
    // heartbeatTimeout on this activity - removing the sender would kill
    // them. Under V109+ (no heartbeatTimeout) this is a no-op and can be
    // dropped once all V108 executions have drained
    return withHeartbeat(() =>
      this.handleDisconnect(integration, (integration) =>
        this.postSocialBody(integration, posts, allowPending)
      )
    );
  }

  private async postSocialBody(
    integration: Integration,
    posts: Post[],
    allowPending: boolean
  ) {
    // Stage markers: whatever ran last is what a timed-out activity reports.
    // Providers that go through this.fetch overwrite these with the exact URL;
    // the ones on their own HTTP client (x, youtube, bluesky) are still
    // narrowed down to the step they hung on.
    setHeartbeatDetails('subscription lookup');
    if (process.env.STRIPE_SECRET_KEY) {
      const subscription = await this._subscriptionService.getSubscription(
        integration.organizationId
      );

      if (!subscription) {
        throw new Error('No active subscription found for this organization.');
      }
    }

    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    setHeartbeatDetails('update tags');
    const newPosts = await this._postService.updateTags(
      integration.organizationId,
      posts
    );

    setHeartbeatDetails('resolve media');
    const mappedPosts = await Promise.all(
      (newPosts || []).map(async (p) => ({
        id: p.id,
        message: stripHtmlValidation(
          getIntegration.editor,
          p.content,
          true,
          false,
          !/<\/?[a-z][\s\S]*>/i.test(p.content),
          getIntegration.mentionFormat,
          !!getIntegration.inlineImages?.(JSON.parse(p.settings || '{}'))
        ),
        settings: JSON.parse(p.settings || '{}'),
        media: await this._postService.updateMedia(
          p.id,
          JSON.parse(p.image || '[]'),
          getIntegration?.convertToJPEG || false
        ),
      }))
    );

    setHeartbeatDetails(`${integration.providerIdentifier}: publish`);
    // Only the pending path is retried; the blocking post() of old workflow
    // versions must never run twice. Instagram's postPending creates invisible
    // containers (media_publish runs later in finalizePost), but Facebook's
    // publishes feed posts and videos synchronously: there a retry is safe
    // only because the post-exists lookup runs first, and Facebook videos,
    // which that lookup may not list while they process, are not retried.
    const postNow = await this.withInstagramMediaRetry(
      integration,
      mappedPosts,
      allowPending && !!getIntegration.postPending,
      () =>
        this.publishWithReconciliation(
          integration,
          posts,
          mappedPosts,
          async () =>
            allowPending && getIntegration.postPending
              ? getIntegration.postPending(
                  integration.internalId,
                  integration.token,
                  mappedPosts,
                  integration
                )
              : getIntegration.post(
                  integration.internalId,
                  integration.token,
                  mappedPosts,
                  integration
                ),
          // after the look-up of an earlier uncertain attempt: a post the
          // platform already has is recorded, not reported as "not sent"
          () => this.throwIfLate(integration, posts[0])
        )
    );

    // The post is already published at this point: the streak is best-effort,
    // failing the activity here would retry it and publish again.
    setHeartbeatDetails(`${integration.providerIdentifier}: published, streak`);
    try {
      await this._temporalService.client
        .getRawClient()
        .workflow.start('streakWorkflowV2', {
          args: [{ organizationId: integration.organizationId }],
          workflowId: `streak_${integration.organizationId}`,
          taskQueue: 'main',
          // Keep a running streak, it checks for newer posts before it ends
          workflowIdConflictPolicy: 'USE_EXISTING',
          typedSearchAttributes: new TypedSearchAttributes([
            {
              key: organizationId,
              value: integration.organizationId,
            },
          ]),
        });
    } catch (err) {
      /**empty**/
    }

    return postNow;
  }

  // Bounded retry of a temporary Meta failure on Facebook or Instagram (see
  // isMetaTransientError). Before each retry it reads the account's
  // recent media: a post that exists is returned as published, and a failed
  // read ends the retries with the original error - never a blind second create.
  private async withInstagramMediaRetry(
    integration: Integration,
    mappedPosts: PostDetails[],
    pendingPath: boolean,
    publish: () => Promise<PostResponse[]>
  ): Promise<PostResponse[]> {
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    const startedAt = Date.now();
    const since = new Date(startedAt - 5 * 60 * 1000);
    for (let retry = 0; ; retry += 1) {
      try {
        return await publish();
      } catch (err) {
        if (
          !pendingPath ||
          retry >= INSTAGRAM_MEDIA_RETRY_DELAYS_MS.length ||
          Date.now() - startedAt + INSTAGRAM_MEDIA_RETRY_DELAYS_MS[retry] >
            INSTAGRAM_MEDIA_RETRY_BUDGET_MS ||
          // a stopping process has one early retry, not a second wait
          (retry > 0 && isStopping()) ||
          !isMetaTransientError(integration.providerIdentifier, err) ||
          metaRetryUnsafe(integration.providerIdentifier, mappedPosts) ||
          !provider.findRecentPublication
        ) {
          throw err;
        }
        setHeartbeatDetails(
          `${integration.providerIdentifier}: media retry ${retry + 1} after "${
            (err as Error).message
          }"`
        );
        // an update ends the wait: try now rather than be cut in it, which
        // would mark a post that was never sent as "could not confirm"
        await Promise.race([
          timer(INSTAGRAM_MEDIA_RETRY_DELAYS_MS[retry]),
          stopRequested,
        ]);
        const found: { post: PostDetails; recent: PostResponse }[] = [];
        try {
          for (const post of mappedPosts) {
            const recent = await provider.findRecentPublication(
              integration,
              integration.token,
              post,
              since
            );
            if (recent) found.push({ post, recent });
          }
        } catch {
          throw err;
        }
        if (found.length && found.length === mappedPosts.length) {
          for (const { post, recent } of found) {
            await this._postService.updatePost(
              post.id,
              recent.postId,
              recent.releaseURL
            );
          }
          return found.map(({ recent }) => recent);
        }
        if (found.length) throw err;
      }
    }
  }

  private reconciliationEnabled(provider: SocialProvider, post: PostDetails) {
    return (
      !!provider.findRecentPublication && post.settings?.post_type !== 'story'
    );
  }

  private async reconcilePublications(
    integration: Integration,
    mappedPosts: (PostDetails & { replyToId?: string })[]
  ): Promise<PostResponse[] | undefined> {
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    const recovered: PostResponse[] = [];
    for (const post of mappedPosts) {
      if (!this.reconciliationEnabled(provider, post)) continue;
      // Always read the persisted marker: workflow inputs predate the failure.
      const current = await this._postService.getPostById(
        post.id,
        integration.organizationId
      );
      const marker = JSON.parse(
        current?.settings || '{}'
      ).publishAttemptUncertainAt;
      if (!marker) continue;
      let found: PostResponse | undefined;
      try {
        const timestamp = new Date(marker).getTime();
        if (!Number.isFinite(timestamp))
          throw new Error('Invalid publication uncertainty timestamp');
        found = await provider.findRecentPublication(
          integration,
          integration.token,
          post,
          new Date(timestamp - 5 * 60 * 1000)
        );
      } catch (err) {
        // Even provider BadBody/auth errors must leave reconciliation retryable.
        // No create is safe until a read has established the previous outcome.
        throw new ApplicationFailure(
          'Recent publication lookup failed',
          'publication_lookup',
          false
        );
      }
      if (found) {
        await this._postService.updatePost(
          post.id,
          found.postId,
          found.releaseURL
        );
        recovered.push(found);
      }
      // Receipt first, marker second: a crash between writes is handled by the
      // persisted receipt guard on the next attempt.
      await this._postService.setPublishAttemptUncertain(
        post.id,
        integration.organizationId
      );
    }
    if (recovered.length) {
      if (recovered.length !== mappedPosts.length) {
        throw new BadBody(
          integration.providerIdentifier,
          '{}',
          '{}',
          'Part of this post is already published. Please check your account before posting again to avoid duplicates.'
        );
      }
      return recovered;
    }
  }

  // The marker is written before the create and removed once the outcome is on
  // the row, so a worker that dies in between leaves it: the next attempt then
  // asks the platform first (reconcilePublications). Without it, a worker that
  // died in its first 15 seconds looked like one that never started, and the
  // workflow sent the post a second time (lab, 2027-01-01).
  private async publishAttempt<T>(
    integration: Integration,
    posts: PublicationPost[],
    publish: () => Promise<T>,
    published: (result: T) => { id: string; postId: string; url: string }[],
    lookup = true,
    unconfirmable = false
  ): Promise<T> {
    const startedAt = new Date().toISOString();
    const mark = async (at?: string) => {
      for (const post of posts) {
        await this._postService.setPublishAttemptUncertain(
          post.id,
          integration.organizationId,
          at
        );
      }
    };
    if (lookup) await mark(startedAt);
    // with details a lost worker reads as "outcome unknown", not "never started"
    if (!lookup || unconfirmable) heartbeatNow();

    let result: T;
    try {
      result = await publish();
    } catch (err) {
      if (isPlatformAnswer(err) || isBeforeConnectError(err)) {
        // refused, or never reached the platform: nothing to look up. A failed
        // write leaves the marker, which only costs the next attempt a look-up.
        if (lookup) await mark().catch(() => {});
        throw err;
      }
      if (!lookup && isTransientNetworkError(err)) await mark(startedAt);
      if (unconfirmable) {
        // any other error makes the workflow send again
        console.error('The answer to a publish was lost', err);
        throw new BadBody(
          integration.providerIdentifier,
          '{}',
          '{}',
          'The platform may have received this post. Please check your account before posting it again.'
        );
      }
      throw err;
    }

    if (lookup) {
      // The platform has it: nothing from here on may fail the activity, a
      // failed activity is published again.
      try {
        for (const { id, postId, url } of published(result)) {
          if (!postId) continue;
          await this._postService.updateResolvedRelease(
            id,
            integration.organizationId,
            postId,
            url
          );
        }
        await mark();
      } catch (err) {
        console.error('Could not store the result of a publish', err);
      }
    }
    return result;
  }

  private async publishWithReconciliation(
    integration: Integration,
    posts: PublicationPost[],
    mappedPosts: (PostDetails & { replyToId?: string })[],
    publish: () => Promise<PostResponse[]>,
    beforeCreate?: () => void | Promise<void>
  ): Promise<PostResponse[]> {
    const recovered = await this.reconcilePublications(
      integration,
      mappedPosts
    );
    if (recovered) return recovered;
    await beforeCreate?.();
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    const result = await this.publishAttempt(
      integration,
      posts,
      publish,
      (responses) =>
        (responses || [])
          .filter((response) => response.status !== 'pending')
          .map(({ id, postId, releaseURL }) => ({
            id,
            postId,
            url: releaseURL,
          })),
      mappedPosts.every((post) => this.reconciliationEnabled(provider, post)),
      cannotBeConfirmed(integration.providerIdentifier, mappedPosts)
    );
    return result?.map((response) => {
      const post = posts.find((post) => post.id === response.id);
      const mapped = mappedPosts.find((post) => post.id === response.id);
      // The create may run in a later activity. Preserve the original receipt
      // baseline so intentional repeat occurrences can still publish.
      return response.status === 'pending' &&
        post &&
        mapped &&
        this.reconciliationEnabled(provider, mapped)
        ? {
            ...response,
            pendingData: {
              ...response.pendingData,
              __publicationPost: this.publicationPost(post),
            },
          }
        : response;
    });
  }

  private publicationPost(post: PublicationPost) {
    const { id, intervalInDays, state, releaseId, releaseURL } = post;
    return { id, intervalInDays, state, releaseId, releaseURL };
  }

  private carryPublicationPost(
    result: PendingCheckResponse,
    post?: PublicationPost
  ) {
    return post && 'pendingData' in result
      ? {
          ...result,
          pendingData: { ...result.pendingData, __publicationPost: post },
        }
      : result;
  }

  private async pendingWithReconciliation(
    integration: Integration,
    pendingData: any,
    postId: string | undefined,
    run: (data: any) => Promise<PendingCheckResponse>,
    mutation = false
  ): Promise<PendingCheckResponse> {
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    const id = pendingData?.__publicationPost?.id || postId;
    // Old in-flight histories may not carry a row identity. Their provider's
    // existing container-status/receipt recovery remains in effect.
    if (!id || !provider.findRecentPublication) return run(pendingData);
    const row = await this._postService.getPostById(
      id,
      integration.organizationId
    );
    if (!row) throw new Error('Publication post is unavailable');
    const settings = JSON.parse(row.settings || '{}');
    if (settings.post_type === 'story') return run(pendingData);
    const original: PublicationPost =
      pendingData.__publicationPost || this.publicationPost(row);
    const confirmed = await this.confirmedPublication(integration, [original]);
    if (confirmed)
      return {
        status: 'completed',
        postId: confirmed[0].postId,
        releaseURL: confirmed[0].releaseURL,
      };
    const post = {
      id,
      message: stripHtmlValidation(
        provider.editor,
        row.content,
        true,
        false,
        !/<\/?[a-z][\s\S]*>/i.test(row.content),
        provider.mentionFormat
      ),
      settings,
      // Reconciliation needs the count, not media uploads/conversion.
      media: JSON.parse(row.image || '[]'),
    };
    if (pendingData.__publishRejected) {
      return this.confirmRejectedPublish(integration, pendingData, post);
    }
    const recovered = await this.reconcilePublications(integration, [post]);
    if (recovered)
      return {
        status: 'completed',
        postId: recovered[0].postId,
        releaseURL: recovered[0].releaseURL,
      };
    // The workflow checks status before retrying a deferred create. LinkedIn's
    // interrupted-create guard can only be disarmed after a successful negative
    // lookup; a failed lookup above must leave the handshake untouched.
    const data =
      settings.publishAttemptUncertainAt &&
      integration.providerIdentifier === 'linkedin-page'
        ? { ...pendingData, attempting: false, confirmed: false }
        : pendingData;
    if (mutation) this.assertFinalizeNotLate(integration, data, row);
    let result: PendingCheckResponse;
    try {
      result = mutation
        ? await this.publishAttempt(
            integration,
            [original],
            () => run(data),
            (done) =>
              done.status === 'completed'
                ? [{ id, postId: done.postId, url: done.releaseURL }]
                : []
          )
        : await run(data);
    } catch (err) {
      if (!mutation || !this.mayHavePublished(integration, data, err)) {
        throw err;
      }
      console.error(
        `Instagram publish of post ${id} failed, checking again later`,
        err.message
      );
      // Handing back to the workflow instead of waiting here: its next steps
      // only read, and a restarted worker cannot send the publish again.
      const details = (err as any).details?.[0];
      const rejected: RejectedPublish = {
        at: new Date().toISOString(),
        checks: 0,
        message: err.message,
        json: details?.json || '{}',
        status: details?.status,
      };
      result = {
        status: 'pending',
        pendingData: { ...data, __publishRejected: rejected },
      };
    }
    return this.carryPublicationPost(result, original);
  }

  // Whether a failed finalize call may have left a post on Instagram: the
  // platform answered media_publish with a refusal. A lost connection keeps its
  // own path (the uncertain marker and the look-up before anything else).
  private mayHavePublished(
    integration: Integration,
    pendingData: any,
    err: unknown
  ): err is BadBody {
    return (
      INSTAGRAM_PROVIDERS.includes(integration.providerIdentifier) &&
      // the first carousel step only creates the invisible container
      !(pendingData?.postType === 'carousel' && !pendingData?.carouselId) &&
      err instanceof BadBody
    );
  }

  private async confirmRejectedPublish(
    integration: Integration,
    pendingData: any,
    post: PostDetails
  ): Promise<PendingCheckResponse> {
    const { __publishRejected, ...data } = pendingData;
    const rejected: RejectedPublish = __publishRejected;
    const since = new Date(rejected.at).getTime();
    if (Date.now() - since < INSTAGRAM_CONFIRM_AFTER_MS[rejected.checks]) {
      return { status: 'pending', pendingData };
    }

    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    const [accessToken, userToken] = integration.token.split('___');
    let found: { postId: string; releaseURL: string } | undefined;
    try {
      found = await provider.findRecentPublication!(
        integration,
        userToken || accessToken,
        post,
        new Date(since - 5 * 60 * 1000)
      );
    } catch (err) {
      console.error(
        `Instagram look-up of post ${post.id} failed`,
        (err as Error).message
      );
    }
    if (!found) {
      try {
        // reads the container status only
        const check = await provider.checkPostStatus!(
          integration.token,
          data,
          integration
        );
        if (check.status === 'completed') found = check;
      } catch (err) {
        console.error(
          `Instagram container check of post ${post.id} failed`,
          (err as Error).message
        );
      }
    }
    if (found) {
      await this._postService.updatePost(
        post.id,
        found.postId,
        found.releaseURL
      );
      return {
        status: 'completed',
        postId: found.postId,
        releaseURL: found.releaseURL,
      };
    }

    const checks = rejected.checks + 1;
    if (checks < INSTAGRAM_CONFIRM_AFTER_MS.length) {
      return {
        status: 'pending',
        pendingData: {
          ...pendingData,
          __publishRejected: { ...rejected, checks },
        },
      };
    }
    throw new BadBody(
      integration.providerIdentifier,
      rejected.json,
      '{}',
      `${rejected.message}. Instagram did not show this post after ${checks} checks. Please check the account by hand before posting it again.`,
      rejected.status
    );
  }

  private async confirmedPublication(
    integration: Integration,
    posts: PublicationPost[]
  ): Promise<PostResponse[] | undefined> {
    const results = [];
    let unconfirmed = false;
    for (const post of posts) {
      const current = await this._postService.getPostById(
        post.id,
        integration.organizationId
      );
      const hasId = current?.releaseId && current.releaseId !== 'missing';
      if (!hasId && !current?.releaseURL) {
        unconfirmed = true;
        continue;
      }
      // Repeat occurrences intentionally reuse the row and its previous ID.
      // Once a newer ID is persisted, a retry of that occurrence must stop.
      if (
        post.intervalInDays &&
        post.state === State.PUBLISHED &&
        post.releaseId === current.releaseId &&
        post.releaseURL === current.releaseURL
      ) {
        unconfirmed = true;
        continue;
      }
      if (JSON.parse(current.settings || '{}').publishAttemptUncertainAt) {
        await this._postService.setPublishAttemptUncertain(
          post.id,
          integration.organizationId
        );
      }
      results.push({
        id: post.id,
        postId: hasId ? current.releaseId : '',
        releaseURL: current.releaseURL || '',
        status: 'success' as const,
      });
    }
    if (results.length && unconfirmed) {
      throw new BadBody(
        integration.providerIdentifier,
        '{}',
        '{}',
        'Part of this post is already published. Please check your account before posting again to avoid duplicates.'
      );
    }
    return results.length ? results : undefined;
  }

  @ActivityMethod()
  async checkPostStatus(integration: Integration, pendingData: any) {
    integration = await this._integrationService.decryptTokens(integration);
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    return this.handleDisconnect(integration, (integration) =>
      this.pendingWithReconciliation(
        integration,
        pendingData,
        undefined,
        (data) =>
          getIntegration.checkPostStatus(integration.token, data, integration)
      )
    );
  }

  @ActivityMethod()
  async finalizePost(integration: Integration, pendingData: any) {
    integration = await this._integrationService.decryptTokens(integration);
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    const startedAt = new Date().toISOString();

    return withHeartbeat(() =>
      // handleDisconnect hands over the persisted (and, for Threads, freshly
      // refreshed) channel. Upstream refreshAndRepeat covers the refreshRepeat
      // providers; every attempt, including the repeat, goes through the
      // check-before-resend of pendingWithReconciliation.
      this.handleDisconnect(integration, (integration) =>
        this.refreshAndRepeat(
          integration,
          (current) =>
            this.pendingWithReconciliation(
              current,
              pendingData,
              undefined,
              (data) => getIntegration.finalizePost(current.token, data, current),
              true
            ),
          () =>
            this.markRepeatUncertain(
              integration,
              pendingData,
              undefined,
              startedAt
            )
        )
      )
    );
  }

  private async storyFrameReceiptContext(
    integration: Integration,
    postId: string,
    publicationId: string
  ): Promise<StoryFrameReceiptContext> {
    const { receipts } = await this._postService.getStoryFrameReceipts(
      integration.organizationId,
      postId,
      publicationId
    );
    return {
      receipts,
      record: (receipt) =>
        this._postService.recordStoryFrameReceipt(
          integration.organizationId,
          postId,
          publicationId,
          receipt
        ),
    };
  }

  @ActivityMethod()
  async checkPostStatusWithReceipts(
    integration: Integration,
    pendingData: any,
    postId: string,
    publicationId: string
  ) {
    integration = await this._integrationService.decryptTokens(integration);
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    const context = await this.storyFrameReceiptContext(
      integration,
      postId,
      publicationId
    );
    return this.handleDisconnect(integration, (integration) =>
      this.pendingWithReconciliation(integration, pendingData, postId, (data) =>
        provider.checkPostStatusWithReceipts(
          integration.token,
          data,
          integration,
          context
        )
      )
    );
  }

  @ActivityMethod()
  async finalizePostWithReceipts(
    integration: Integration,
    pendingData: any,
    postId: string,
    publicationId: string
  ) {
    integration = await this._integrationService.decryptTokens(integration);
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    const startedAt = new Date().toISOString();
    return withHeartbeat(() =>
      this.handleDisconnect(integration, (integration) =>
        // Same in-activity retry as finalizePost (upstream refreshAndRepeat).
        // The receipt context is re-read for every attempt, so a frame that
        // was confirmed before the token was rejected is never sent again.
        this.refreshAndRepeat(
          integration,
          async (current) => {
            const context = await this.storyFrameReceiptContext(
              current,
              postId,
              publicationId
            );
            return this.pendingWithReconciliation(
              current,
              pendingData,
              postId,
              (data) =>
                provider.finalizePostWithReceipts(
                  current.token,
                  data,
                  current,
                  context
                ),
              true
            );
          },
          () =>
            this.markRepeatUncertain(
              integration,
              pendingData,
              postId,
              startedAt
            )
        )
      )
    );
  }

  @ActivityMethod()
  async inAppNotification(
    orgId: string,
    subject: string,
    message: string,
    sendEmail = false,
    digest = false,
    type: NotificationType = 'success'
  ) {
    await this._notificationService.inAppNotification(
      orgId,
      subject,
      message,
      sendEmail,
      // one summary mail after an outage, not one mail for each late post
      digest || message.includes(LATE_POST_MARK),
      type
    );
  }

  @ActivityMethod()
  async globalPlugs(integration: Integration) {
    return this._postService.checkPlugs(
      integration.organizationId,
      integration.providerIdentifier,
      integration.id
    );
  }

  @ActivityMethod()
  async changeState(id: string, state: State, err?: any, body?: any) {
    await this._postService.changeState(id, state, err, body);
  }

  @ActivityMethod()
  async internalPlugs(integration: Integration, settings: any) {
    return this._postService.checkInternalPlug(
      integration,
      integration.organizationId,
      integration.id,
      settings
    );
  }

  @ActivityMethod()
  async sendWebhooks(postId: string, orgId: string, integrationId: string) {
    // Webhooks are best-effort and run after the post already published, so a
    // failure here must not fail the workflow.
    try {
      const webhooks = (await this._webhookService.getWebhooks(orgId)).filter(
        (f) => {
          return (
            f.integrations.length === 0 ||
            f.integrations.some((i) => i.integration.id === integrationId)
          );
        }
      );

      if (webhooks.length === 0) {
        return;
      }

      const post = await this._postService.getPostByForWebhookId(
        postId,
        integrationId
      );
      await Promise.all(
        webhooks.map(async (webhook) => {
          try {
            // webhook.url is validated at save time, but DNS can change
            // between then and now - pin resolution like every other
            // user-influenced outbound request.
            await fetch(webhook.url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(post),
              // @ts-ignore — undici option, not in lib.dom fetch types
              dispatcher: getSsrfSafeDispatcher(),
            });
          } catch (e) {
            /**empty**/
          }
        })
      );
    } catch (err) {
      /**empty**/
    }
  }
  @ActivityMethod()
  async processPlug(data: {
    plugId: string;
    postId: string;
    delay: number;
    totalRuns: number;
    currentRun: number;
  }) {
    return this._integrationService.processPlugs(data);
  }

  @ActivityMethod()
  async processInternalPlug(data: {
    post: string;
    originalIntegration: string;
    integration: string;
    plugName: string;
    orgId: string;
    delay: number;
    information: any;
  }) {
    await this._integrationService.processInternalPlug(data);
  }

  @ActivityMethod()
  async refreshToken(
    integration: Integration
  ): Promise<false | AuthTokenDetails> {
    // The workflows call this from their catch block, an error thrown here
    // would fail the whole run: a token that cannot be read is answered like
    // a refresh that did not work, without flagging the channel
    try {
      integration = await this._integrationService.decryptTokens(integration);
    } catch (err) {
      console.error(
        `Could not read the tokens of integration ${integration?.id}:`,
        (err as Error)?.message
      );
      return false;
    }

    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      const refresh = await this._refreshIntegrationService.refresh(
        integration
      );
      if (!refresh) {
        return false;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return refresh;
    } catch (err) {
      await this._refreshIntegrationService.setBetweenSteps(
        integration,
        (err as Error)?.message || ''
      );
      return false;
    }
  }

  @ActivityMethod()
  async refreshTokenWithCause(
    integration: Integration,
    cause: string
  ): Promise<false | AuthTokenDetails> {
    // The workflows call this from their catch block, an error thrown here
    // would fail the whole run: a token that cannot be read is answered like
    // a refresh that did not work, without flagging the channel
    try {
      integration = await this._integrationService.decryptTokens(integration);
    } catch (err) {
      console.error(
        `Could not read the tokens of integration ${integration?.id}:`,
        (err as Error)?.message
      );
      return false;
    }

    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      const refresh = await this._refreshIntegrationService.refresh(
        integration,
        cause
      );
      if (!refresh) {
        return false;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return refresh;
    } catch (err) {
      await this._refreshIntegrationService.setBetweenSteps(
        integration,
        cause || (err as Error)?.message || ''
      );
      return false;
    }
  }
}
