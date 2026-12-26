import { findRecentMetaPublication } from './recent.publication';
import {
  AnalyticsBreakdown,
  AnalyticsData,
  AuthTokenDetails,
  AutomationComment,
  AutomationEvent,
  AutomationWebhookRequest,
  PendingCheckResponse,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';
import dayjs from 'dayjs';
import {
  BadBody,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import {
  FacebookDto,
  FACEBOOK_PRESET_MAX_CHARS,
} from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/facebook.dto';
import { DribbbleDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/dribbble.dto';
import { Integration } from '@prisma/client';
import { StoryFrameReceiptContext } from '@gitroom/nestjs-libraries/dtos/posts/story.frame.receipt.dto';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { timer } from '@gitroom/helpers/utils/timer';
import { createHmac, timingSafeEqual } from 'crypto';
import {
  AutomationAction,
  requestedScopes,
} from '@gitroom/nestjs-libraries/integrations/automation.decorator';
import { automationWebhooksEnabled } from '@gitroom/helpers/utils/automations.enabled';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { DashboardFunction } from '@gitroom/nestjs-libraries/integrations/dashboard.function.decorator';
import {
  fetchMetaJson,
  metaGraphUrl,
  requireMetaArray,
  requireMetaString,
} from '@gitroom/nestjs-libraries/integrations/social/meta.oauth.http';
import {
  facebookPageUrl,
  findFacebookStoryUrl,
} from '@gitroom/nestjs-libraries/integrations/social/facebook-story-url';

export const META_GRAPH_API_VERSION = 'v25.0';
// Meta's Page Story edges still require the v20 contract used by DappGo's
// Story publish flow. Keep general Page, Feed, OAuth, and analytics calls on
// the current Graph API version instead of globally downgrading the provider.
export const FACEBOOK_STORY_GRAPH_API_VERSION = 'v20.0';

// Graph's reaction keys, in the order and with the names Facebook shows them
const reactionNames = {
  like: 'Like',
  love: 'Love',
  haha: 'Haha',
  wow: 'Wow',
  sorry: 'Sad',
  anger: 'Angry',
};

// Graph's post_clicks_by_type keys, in a fixed order
const clickNames = {
  'link clicks': 'Link clicks',
  'photo view': 'Photo views',
  'video play': 'Video plays',
  'other clicks': 'Other clicks',
};

// Editing the AI self-disclosure of a Page post only exists from v27.0
const META_AI_DISCLOSURE_API_VERSION = 'v27.0';
const AI_DISCLOSURE_TIMEOUT = 30_000;
// Below the 8 minutes the blocking post() of the old workflows waits
const AI_VIDEO_WAIT = 7 * 60 * 1000;

@Rules(
  [
    "Facebook posts can be text only, or include photos or a video. If it's a story, it must have at least one attachment (photo or video), and each media is published as a separate story. Video posts (not stories) can carry an optional title.",
    'If the content of the post (text or pictures) was made with AI, ask the user if they want to mark it as AI, and set made_with_ai to true only when they say yes.',
    'made_with_ai applies to every post type and to stories.',
  ].join(' ')
)
export class FacebookProvider extends SocialAbstract implements SocialProvider {
  identifier = 'facebook';
  async findRecentPublication(
    integration: Integration,
    token: string,
    post: PostDetails,
    since: Date
  ): Promise<PostResponse | undefined> {
    if (post.settings?.post_type === 'story') return;
    const url = new URL(
      `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${integration.internalId}/published_posts`
    );
    url.search = new URLSearchParams({
      fields:
        'id,message,created_time,permalink_url,attachments{media_type,subattachments}',
      access_token: token,
      since: String(Math.floor(since.getTime() / 1000)),
      limit: '100',
    }).toString();
    return findRecentMetaPublication(
      (url) => this.fetch(url),
      url,
      post,
      since,
      (item) => {
        const attachments = item.attachments?.data;
        let mediaCount: number | undefined;
        if (attachments && !item.attachments.paging?.next) {
          const album = attachments.find((a: any) => a.media_type === 'album');
          if (album?.subattachments?.data && !album.subattachments.paging?.next)
            mediaCount = album.subattachments.data.length;
          else if (!album)
            mediaCount = attachments.filter((a: any) =>
              ['photo', 'video'].includes(a.media_type)
            ).length;
        }
        return {
          id: item.id,
          text: item.message || '',
          publishedAt: item.created_time,
          url: item.permalink_url || '',
          mediaCount,
        };
      }
    );
  }
  name = 'Facebook Page';
  isBetweenSteps = true;
  multiAdd = true;
  pageRequiredToPost = true;
  noRefreshBeforeCall = true;
  // Page insights keep two years and allow 90 days per since/until request
  analyticsPreviousPeriod = true;
  scopes = [
    'pages_show_list',
    'business_management',
    'pages_manage_posts',
    'pages_manage_engagement',
    'pages_read_engagement',
    'read_insights',
  ];
  // automations: page webhooks and private replies to comments
  optionalScopes = ['pages_manage_metadata', 'pages_messaging'];
  override maxConcurrentJob = 500; // Facebook has reasonable rate limits
  editor = 'normal' as const;
  autoLinkPreview = true;
  maxLength() {
    return 63206;
  }
  dto = FacebookDto;

  override async checkValidity(
    [firstPost]: Array<ValidityMedia[]>,
    settings: any
  ): Promise<string | true> {
    if (settings?.post_type === 'story') {
      if (!firstPost?.length) {
        return 'Story should have at least one media';
      }
    }
    return true;
  }

  override handleErrors(
    body: string,
    status: number
  ):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry';
        value: string;
      }
    | undefined {
    // Access token validation errors - require re-authentication
    if (body.indexOf('Error validating access token') > -1) {
      return {
        type: 'refresh-token' as const,
        value: 'Please re-authenticate your Facebook account',
      };
    }

    if (body.indexOf('REVOKED_ACCESS_TOKEN') > -1) {
      return {
        type: 'refresh-token' as const,
        value: 'Access token has been revoked, please re-authenticate',
      };
    }

    // The token is valid but belongs to the user, not to the page - the page
    // was never granted to the app, so only reconnecting can fix it
    if (
      body.indexOf(
        'Unpublished posts must be posted to a page as the page itself'
      ) > -1
    ) {
      return {
        type: 'refresh-token' as const,
        value:
          'Postiz is not authorized to publish as this page, please reconnect the channel',
      };
    }

    if (body.indexOf('(#200)') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Facebook rejected the post due to missing permissions. Make sure your Facebook account has full content access to the Page, then reconnect the channel.',
      };
    }

    if (body.indexOf('1366046') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Photos should be smaller than 4 MB and saved as JPG, PNG',
      };
    }

    // code 368 "Temporarily blocked for policies violations" (subcode
    // 1390008): Meta documents it as temporary, "wait and retry the operation"
    if (body.indexOf('1390008') > -1) {
      return {
        type: 'retry' as const,
        value: 'You are posting too fast, please slow down',
      };
    }

    // Content policy violations
    if (body.indexOf('1346003') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Content flagged as abusive by Facebook',
      };
    }

    if (body.indexOf('1404006') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          "We couldn't post your comment, A security check in facebook required to proceed.",
      };
    }

    // code 324 subcode 2069019 "Missing or invalid image file": Facebook
    // could not fetch the media URL. When Meta flags it is_transient the
    // file is fine and the fetch should simply be retried; Story uploads are
    // unpublished, so a retry can never duplicate a post.
    if (body.indexOf('2069019') > -1) {
      if (/"is_transient"\s*:\s*true/.test(body)) {
        return {
          type: 'retry' as const,
          value: 'Facebook could not fetch the media file, retrying',
        };
      }

      return {
        type: 'bad-body' as const,
        value: 'Invalid file',
      };
    }

    if (body.indexOf('1404102') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Content violates Facebook Community Standards',
      };
    }

    // Permission errors
    if (body.indexOf('1404078') > -1) {
      return {
        type: 'refresh-token' as const,
        value: 'Page publishing authorization required, please re-authenticate',
      };
    }

    if (body.indexOf('1366051') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'These photos were already posted.',
      };
    }

    if (body.indexOf('1609008') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Cannot post Facebook.com links',
      };
    }

    // Parameter validation errors
    if (body.indexOf('2061006') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid URL format in post content',
      };
    }

    if (body.indexOf('1349125') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid content format',
      };
    }

    if (body.indexOf('1404112') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'For security reasons, your account has limited access to the site for a few days',
      };
    }

    if (body.indexOf('Name parameter too long') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Post content is too long',
      };
    }

    // Service errors - checking specific subcodes first
    if (body.indexOf('1363047') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Facebook service temporarily unavailable',
      };
    }

    if (body.indexOf('1609010') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Facebook service temporarily unavailable',
      };
    }

    if (body.indexOf('4854002') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Confirm your identity before you can publish as this Page. Open the Facebook app on your phone and follow the instructions',
      };
    }
    if (body.indexOf('(#100) No permission to publish the video') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Facebook return: No permission to publish the video',
      };
    }
    if (/"error_subcode":459\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'Facebook is asking you to resolve a security check. Log in at facebook.com, complete it, then try again',
      };
    }
    if (/"error_subcode":492\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'Your Facebook user no longer has a role on this Page. Ask a Page admin to grant you a role, then reconnect the channel',
      };
    }
    if (body.indexOf('must be granted before impersonating') > -1) {
      return {
        type: 'refresh-token' as const,
        value:
          'Facebook Page permissions are missing, please reconnect the channel and allow all permissions',
      };
    }
    if (
      /"error_subcode":33\b/.test(body) &&
      body.indexOf('does not exist') > -1
    ) {
      return {
        type: 'bad-body' as const,
        value:
          'The Facebook Page or post this was targeting no longer exists, please reconnect the channel and schedule again',
      };
    }
    if (body.indexOf('Sorry, something went wrong') > -1) {
      return {
        type: 'retry' as const,
        value: 'Facebook is temporarily unavailable, please try again later',
      };
    }
    if (body.indexOf('490') > -1) {
      return {
        type: 'refresh-token' as const,
        value: 'Access token expired, please re-authenticate',
      };
    }

    if (status === 401) {
      return {
        type: 'bad-body' as const,
        value:
          'An unknown error occurred, please try again later or contact support',
      };
    }

    return undefined;
  }

  async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
    return {
      refreshToken: '',
      expiresIn: 0,
      accessToken: '',
      id: '',
      name: '',
      picture: '',
      username: '',
    };
  }

  async generateAuthUrl() {
    const state = makeSecureId(6);
    const loginConfigId = process.env.FACEBOOK_LOGIN_CONFIG_ID?.trim();
    const loginConfigQuery = loginConfigId
      ? `&config_id=${encodeURIComponent(
          loginConfigId
        )}&response_type=code&override_default_response_type=true`
      : '';
    return {
      url:
        `https://www.facebook.com/${META_GRAPH_API_VERSION}/dialog/oauth` +
        `?client_id=${process.env.FACEBOOK_APP_ID}` +
        `&redirect_uri=${encodeURIComponent(
          `${process.env.FRONTEND_URL}/integrations/social/facebook`
        )}` +
        `&state=${state}` +
        `&scope=${requestedScopes(this).join(',')}` +
        // a permission declined once is only asked again with rerequest, a
        // reconnect must be able to grant the optional ones
        `&auth_type=rerequest` +
        loginConfigQuery,
      codeVerifier: makeSecureId(10),
      state,
    };
  }

  async reConnect(
    id: string,
    requiredId: string,
    accessToken: string
  ): Promise<Omit<AuthTokenDetails, 'refreshToken' | 'expiresIn'>> {
    const information = await this.fetchPageInformation(accessToken, {
      page: requiredId,
    });

    return {
      id: information.id,
      name: information.name,
      accessToken: information.access_token,
      picture: information.picture,
      username: information.username,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const getAccessToken = await fetchMetaJson<Record<string, unknown>>(
      'facebook',
      'code-exchange',
      metaGraphUrl(META_GRAPH_API_VERSION, 'oauth/access_token', {
        client_id: process.env.FACEBOOK_APP_ID,
        redirect_uri: `${process.env.FRONTEND_URL}/integrations/social/facebook`,
        client_secret: process.env.FACEBOOK_APP_SECRET,
        code: params.code,
      })
    );
    const shortLivedToken = requireMetaString(
      'facebook',
      'code-exchange',
      getAccessToken,
      'access_token'
    );

    const longLivedToken = await fetchMetaJson<Record<string, unknown>>(
      'facebook',
      'long-lived-token-exchange',
      metaGraphUrl(META_GRAPH_API_VERSION, 'oauth/access_token', {
        grant_type: 'fb_exchange_token',
        client_id: process.env.FACEBOOK_APP_ID,
        client_secret: process.env.FACEBOOK_APP_SECRET,
        fb_exchange_token: shortLivedToken,
        fields: 'access_token,expires_in',
      })
    );
    const accessToken = requireMetaString(
      'facebook',
      'long-lived-token-exchange',
      longLivedToken,
      'access_token'
    );

    const permissionPayload = await fetchMetaJson<Record<string, unknown>>(
      'facebook',
      'permissions',
      metaGraphUrl(META_GRAPH_API_VERSION, 'me/permissions', {
        access_token: accessToken,
      })
    );
    const data = requireMetaArray(
      'facebook',
      'permissions',
      permissionPayload,
      'data'
    );
    const permissions = data
      .filter((permission): permission is Record<string, unknown> => {
        return (
          typeof permission === 'object' &&
          permission !== null &&
          !Array.isArray(permission)
        );
      })
      .filter((d: any) => d.status === 'granted')
      .map((p: any) => p.permission);
    this.checkScopes(this.scopes, permissions);

    const identity = await fetchMetaJson<Record<string, unknown>>(
      'facebook',
      'identity',
      metaGraphUrl(META_GRAPH_API_VERSION, 'me', {
        fields: 'id,name,picture',
        access_token: accessToken,
      })
    );
    const id = requireMetaString('facebook', 'identity', identity, 'id');
    const name = requireMetaString('facebook', 'identity', identity, 'name');
    const picture = identity.picture as { data?: { url?: string } } | undefined;

    return {
      id,
      name,
      accessToken,
      refreshToken: accessToken,
      expiresIn: dayjs().add(59, 'days').unix() - dayjs().unix(),
      picture: picture?.data?.url || '',
      username: '',
      scopes: permissions,
    };
  }

  @DashboardFunction()
  async pages(accessToken: string) {
    const seenIds = new Set<string>();
    const allPages: any[] = [];

    const fetchPaginated = async (startUrl: string) => {
      let nextUrl: string | undefined = startUrl;
      while (nextUrl) {
        const response = await (await fetch(nextUrl)).json();
        if (response.data) {
          for (const page of response.data) {
            if (!seenIds.has(page.id)) {
              seenIds.add(page.id);
              allPages.push(page);
            }
          }
        }
        nextUrl = response.paging?.next;
      }
    };

    // Fetch pages the user explicitly shared during the OAuth dialog
    await fetchPaginated(
      `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me/accounts?fields=id,username,name,access_token,picture.type(large)&limit=100&access_token=${accessToken}`
    );

    // Also fetch pages via Business Manager API to discover pages
    // not selected during the OAuth page selection step
    try {
      let bizUrl:
        | string
        | undefined = `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me/businesses?access_token=${accessToken}`;

      while (bizUrl) {
        const bizResponse = await (await fetch(bizUrl)).json();
        if (bizResponse.data) {
          for (const business of bizResponse.data) {
            try {
              await fetchPaginated(
                `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${business.id}/owned_pages?fields=id,username,name,access_token,picture.type(large)&limit=100&access_token=${accessToken}`
              );
            } catch {
              // Continue with other businesses
            }

            try {
              await fetchPaginated(
                `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${business.id}/client_pages?fields=id,username,name,access_token,picture.type(large)&limit=100&access_token=${accessToken}`
              );
            } catch {
              // Continue with other businesses
            }
          }
        }
        bizUrl = bizResponse.paging?.next;
      }
    } catch {
      // Business Manager API not available for all users
    }

    // Pages listed without an access_token were never granted to the app in
    // the Facebook dialog, so no page token can be issued for them
    return allPages.map((p: any) => ({
      ...p,
      disabledReason: !p.access_token ? 'not_granted' : undefined,
    }));
  }

  async fetchPageInformation(accessToken: string, data: { page: string }) {
    const pageId = data.page;
    const fields = 'id,username,name,access_token,picture.type(large)';
    let foundWithoutToken = false;

    const searchPaginated = async (startUrl: string) => {
      let url: string | undefined = startUrl;
      while (url) {
        const response = await (await fetch(url)).json();
        if (response.data) {
          const page = response.data.find(
            (p: any) => String(p.id) === String(pageId)
          );
          // A page listed through a business the user has no role on comes
          // back without a page token, keep looking for a listing that has one
          if (page && !page.access_token) {
            foundWithoutToken = true;
          } else if (page) {
            return {
              id: page.id,
              name: page.name,
              access_token: page.access_token,
              picture: page.picture?.data?.url || '',
              username: page.username,
            };
          }
        }
        url = response.paging?.next;
      }
      return null;
    };

    // 1. Check /me/accounts
    const fromAccounts = await searchPaginated(
      `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me/accounts?fields=${fields}&limit=100&access_token=${accessToken}`
    );
    if (fromAccounts) return fromAccounts;

    // 2. Check Business Manager owned_pages and client_pages
    try {
      let bizUrl:
        | string
        | undefined = `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me/businesses?access_token=${accessToken}`;

      while (bizUrl) {
        const bizResponse = await (await fetch(bizUrl)).json();
        if (bizResponse.data) {
          for (const business of bizResponse.data) {
            try {
              const fromOwned = await searchPaginated(
                `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${business.id}/owned_pages?fields=${fields}&limit=100&access_token=${accessToken}`
              );
              if (fromOwned) return fromOwned;
            } catch {
              // Continue with other businesses
            }

            try {
              const fromClient = await searchPaginated(
                `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${business.id}/client_pages?fields=${fields}&limit=100&access_token=${accessToken}`
              );
              if (fromClient) return fromClient;
            } catch {
              // Continue with other businesses
            }
          }
        }
        bizUrl = bizResponse.paging?.next;
      }
    } catch {
      // Business Manager API not available for all users
    }

    if (foundWithoutToken) {
      throw new Error(
        'Your Facebook user has no permission to manage this page. Ask a page admin for full content access, then reconnect the channel'
      );
    }

    throw new Error('Page not found in your accounts');
  }

  // Single, read-only status check of a story video - the polling loop that
  // used to live inside post() is now driven by the post workflow.
  private async fbVideoStatus(videoId: string, accessToken: string) {
    const { status } = await (
      await this.fetch(
        `https://graph.facebook.com/${FACEBOOK_STORY_GRAPH_API_VERSION}/${videoId}?fields=status&access_token=${accessToken}`,
        undefined,
        '',
        0,
        true
      )
    ).json();

    const videoStatus = status?.video_status || 'in_progress';

    if (videoStatus === 'error') {
      throw new BadBody(
        this.identifier,
        JSON.stringify({ status }),
        '{}',
        'Video processing failed'
      );
    }

    return videoStatus === 'upload_complete' || videoStatus === 'ready';
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails<FacebookDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const isStory = firstPost?.settings?.post_type === 'story';

    if (isStory) {
      // Only upload the media here - uploads are invisible until the
      // publish calls, which run one at a time in finalizePost so a failure
      // can never re-publish the stories that already went out.
      const items = [];
      for (const media of firstPost?.media || []) {
        if (hasExtension(media.path, 'mp4')) {
          const { video_id, upload_url } = await (
            await this.fetch(
              `https://graph.facebook.com/${FACEBOOK_STORY_GRAPH_API_VERSION}/${id}/video_stories?upload_phase=start&access_token=${accessToken}`,
              {
                method: 'POST',
              },
              'start video story upload'
            )
          ).json();

          await this.fetch(
            upload_url,
            {
              method: 'POST',
              headers: {
                Authorization: `OAuth ${accessToken}`,
                file_url: media.path,
              },
            },
            'upload video story'
          );

          items.push({ kind: 'video', mediaId: video_id });
        } else {
          const { id: photoId } = await (
            await this.fetch(
              `https://graph.facebook.com/${FACEBOOK_STORY_GRAPH_API_VERSION}/${id}/photos?access_token=${accessToken}`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  url: media.path,
                  published: false,
                }),
              },
              'upload photo story'
            )
          ).json();

          items.push({ kind: 'photo', mediaId: photoId });
        }
      }

      return [
        {
          id: firstPost.id,
          postId: '',
          releaseURL: '',
          status: 'pending',
          pendingData: {
            postType: 'story',
            items,
            publishedCount: 0,
            lastPostId: '',
            madeWithAi: this.assetBoolean(firstPost?.settings?.made_with_ai),
          },
        },
      ];
    }

    return this.postNonStory(id, accessToken, postDetails);
  }

  override async checkPostStatus(
    accessToken: string,
    pendingData: {
      postType: 'story' | 'video';
      items: { kind: 'video' | 'photo'; mediaId: string }[];
      publishedCount: number;
      lastPostId: string;
      madeWithAi?: boolean;
      videoId?: string;
      started?: number;
      attempting?: number | null;
      confirmed?: boolean;
    },
    integration: Integration
  ): Promise<PendingCheckResponse> {
    if (pendingData.postType === 'video') {
      return this.checkAiVideoStatus(accessToken, pendingData);
    }

    // A confirmed publish attempt died without reporting its result: Facebook
    // has no API to ask whether a story was published, so never publish that
    // item again - stop with an explicit warning instead.
    if (pendingData.attempting != null && pendingData.confirmed) {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'Facebook may have already published part of the story, please check your page before posting again to avoid duplicates'
      );
    }

    // wait for every not-yet-published video to finish processing, photos are
    // ready as soon as they are uploaded
    for (const item of pendingData.items.slice(pendingData.publishedCount)) {
      if (item.kind !== 'video') {
        continue;
      }

      if (!(await this.fbVideoStatus(item.mediaId, accessToken))) {
        return { status: 'pending', pendingData };
      }
    }

    // witness the armed publish so finalizePost knows the attempt is uniquely
    // accounted for before it mutates anything
    if (pendingData.attempting != null && !pendingData.confirmed) {
      return {
        status: 'ready',
        pendingData: { ...pendingData, confirmed: true },
      };
    }

    return { status: 'ready', pendingData };
  }

  override async finalizePost(
    accessToken: string,
    pendingData: {
      postType: 'story' | 'video';
      items: { kind: 'video' | 'photo'; mediaId: string }[];
      publishedCount: number;
      lastPostId: string;
      madeWithAi?: boolean;
      videoId?: string;
      started?: number;
      attempting?: number | null;
      confirmed?: boolean;
    },
    integration: Integration
  ): Promise<PendingCheckResponse> {
    if (pendingData.postType === 'video') {
      await this.markVideoAsAiGenerated(
        integration.internalId,
        pendingData.videoId,
        accessToken
      );

      return {
        status: 'completed',
        postId: pendingData.videoId,
        releaseURL: 'https://www.facebook.com/reel/' + pendingData.videoId,
      };
    }

    return this.finalizeStoryPost(accessToken, pendingData, integration);
  }

  override async checkPostStatusWithReceipts(
    accessToken: string,
    pendingData: Parameters<FacebookProvider['finalizePost']>[1],
    integration: Integration,
    context: StoryFrameReceiptContext
  ): Promise<PendingCheckResponse> {
    // Video posts have no story frames: the plain flow handles them (AI label, then done).
    if (pendingData.postType === 'video') {
      return this.checkPostStatus(accessToken, pendingData, integration);
    }
    let state = pendingData;
    // A persisted confirmation closes the crash window after receipt commit
    // but before the activity result reached Temporal. Never republish it.
    while (state.publishedCount < state.items.length) {
      const receipt = context.receipts.find(
        (r) => r.frameIndex === state.publishedCount
      );
      if (!receipt) break;
      state = {
        ...state,
        publishedCount: state.publishedCount + 1,
        lastPostId: receipt.platformId,
        attempting: null,
        confirmed: false,
      };
    }
    if (state.publishedCount === state.items.length) {
      return {
        status: 'completed',
        postId: state.lastPostId,
        releaseURL: await this.resolveFacebookStoryUrl(
          state.lastPostId,
          accessToken,
          integration
        ),
      };
    }
    return this.checkPostStatus(accessToken, state, integration);
  }

  override async finalizePostWithReceipts(
    accessToken: string,
    pendingData: Parameters<FacebookProvider['finalizePost']>[1],
    integration: Integration,
    context: StoryFrameReceiptContext
  ): Promise<PendingCheckResponse> {
    if (pendingData.postType === 'video') {
      return this.finalizePost(accessToken, pendingData, integration);
    }
    return this.finalizeStoryPost(
      accessToken,
      pendingData,
      integration,
      context
    );
  }

  private async finalizeStoryPost(
    accessToken: string,
    pendingData: Parameters<FacebookProvider['finalizePost']>[1],
    integration: Integration,
    context?: StoryFrameReceiptContext
  ): Promise<PendingCheckResponse> {
    // Publish exactly one story per call, with an arm -> confirm -> publish
    // handshake: the publish only runs after checkPostStatus witnessed the
    // intent, so a run that dies mid-publish is detectable and the item is
    // never published twice.
    if (pendingData.attempting == null || !pendingData.confirmed) {
      return {
        status: 'pending',
        pendingData: {
          ...pendingData,
          attempting: pendingData.publishedCount,
          confirmed: false,
        },
      };
    }

    const item = pendingData.items[pendingData.publishedCount];

    const { post_id: storyPostId } = await (
      await this.fetch(
        item.kind === 'video'
          // Stories stay on the fork's pinned Graph version, which upstream's
          // is_ai_generated story flag was never tested on: it is not sent.
          ? `https://graph.facebook.com/${FACEBOOK_STORY_GRAPH_API_VERSION}/${integration.internalId}/video_stories?upload_phase=finish&video_id=${item.mediaId}&access_token=${accessToken}`
          : `https://graph.facebook.com/${FACEBOOK_STORY_GRAPH_API_VERSION}/${integration.internalId}/photo_stories?photo_id=${item.mediaId}&access_token=${accessToken}`,
        {
          method: 'POST',
        },
        item.kind === 'video'
          ? 'finish video story upload'
          : 'publish photo story'
      )
    ).json();

    if (context) {
      if (
        typeof storyPostId !== 'string' ||
        !storyPostId.trim() ||
        storyPostId === item.mediaId
      ) {
        throw new BadBody(
          this.identifier,
          '{}',
          '{}',
          'Story publish outcome unknown; no confirmed platform ID; check the page before retrying'
        );
      }
      await context.record({
        frameIndex: pendingData.publishedCount,
        platformId: storyPostId,
        confirmedAt: new Date().toISOString(),
        status: 'confirmed',
      });
    }

    const publishedCount = pendingData.publishedCount + 1;

    if (publishedCount < pendingData.items.length) {
      return {
        status: 'pending',
        pendingData: {
          ...pendingData,
          publishedCount,
          lastPostId: storyPostId,
          attempting: null,
          confirmed: false,
        },
      };
    }

    // Facebook's photo_stories/video_stories publish response contains a
    // post_id, but that ID is not the public Story viewer URL. Meta exposes
    // the canonical URL on the Page Stories edge; use it instead of building
    // the known-invalid /stories/<post_id> URL. URL lookup is cosmetic after
    // the publish mutation, so a lookup failure must not cause a retry that
    // could publish a duplicate Story.
    const releaseURL = await this.resolveFacebookStoryUrl(
      storyPostId,
      accessToken,
      integration
    );

    return {
      status: 'completed',
      postId: storyPostId,
      releaseURL,
    };
  }

  private async resolveFacebookStoryUrl(
    storyPostId: string,
    accessToken: string,
    integration: Integration
  ): Promise<string> {
    const pageUrl = facebookPageUrl(
      integration.profile,
      integration.internalId
    );

    try {
      const response = await this.fetch(
        `https://graph.facebook.com/${FACEBOOK_STORY_GRAPH_API_VERSION}/${
          integration.internalId
        }/stories?fields=post_id,url&access_token=${encodeURIComponent(
          accessToken
        )}`,
        undefined,
        'resolve Facebook Story URL'
      );
      const body = await response.json();
      const canonicalUrl = findFacebookStoryUrl(body?.data, storyPostId);

      if (canonicalUrl) return canonicalUrl;
    } catch {
      // The Story is already live. Never rethrow a cosmetic URL lookup error:
      // the workflow would otherwise retry the publish mutation and risk a
      // duplicate. The durable Page URL below is explicit and honest.
    }

    console.warn(
      '[facebook] Story published but Meta did not return a canonical Story URL; using the Page URL fallback'
    );
    return pageUrl;
  }

  // Old blocking behavior, kept for workflow versions before v1.0.6 that don't
  // know how to resolve a `pending` response.
  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<FacebookDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const [response] = await this.postPending(
      id,
      accessToken,
      postDetails,
      integration
    );

    if (response.status !== 'pending') {
      return [response];
    }

    let pendingData = response.pendingData;
    const started = Date.now();

    // eslint-disable-next-line no-constant-condition
    while (true) {
      // Cap below the 10-minute activity timeout of the old workflows using
      // this method: failing here (non-retryable) is safe, timing the
      // activity out is not - a retried activity would publish again.
      if (Date.now() - started > 8 * 60 * 1000) {
        throw new BadBody(
          this.identifier,
          '{}',
          '{}',
          'Video processing timed out'
        );
      }

      const check = await this.checkPostStatus(
        accessToken,
        pendingData,
        integration
      );

      if (check.status === 'pending') {
        pendingData = check.pendingData;
        await timer(10000);
        continue;
      }

      const result =
        check.status === 'ready'
          ? await this.finalizePost(accessToken, check.pendingData, integration)
          : check;

      if (result.status === 'completed') {
        return [
          {
            id: firstPost.id,
            postId: result.postId,
            releaseURL: result.releaseURL,
            status: 'success',
          },
        ];
      }

      pendingData = result.pendingData;
    }
  }

  // The feed publish call has no AI parameter: Facebook only takes the AI
  // self-disclosure as an edit of the published post. The post is live at this
  // point, so never fail (and risk re-publishing) it over the label - a call
  // that stalls would do the same through the activity timeout, hence the
  // deadline.
  private async markAsAiGenerated(postId: string, accessToken: string) {
    try {
      await this.fetch(
        `https://graph.facebook.com/${META_AI_DISCLOSURE_API_VERSION}/${postId}?access_token=${accessToken}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            is_ai_generated: true,
          }),
          signal: AbortSignal.timeout(AI_DISCLOSURE_TIMEOUT),
        },
        'mark as AI generated'
      );
    } catch (err) {
      console.warn('Facebook did not add the AI generated label to the post', {
        postId,
        facebook: (err as any)?.details?.[0]?.json,
        message: (err as any)?.message,
      });
    }
  }

  // The video is live (or about to be) at this point, so this never fails or
  // leaves the post unconfirmed: without a verdict in time it completes
  // without the label.
  private async checkAiVideoStatus(
    accessToken: string,
    pendingData: { videoId?: string; started?: number }
  ): Promise<PendingCheckResponse> {
    const completed = {
      status: 'completed' as const,
      postId: pendingData.videoId,
      releaseURL: 'https://www.facebook.com/reel/' + pendingData.videoId,
    };

    try {
      const { status } = await (
        await this.fetch(
          `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${pendingData.videoId}?fields=status&access_token=${accessToken}`,
          {
            signal: AbortSignal.timeout(AI_DISCLOSURE_TIMEOUT),
          },
          '',
          0,
          true
        )
      ).json();

      if (status?.video_status === 'ready') {
        return { status: 'ready', pendingData };
      }

      if (status?.video_status === 'error') {
        return completed;
      }
    } catch (err) {
      // a failed check is tried again on the next one
    }

    if (Date.now() - pendingData.started > AI_VIDEO_WAIT) {
      console.warn('Facebook did not add the AI generated label to the post', {
        postId: pendingData.videoId,
        message: 'The video was not ready in time',
      });
      return completed;
    }

    return { status: 'pending', pendingData };
  }

  // Facebook only shows the label on a video when the edit goes to its Page
  // post, an edit of the video id is accepted and does nothing. The edit is
  // refused until the video finished processing.
  private async markVideoAsAiGenerated(
    id: string,
    videoId: string,
    accessToken: string
  ) {
    try {
      const { post_id } = await (
        await this.fetch(
          `https://graph.facebook.com/${META_AI_DISCLOSURE_API_VERSION}/${videoId}?fields=post_id&access_token=${accessToken}`,
          {
            signal: AbortSignal.timeout(AI_DISCLOSURE_TIMEOUT),
          },
          'read video post id'
        )
      ).json();

      if (!post_id) {
        throw new Error('Facebook returned no post id for the video');
      }

      await this.markAsAiGenerated(`${id}_${post_id}`, accessToken);
    } catch (err) {
      console.warn('Facebook did not add the AI generated label to the post', {
        postId: videoId,
        facebook: (err as any)?.details?.[0]?.json,
        message: (err as any)?.message,
      });
    }
  }

  private async postNonStory(
    id: string,
    accessToken: string,
    postDetails: PostDetails<FacebookDto>[]
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;

    let finalId = '';
    let finalUrl = '';
    if (hasExtension(firstPost?.media?.[0]?.path, 'mp4')) {
      const {
        id: videoId,
        permalink_url,
        ...all
      } = await (
        await this.fetch(
          `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${id}/videos?access_token=${accessToken}&fields=id,permalink_url`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              file_url: firstPost?.media?.[0]?.path!,
              description: firstPost.message,
              ...(firstPost?.settings?.title
                ? { title: firstPost.settings.title }
                : {}),
              published: true,
            }),
          },
          'upload mp4'
        )
      ).json();

      finalUrl = 'https://www.facebook.com/reel/' + videoId;
      finalId = videoId;

      if (this.assetBoolean(firstPost?.settings?.made_with_ai)) {
        return [
          {
            id: firstPost.id,
            postId: '',
            releaseURL: '',
            status: 'pending',
            pendingData: {
              postType: 'video',
              videoId,
              started: Date.now(),
            },
          },
        ];
      }
    } else {
      const uploadPhotos = !firstPost?.media?.length
        ? []
        : await Promise.all(
            firstPost.media.map(async (media) => {
              const { id: photoId } = await (
                await this.fetch(
                  `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${id}/photos?access_token=${accessToken}`,
                  {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                      url: media.path,
                      published: false,
                    }),
                  },
                  'upload images slides'
                )
              ).json();

              return { media_fbid: photoId };
            })
          );

      // Background presets are only valid on text-only posts (no media) and
      // Facebook caps them at ~130 chars, so we only attach the preset when it
      // can apply.
      const presetId =
        !uploadPhotos?.length &&
        firstPost?.settings?.text_format_preset_id &&
        (firstPost.message?.length || 0) <= FACEBOOK_PRESET_MAX_CHARS
          ? firstPost.settings.text_format_preset_id
          : undefined;

      const publishFeed = async (withPreset: boolean) =>
        (
          await this.fetch(
            `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${id}/feed?access_token=${accessToken}&fields=id,permalink_url`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                ...(uploadPhotos?.length
                  ? { attached_media: uploadPhotos }
                  : {}),
                ...(firstPost?.settings?.url
                  ? { link: firstPost.settings.url }
                  : {}),
                ...(withPreset && presetId
                  ? { text_format_preset_id: presetId }
                  : {}),
                message: firstPost.message,
                published: true,
              }),
            },
            'finalize upload'
          )
        ).json();

      // Facebook exposes no official preset list and adds/retires backgrounds
      // over time, so a stale text_format_preset_id can make FB reject the whole
      // post. Observed Graph API responses for a bad preset:
      //   - malformed id  -> HTTP 400, code 100, message names
      //                      "text_format_preset_id" explicitly
      //   - retired numeric id -> HTTP 500, code 1, generic "unknown error"
      //     (our fetch() retries 500s and then reports it with the body stripped)
      // So retry once without the preset on an explicit preset error or a
      // generic/unknown failure, but never on a recognized auth/token error
      // (dropping the background can't fix that). A retry that only succeeds once
      // the preset is removed confirms the preset was the cause.
      const isPresetRejection = (err: any): boolean => {
        const detail = `${err?.details?.[0]?.json ?? ''} ${err?.message ?? ''}`;
        if (
          /access token|re-authenticate|revoked|"code":\s*190\b/i.test(detail)
        ) {
          return false;
        }
        return (
          /text_format_preset_id/i.test(detail) ||
          /"code":\s*1\b/.test(detail) ||
          String(err?.message) === 'Unknown Error'
        );
      };

      let feedResult: any;
      try {
        feedResult = await publishFeed(!!presetId);
      } catch (err) {
        if (!presetId || !isPresetRejection(err)) {
          throw err;
        }
        // Surface the (recovered) rejection in the logs, since the fallback
        // below makes the activity succeed and Facebook's error would otherwise
        // be swallowed silently.
        console.warn(
          'Facebook rejected text_format_preset_id — dropping the background and publishing as plain text',
          {
            preset: presetId,
            facebook: (err as any)?.details?.[0]?.json,
            message: (err as any)?.message,
          }
        );
        feedResult = await publishFeed(false);
      }

      const { id: postId, permalink_url, ...all } = feedResult;

      finalUrl = permalink_url;
      finalId = postId;

      if (this.assetBoolean(firstPost?.settings?.made_with_ai)) {
        await this.markAsAiGenerated(postId, accessToken);
      }
    }

    return [
      {
        id: firstPost.id,
        postId: finalId,
        releaseURL: finalUrl,
        status: 'success',
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<FacebookDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    const replyToId = lastCommentId || postId;

    const data = await (
      await this.fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${replyToId}/comments?access_token=${accessToken}&fields=id,permalink_url`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            ...(commentPost.media?.length
              ? { attachment_url: commentPost.media[0].path }
              : {}),
            message: commentPost.message,
          }),
        },
        'add comment'
      )
    ).json();

    return [
      {
        id: commentPost.id,
        postId: data.id,
        releaseURL: data.permalink_url,
        status: 'success',
      },
    ];
  }

  analyticsDays() {
    return [7, 30, 90];
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number,
    offset = 0
  ): Promise<AnalyticsData[]> {
    // offset moves the window back, its length stays `date` days
    // an earlier window ends the day before the current one starts
    const end = dayjs().subtract(offset ? offset + 1 : 0, 'day');
    const until = end.endOf('day').unix();
    const since = end.subtract(date, 'day').unix();

    // Reach/impression metrics (page_impressions_unique, page_posts_impressions_unique,
    // page_video_views) were deprecated by Meta on 2026-06-15 and now return an
    // "invalid metric" error. They are replaced by the Media Views metrics, which
    // require Graph API v23.0+:
    //   - page_total_media_view_unique: total unique views on the page's media (reach)
    //   - page_media_view: total media views, broken down between paid and organic
    const { data, error } = await (
      await fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${id}/insights?metric=page_total_media_view_unique,page_media_view,page_post_engagements,page_daily_follows&access_token=${accessToken}&period=day&since=${since}&until=${until}`
      )
    ).json();

    // Throw so checkAnalytics doesn't cache the empty result for an hour.
    if (error) {
      console.warn('Facebook page insights returned an error:', { id, error });
      throw new Error(error.message);
    }

    // page_media_view returns paid/organic breakdowns as an object; sum them to
    // keep the single-total UI working.
    const sumValue = (value: any): number => {
      if (value && typeof value === 'object') {
        return Object.values(value as Record<string, number>).reduce(
          (sum: number, v: number) => sum + (Number(v) || 0),
          0
        );
      }
      return Number(value) || 0;
    };

    return (
      data?.map((d: any) => ({
        label:
          d.name === 'page_total_media_view_unique'
            ? 'Page Impressions'
            : d.name === 'page_post_engagements'
            ? 'Posts Engagement'
            : d.name === 'page_daily_follows'
            ? 'Page followers'
            : 'Media views',
        percentageChange: 5,
        // daily unique viewers double count when days are added
        aggregation:
          d.name === 'page_total_media_view_unique' ? 'average' : 'sum',
        data: d?.values?.map((v: any) => ({
          total: sumValue(v.value),
          date: dayjs(v.end_time).format('YYYY-MM-DD'),
        })),
      })) || []
    );
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    // The stored id (releaseId) shape depends on the post type set in post():
    //   - feed post  -> `{pageid}_{postid}` (contains `_`), has an `insights` edge
    //   - reel/video -> bare numeric video id, NO `insights` edge (only `video_insights`)
    //   - story      -> bare story id, no usable insights via this path
    // There is no separate stored type, so id shape is the discriminator. Calling
    // `/{videoId}/insights` on a video/story node returns
    // `(#100) Tried accessing nonexisting field (insights)`, which is what surfaced
    // in prod as "Error fetching Facebook post analytics: ApplicationFailure". Route
    // bare ids to the video-only edge instead.
    if (!postId.includes('_')) {
      return this.videoPostAnalytics(accessToken, postId, today);
    }

    try {
      // Fetch post insights from Facebook Graph API.
      // post_impressions_unique was deprecated by Meta on 2026-06-15; it is replaced
      // by post_total_media_view_unique (unique media views = reach), available on
      // Graph API v23.0+. Engagement metrics below are unaffected.
      const { data } = await (
        await fetch(
          `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${postId}/insights?metric=post_total_media_view_unique,post_reactions_by_type_total,post_clicks,post_clicks_by_type&access_token=${accessToken}`
        )
      ).json();

      if (!data || data.length === 0) {
        return [];
      }

      const result: AnalyticsData[] = [];

      for (const metric of data) {
        const value = metric.values?.[0]?.value;
        if (value === undefined) continue;

        let label = '';
        let total = '';
        let breakdowns: AnalyticsBreakdown[] = [];

        switch (metric.name) {
          case 'post_total_media_view_unique':
            label = 'Impressions';
            total = String(value);
            break;
          case 'post_clicks':
            label = 'Clicks';
            total = String(value);
            break;
          case 'post_clicks_by_type':
            // This returns an object with click types
            if (typeof value === 'object') {
              const totalClicks = Object.values(
                value as Record<string, number>
              ).reduce((sum: number, v: number) => sum + v, 0);
              label = 'Clicks by Type';
              total = String(totalClicks);
              breakdowns = this.toBreakdown('Click type', value, clickNames);
            }
            break;
          case 'post_reactions_by_type_total':
            // This returns an object with reaction types
            if (typeof value === 'object') {
              const totalReactions = Object.values(
                value as Record<string, number>
              ).reduce((sum: number, v: number) => sum + v, 0);
              label = 'Reactions';
              total = String(totalReactions);
              breakdowns = this.toBreakdown('Reaction', value, reactionNames);
            }
            break;
        }

        if (label) {
          result.push({
            label,
            percentageChange: 0,
            ...(breakdowns.length ? { breakdowns } : {}),
            data: [{ total, date: today }],
          });
        }
      }

      return result;
    } catch (err) {
      console.error('Error fetching Facebook post analytics:', err);
      return [];
    }
  }

  // Video/reel posts store a bare video id whose node has no `insights` edge; their
  // analytics live on the `/{videoId}/video_insights` edge instead. Story posts also
  // store a bare id but have no usable insights here — the video_insights call comes
  // back with an `error` (or empty data), which we swallow to an empty result so a
  // single story/video can't break the statistics page.
  private async videoPostAnalytics(
    accessToken: string,
    videoId: string,
    today: string
  ): Promise<AnalyticsData[]> {
    try {
      // Metric names verified against the Graph API v23.0 video_insights docs:
      //   - total_video_views: 3s+ (or full, if shorter) plays
      //   - total_video_reactions_by_type_total: reactions object, keyed by type
      // total_video_impressions is no longer accepted (Graph answers
      // "The value must be a valid insights metric", which fails the whole
      // request), so it is not requested.
      // Reels never return the total_video_* metrics (the edge answers with an
      // empty data array), only the reels ones, so both sets are requested at
      // once and Graph simply omits the metrics that don't apply:
      //   - fb_reels_total_plays: plays including replays
      //   - post_video_likes_by_reaction_type: reactions object, keyed by type
      //   - post_video_social_actions: comments/shares object, keyed by type
      // Use plain fetch (not this.fetch) so a `(#100) nonexisting field` / story
      // response doesn't throw an ApplicationFailure — we want a quiet `[]` instead.
      const { data, error } = await (
        await fetch(
          `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${videoId}/video_insights?metric=total_video_views,total_video_reactions_by_type_total,fb_reels_total_plays,post_video_likes_by_reaction_type,post_video_social_actions&access_token=${accessToken}`
        )
      ).json();

      // Stories (and videos without this edge) come back with an error / no data —
      // return an empty result quietly rather than logging a scary error. But a
      // `nonexisting field (video_insights)` is the only "expected" error here; any
      // other error (bad metric name, token, permissions) means the fix is silently
      // returning empty when it shouldn't be, so surface it as a warning (not a throw,
      // not a scary error) so it's diagnosable without breaking the statistics page.
      if (error || !data || data.length === 0) {
        if (error && !/nonexisting field/i.test(error.message || '')) {
          console.warn('Facebook video_insights returned an error:', {
            videoId,
            error,
          });
        }
        return [];
      }

      const result: AnalyticsData[] = [];

      for (const metric of data) {
        const value = metric.values?.[0]?.value;
        if (value === undefined) continue;

        let label = '';
        let total = '';
        let breakdowns: AnalyticsBreakdown[] = [];

        switch (metric.name) {
          case 'total_video_views':
            label = 'Views';
            total = String(value);
            break;
          case 'fb_reels_total_plays':
            label = 'Plays';
            total = String(value);
            break;
          case 'total_video_reactions_by_type_total':
          case 'post_video_likes_by_reaction_type':
            // This returns an object with reaction types
            if (typeof value === 'object') {
              const totalReactions = Object.values(
                value as Record<string, number>
              ).reduce((sum: number, v: number) => sum + v, 0);
              label = 'Reactions';
              total = String(totalReactions);
              breakdowns = this.toBreakdown('Reaction', value, reactionNames);
            }
            break;
          case 'post_video_social_actions':
            // This returns an object with action types (comments, shares)
            if (typeof value === 'object') {
              const totalActions = Object.values(
                value as Record<string, number>
              ).reduce((sum: number, v: number) => sum + v, 0);
              label = 'Engagement';
              total = String(totalActions);
              breakdowns = this.toBreakdown('Action', value);
            }
            break;
        }

        if (label) {
          result.push({
            label,
            percentageChange: 0,
            ...(breakdowns.length ? { breakdowns } : {}),
            data: [{ total, date: today }],
          });
        }
      }

      return result;
    } catch (err) {
      console.error('Error fetching Facebook video post analytics:', err);
      return [];
    }
  }

  // Meta automation helpers, shared with the Instagram providers

  // The permissions a Meta token (a page's or a user's) has now, read with the
  // app's own token. Undefined when Meta can't tell (an expired token) or the
  // token is another app's.
  static async metaGrantedScopes(token: string): Promise<string[] | undefined> {
    if (
      !token ||
      !process.env.FACEBOOK_APP_ID ||
      !process.env.FACEBOOK_APP_SECRET
    ) {
      return undefined;
    }

    const { data } = await (
      await fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/debug_token` +
          `?input_token=${encodeURIComponent(token)}` +
          `&access_token=${encodeURIComponent(
            `${process.env.FACEBOOK_APP_ID}|${process.env.FACEBOOK_APP_SECRET}`
          )}`,
        { signal: AbortSignal.timeout(30000) }
      )
    )
      .json()
      .catch(() => ({}));

    return data?.is_valid &&
      String(data?.app_id) === process.env.FACEBOOK_APP_ID &&
      Array.isArray(data?.scopes)
      ? data.scopes.map((scope: any) => String(scope))
      : undefined;
  }

  // Meta webhooks (Facebook Pages and both Instagram flavors): GET is the
  // subscription handshake, POST is signed with the app secret over the raw body
  static async metaWebhookVerification(
    request: AutomationWebhookRequest,
    secret?: string
  ): Promise<string | boolean> {
    if (request.method === 'GET') {
      return request.query['hub.mode'] === 'subscribe' &&
        automationWebhooksEnabled() &&
        request.query['hub.verify_token'] ===
          process.env.AUTOMATIONS_VERIFY_TOKEN
        ? String(request.query['hub.challenge'] || '')
        : false;
    }

    const signature = String(request.headers['x-hub-signature-256'] || '');
    if (!signature || !request.rawBody || !secret) {
      return false;
    }

    const expected = Buffer.from(
      'sha256=' +
        createHmac('sha256', secret).update(request.rawBody).digest('hex')
    );
    const received = Buffer.from(signature);
    return (
      received.length === expected.length && timingSafeEqual(received, expected)
    );
  }

  // Meta ids are numbers, page posts and comments join two with "_". Anything
  // else in a webhook is never put in a Graph API url.
  static isMetaId(value: any) {
    return /^\d{1,40}(_\d{1,40}){0,2}$/.test(String(value ?? ''));
  }

  // The direct messages of a Meta webhook delivery, the same shape on
  // Messenger and Instagram. Echoes are the messages the account sent itself.
  static metaMessageEvents(payload: any): AutomationEvent[] {
    return (payload?.entry || []).flatMap((entry: any) =>
      (entry?.messaging || [])
        .filter(
          (messaging: any) =>
            !!messaging?.message?.text &&
            !messaging?.message?.is_echo &&
            FacebookProvider.isMetaId(entry?.id) &&
            FacebookProvider.isMetaId(messaging?.sender?.id) &&
            String(messaging.sender.id) !== String(entry.id)
        )
        .map(
          (messaging: any): AutomationEvent => ({
            type: 'message',
            accountId: String(entry.id),
            senderId: String(messaging.sender.id),
            text: String(messaging.message.text),
          })
        )
    );
  }

  // Subscribes an account to the app's webhooks. On a Facebook Page the
  // Facebook and the Instagram channel of it can need other fields, the list
  // Meta has is read first and only extended. Instagram Login has no such read
  // and its fields are the app's, they are set as they are.
  static async metaSubscribe(
    fetcher: (
      url: string,
      options: RequestInit,
      identifier: string
    ) => Promise<Response>,
    host: string,
    token: string,
    appId: string | undefined,
    fields: string[],
    merge = true
  ) {
    const post = (all: string[]) =>
      fetcher(
        `https://${host}/${META_GRAPH_API_VERSION}/me/subscribed_apps?subscribed_fields=${all.join(
          ','
        )}&access_token=${token}`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(60000),
        },
        'subscribe automations'
      );

    if (!merge) {
      await post(fields);
      return;
    }

    // The Facebook and the Instagram channel of a page can subscribe at the
    // same moment and each post what it read: the fields are read again after
    // the post and the missing ones added, both end with all of them. A failed
    // read throws, posting only the new fields would remove the other ones.
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data } = await (
        await fetcher(
          `https://${host}/${META_GRAPH_API_VERSION}/me/subscribed_apps?access_token=${token}`,
          { signal: AbortSignal.timeout(60000) },
          'subscribed automations'
        )
      ).json();
      const app =
        (data || []).find((p: any) => !!appId && String(p?.id) === appId) ||
        ((data || []).length === 1 && !data[0]?.id ? data[0] : undefined);
      const current: string[] = app?.subscribed_fields || [];
      if (fields.every((field) => current.includes(field))) {
        return;
      }

      await post([...new Set([...current, ...fields])]);
      await timer(500 + Math.floor(Math.random() * 1000));
    }
  }

  // The comment a webhook named, read back with the channel's own token. Only
  // a clear answer stops the automation: the platform doesn't know the
  // comment, or it is another person's, on another post, or older than the 7
  // days a private reply allows. Anything else (a permission, a timeout) lets
  // it run.
  static async metaCommentExists(
    url: string,
    comment: { senderId: string; postId: string },
    fields: { from: string; post?: string; time: string }
  ) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(30000),
      });
      const json = await response.json().catch(() => ({}));
      if (!response.ok) {
        // (#100) the object does not exist, was deleted or can't be read
        return json?.error?.code !== 100;
      }

      const from = json?.[fields.from]?.id;
      if (from && String(from) !== String(comment.senderId)) {
        return false;
      }

      const post = fields.post ? json?.[fields.post]?.id : undefined;
      if (post && String(post) !== String(comment.postId)) {
        return false;
      }

      const time = json?.[fields.time];
      if (time && Date.now() - new Date(time).getTime() > 7 * 24 * 3600000) {
        return false;
      }

      return true;
    } catch (err) {
      return true;
    }
  }

  async automationVerification(request: AutomationWebhookRequest) {
    return FacebookProvider.metaWebhookVerification(
      request,
      process.env.FACEBOOK_APP_SECRET
    );
  }

  async grantedScopes(integration: Integration) {
    return FacebookProvider.metaGrantedScopes(integration.token);
  }

  automationEvents(payload: any): AutomationEvent[] {
    const comments = (payload?.entry || []).flatMap((entry: any) =>
      (entry?.changes || [])
        .filter((change: any) => {
          const value = change?.value;
          return (
            change?.field === 'feed' &&
            value?.item === 'comment' &&
            value?.verb === 'add' &&
            FacebookProvider.isMetaId(entry?.id) &&
            FacebookProvider.isMetaId(value?.comment_id) &&
            FacebookProvider.isMetaId(value?.post_id) &&
            // top level comments only, the parent of a reply is a comment
            (!value?.parent_id || value.parent_id === value.post_id) &&
            // the person is needed to answer them once
            FacebookProvider.isMetaId(value?.from?.id) &&
            // a comment the page hid
            !value?.is_hidden &&
            // never the page itself, its own replies would trigger it again
            String(value?.from?.id || '') !== String(entry.id)
          );
        })
        .map((change: any): AutomationEvent => {
          const value = change.value;
          const postId = String(value.post_id);
          return {
            type: 'comment',
            accountId: String(entry.id),
            // posts are stored as {page}_{post}, videos with the bare id
            postIds: [postId, postId.split('_').pop()!],
            commentId: String(value.comment_id),
            senderId: String(value.from.id),
            senderName: value.from?.name,
            text: String(value.message || ''),
          };
        })
    );

    return [...comments, ...FacebookProvider.metaMessageEvents(payload)];
  }

  async subscribeToAutomations(integration: Integration) {
    const subscribe = (fields: string[]) =>
      FacebookProvider.metaSubscribe(
        this.fetch.bind(this),
        'graph.facebook.com',
        integration.token,
        process.env.FACEBOOK_APP_ID,
        fields
      );

    // messages needs pages_messaging: only when the platform refused the
    // subscription itself, the comments are subscribed without them
    await subscribe(['feed', 'messages']).catch((err) =>
      err?.details?.[0]?.identifier === 'subscribe automations'
        ? subscribe(['feed'])
        : Promise.reject(err)
    );
  }

  async automationCommentExists(
    integration: Integration,
    comment: AutomationComment
  ) {
    return FacebookProvider.metaCommentExists(
      `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${encodeURIComponent(
        comment.id
      )}?fields=from,created_time&access_token=${integration.token}`,
      comment,
      { from: 'from', time: 'created_time' }
    );
  }

  @AutomationAction({
    type: 'reply',
    title: 'Reply to the comment',
    description: 'A public reply under the comment',
    scopes: ['pages_manage_engagement', 'pages_manage_metadata'],
    maxLength: 8000,
    linksClickable: true,
  })
  async automationReply(
    integration: Integration,
    comment: AutomationComment,
    message: string
  ) {
    const { id } = await (
      await this.fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${encodeURIComponent(
          comment.id
        )}/comments?access_token=${integration.token}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ message }),
          signal: AbortSignal.timeout(60000),
        },
        'automation reply'
      )
    ).json();

    return { id };
  }

  @AutomationAction({
    type: 'dm',
    title: 'Send a private message',
    description: 'A Messenger message to the person who commented',
    scopes: ['pages_messaging', 'pages_manage_metadata'],
    maxLength: 2000,
    linksClickable: true,
  })
  async automationDm(
    integration: Integration,
    comment: AutomationComment,
    message: string
  ) {
    // a private reply: one per comment, within 7 days of it
    const { message_id, recipient_id } = await (
      await this.fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me/messages?access_token=${integration.token}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            recipient: { comment_id: comment.id },
            message: { text: message },
          }),
          signal: AbortSignal.timeout(60000),
        },
        'automation dm'
      )
    ).json();

    return { id: message_id, recipientId: recipient_id };
  }
}
