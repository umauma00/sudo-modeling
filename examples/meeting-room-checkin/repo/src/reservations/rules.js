// 予約のルール（総務と決めた値）
export const MAX_DURATION_MINUTES = 180; // 1 回の予約は 3 時間まで
export const MAX_DAYS_AHEAD = 30;        // 30 日先まで予約できる
export const OPEN_HOUR = 8;              // 8:00 から
export const CLOSE_HOUR = 21;            // 21:00 まで
export const SLOT_MINUTES = 15;          // 15 分単位

export function validateTimes(startAt, endAt, now) {
  const errors = [];
  if (endAt <= startAt) errors.push('END_BEFORE_START');
  if ((endAt - startAt) / 60000 > MAX_DURATION_MINUTES) errors.push('TOO_LONG');
  if (startAt < now) errors.push('IN_THE_PAST');
  if ((startAt - now) / 86400000 > MAX_DAYS_AHEAD) errors.push('TOO_FAR_AHEAD');
  if (startAt.getHours() < OPEN_HOUR || endAt.getHours() > CLOSE_HOUR ||
      (endAt.getHours() === CLOSE_HOUR && endAt.getMinutes() > 0)) errors.push('OUTSIDE_HOURS');
  if (startAt.getMinutes() % SLOT_MINUTES || endAt.getMinutes() % SLOT_MINUTES) errors.push('NOT_ON_SLOT');
  return errors;
}
