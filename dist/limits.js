/** How Claude Code says the subscription's usage limit was hit. */
export const LIMIT_ERROR = /usage limit|(5-hour|five.hour|session|weekly|daily|opus|sonnet) limit|hit your limit|limit reached|limit will reset|out of extra usage/i;
/** If nothing says when the limit resets, try again after this long. */
export const DEFAULT_LIMIT_WAIT_MS = 30 * 60_000;
/**
 * When a usage limit lifts, read from Claude Code's message: an epoch after a bar ("…reached|1752418800"),
 * or a clock time ("resets 3pm", "reset at 2:30 PM"). Clock times are taken in this computer's time zone.
 */
export function limitResetsAt(text, now = Date.now()) {
    const epoch = /\|(\d{10})\b/.exec(text);
    if (epoch)
        return Number(epoch[1]) * 1000;
    const clock = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?/i.exec(text);
    if (!clock)
        return undefined;
    let hour = Number(clock[1]);
    const minute = Number(clock[2] ?? 0);
    const ampm = clock[3]?.toLowerCase().replace(/\./g, "");
    if (hour > 23 || minute > 59 || (ampm && hour > 12))
        return undefined;
    if (ampm === "pm" && hour < 12)
        hour += 12;
    if (ampm === "am" && hour === 12)
        hour = 0;
    const at = new Date(now);
    at.setHours(hour, minute, 0, 0);
    if (at.getTime() <= now)
        at.setDate(at.getDate() + 1);
    return at.getTime();
}
