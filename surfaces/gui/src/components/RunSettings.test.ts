import { describe, expect, it } from "vitest";
import { fromCron, toCron } from "./RunSettings";

describe("Schedule editor", () => {
  it.each(["*", "1-5", "0,6", "0", "1", "2", "3", "4", "5", "6"])("keeps midnight for %s", (day) => {
    const cron = "5 0 * * " + day;
    const { time, freq } = fromCron(cron);
    expect(time).toBe("00:05");
    expect(toCron(time, freq)).toBe(cron);
  });

  it.each([null, "*/10 * * * *", "0 0 1 * *", "0 9 * 6 *", "0 17 * * 1,3", "0 9-17 * * *"])(
    "preserves %s until the user picks a replacement", (cron) => {
      expect(fromCron(cron).freq).toBe("keep");
    },
  );
});
