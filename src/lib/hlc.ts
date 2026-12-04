// Hybrid logical clock encoded as a lexicographically sortable string:
// <13-digit wall ms>-<4-digit counter>-<device id>. Comparing strings compares clocks.

const MAX_COUNTER = 9999; // the counter field is four digits; a fifth would break string order

/** A stamp as every client writes it (worker/src/core.ts HLC_RE, which refuses anything else). */
export const HLC_RE = /^\d{13}-\d{4}-[A-Za-z0-9._:-]{1,80}$/;
export const isValidHlc = (hlc: string) => HLC_RE.test(hlc);
/** Whether `incoming` replaces `stored`: newer, or valid over a malformed historic stamp that would
 *  otherwise sort above every real clock and strand the entity. */
export const hlcSupersedes = (incoming: string, stored: string) => isValidHlc(incoming) && (!isValidHlc(stored) || incoming > stored);

let lastWall = 0;
let counter = 0;

export function hlcNow(device: string): string {
  const now = Date.now();
  if (now > lastWall) {
    lastWall = now;
    counter = 0;
  } else if (counter < MAX_COUNTER) {
    counter++;
  } else {
    // Over 10k stamps in one millisecond (a bulk write): borrow the next millisecond.
    lastWall++;
    counter = 0;
  }
  return encode(lastWall, counter, device);
}

/** Advance the local clock past a remote stamp so our next write sorts after it. */
export function hlcObserve(remote: string) {
  if (!isValidHlc(remote)) return;
  const [wallStr, countStr] = remote.split("-");
  const wall = Number(wallStr);
  const count = Number(countStr);
  if (!Number.isFinite(wall) || !Number.isFinite(count)) return;
  if (wall > lastWall || (wall === lastWall && count > counter)) {
    lastWall = wall;
    counter = count;
  }
}

/** Wall-clock ms of a stamp, or undefined for an empty or malformed one. */
export function hlcWall(hlc: string): number | undefined {
  if (!/^\d{13}-/.test(hlc)) return undefined;
  return Number(hlc.slice(0, 13));
}

function encode(wall: number, count: number, device: string) {
  return `${String(wall).padStart(13, "0")}-${String(count).padStart(4, "0")}-${device}`;
}
