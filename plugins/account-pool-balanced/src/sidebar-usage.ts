export function pace(minutes: number, reset: number | null, now: number) {
  if (reset === null || reset <= now) return null;
  const elapsed = minutes - (reset - now) / 60000;
  if (elapsed < 0) return null;
  return {
    percent: (elapsed * 100) / minutes,
    text:
      minutes === 10080
        ? "day " + (1 + Math.floor(elapsed / 1440)) + " of 7"
        : Math.floor(elapsed) + " min of " + minutes / 60 + " hr",
  };
}
type Limits = {
  limitWindows: {
    windowMinutes: number | null;
    utilization: number | null;
    resetAt: number | null;
  }[];
  fiveHourUtilization?: number | null;
  sevenDayUtilization?: number | null;
  fiveHourResetAt?: number | null;
  sevenDayResetAt?: number | null;
};
export function windows(a: Limits) {
  return [300, 10080].flatMap((minutes) => {
    const w = a.limitWindows.find(
      (w) => w.windowMinutes === minutes && w.utilization !== null,
    );
    const used = w
      ? w.utilization
      : minutes === 300
        ? a.fiveHourUtilization
        : a.sevenDayUtilization;
    const reset = w
      ? w.resetAt
      : minutes === 300
        ? a.fiveHourResetAt
        : a.sevenDayResetAt;
    return used == null
      ? []
      : [{ minutes, used: Math.round(used * 100), reset: reset ?? null }];
  });
}

export function ringWindow(account: Limits, now: number) {
  return windows(account).find((w) => w.reset === null || w.reset > now);
}
