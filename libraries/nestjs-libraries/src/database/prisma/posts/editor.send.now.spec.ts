import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { sendPastScheduleNow } from './editor.send.now';

dayjs.extend(utc);
const now = dayjs.utc('2026-12-24T12:00:30');

describe('sendPastScheduleNow', () => {
  it('moves a past scheduled date to now', () => {
    const body = sendPastScheduleNow(
      { type: 'schedule', date: '2026-12-20T09:00:00', posts: [{ date: '2026-12-20T09:00:00' }, {}] },
      now
    );
    expect(body.date).toBe('2026-12-24T12:00:00');
    expect(body.posts).toEqual([{ date: '2026-12-24T12:00:00' }, {}]);
  });

  it.each([
    ['a future date', { type: 'schedule', date: '2026-12-25T09:00:00' }],
    ['a draft', { type: 'draft', date: '2026-12-20T09:00:00' }],
    ['an edit without sending', { type: 'update', date: '2026-12-20T09:00:00' }],
    ['a repeat post', { type: 'schedule', inter: 7, date: '2026-12-20T09:00:00' }],
  ])('leaves %s alone', (_, input) => {
    const date = input.date;
    expect(sendPastScheduleNow(input, now).date).toBe(date);
  });
});
