import { test } from "vitest";
import assert from "node:assert/strict";
import { pace, windows, ringWindow } from "./sidebar-usage.js";
const hour = 3600000;
test("54 minutes into the session places the marker at 18%", () => {
  assert.deepEqual(pace(300, 5 * hour, 54 * 60000), {
    percent: 18,
    text: "54 min of 5 hr",
  });
});
test("week advances to day two after 24h", () => {
  assert.equal(pace(10080, 168 * hour, 24 * hour)?.text, "day 2 of 7");
});
test("expired measurements lose their marker", () =>
  assert.equal(pace(300, hour, hour), null));
test("weekly-only Codex does not acquire a fictitious session", () => {
  assert.deepEqual(
    windows({
      limitWindows: [
        { windowMinutes: 10080, utilization: 0.67, resetAt: null },
      ],
    }),
    [{ minutes: 10080, used: 67, reset: null }],
  );
});
test("zero usage remains visible", () => {
  assert.deepEqual(
    windows({ limitWindows: [], fiveHourUtilization: 0, fiveHourResetAt: 123 }),
    [{ minutes: 300, used: 0, reset: 123 }],
  );
});

test("the collapsed ring shows session usage even when weekly usage is higher", () => {
  assert.equal(
    ringWindow(
      { limitWindows: [], fiveHourUtilization: 0.32, sevenDayUtilization: 0.7 },
      0,
    )?.used,
    32,
  );
});
test("a weekly-only account keeps its ring after the session expires", () => {
  assert.equal(
    ringWindow(
      {
        limitWindows: [],
        fiveHourUtilization: 0.32,
        fiveHourResetAt: 10,
        sevenDayUtilization: 0.7,
      },
      10,
    )?.used,
    70,
  );
});
