// DappGo (Owner 2026-12-24): after an outage, the sleeping workflows and the
// missing-posts sweep publish everything that is overdue, up to two days old.
// A post that is later than its limit is not sent: it is marked ERROR and stays
// in the calendar.
//
// Lateness is measured from the planned publish time, never from the creation
// time, so a video scheduled days ahead is not affected while it is on time.

export const LATE_POST_MARK = 'Not sent: later than the limit';

const DEFAULT_MINUTES = { post: 60, video: 360 };
const VIDEO = /\.(mp4|mov|m4v|webm)(\?|$)/i;

function limitMinutes(kind: 'post' | 'video'): number {
  const name =
    kind === 'video'
      ? 'POSTIZ_MAX_LATE_VIDEO_MINUTES'
      : 'POSTIZ_MAX_LATE_MINUTES';
  const raw = process.env[name]?.trim();
  if (!raw) return DEFAULT_MINUTES[kind];
  const value = Number(raw);
  // 0 switches the check off; a typo must not switch it off.
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_MINUTES[kind];
}

function hasVideo(image: string | null | undefined): boolean {
  try {
    const media = JSON.parse(image || '[]');
    return (
      Array.isArray(media) &&
      media.some((item) => VIDEO.test(String(item?.path || '')))
    );
  } catch {
    return false;
  }
}

// The finalize step runs after the platform processed the media, which an on
// time post may spend up to this long on.
export const FINALIZE_GRACE_MINUTES = 60;

/** The message to fail the post with, or undefined when it may be sent. */
export function latePostReason(
  post: {
    publishDate?: Date | string | null;
    intervalInDays?: number | null;
    state?: string | null;
    image?: string | null;
  },
  now = Date.now(),
  graceMinutes = 0
): string | undefined {
  // A repeat post keeps its first publishDate for every later occurrence. Only
  // its first, still queued, one has a known planned time (moved forward to the
  // next occurrence by the activity when the date is old).
  if (!post?.publishDate || (post.intervalInDays && post.state !== 'QUEUE')) {
    return undefined;
  }
  const planned = new Date(post.publishDate).getTime();
  if (!Number.isFinite(planned)) return undefined;
  const limit = limitMinutes(hasVideo(post.image) ? 'video' : 'post');
  const late = Math.floor((now - planned) / 60_000);
  if (!limit || late <= limit + graceMinutes) return undefined;
  return `${LATE_POST_MARK} (${late} minutes after the planned time, limit ${limit}). Reschedule it to send it.`;
}
