// DappGo: the editor keeps the old date of a published, failed or overdue post
// and saves it as "schedule", which has always meant "send now". The late limit
// is for posts left in the queue, so such a save gets the current time. The
// public API is not changed: a past date there stays past.

import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

export function sendPastScheduleNow<
  T extends { type?: string; inter?: number; date?: string; posts?: any[] }
>(body: T, now = dayjs.utc()): T {
  // a repeat post counts its occurrences from the first date
  if (body?.type !== 'schedule' || body.inter) return body;
  const current = now.format('YYYY-MM-DDTHH:mm:00');
  const past = (date?: string) => !!date && dayjs.utc(date).isBefore(now);
  if (past(body.date)) body.date = current;
  for (const post of body.posts || []) {
    if (past(post?.date)) post.date = current;
  }
  return body;
}
