// backend/services/buyer-risk/review/queue.js — one page of facts after the other. All facts of this process share 10 queries (MAX_OPEN); two
// pages at once could take them all, and the rest would read "busy". So pages wait for their turn instead of reading side by side.
import { MAX_OPEN, openReads } from '../facts/sources.js';

/** What one return or one buyer asks for at a time; a page reads them one after the other. */
const NEEDED = 5;
/** Queries that were given up still count, so a turn also waits until enough of them have ended. */
const isFree = () => openReads() + NEEDED <= MAX_OPEN;
const pause = (ms) => new Promise(resolve => { setTimeout(resolve, ms); });

export const WAITING_MAX = 20;
export const WAIT_MS = 15000;

/** -> take(work): the result of `work` when its turn came, or null when the queue is full or the turn did not come in time. */
export function createQueue({ waitingMax = WAITING_MAX, waitMs = WAIT_MS, free = isFree } = {}) {
  let last = Promise.resolve();
  let waiting = 0;
  return async function take(work) {
    if (waiting >= waitingMax) return null;
    waiting++;
    const end = performance.now() + waitMs;
    const before = last;
    let finish;
    const mine = new Promise((resolve) => { finish = resolve; });
    last = before.then(() => mine);   // who gives up hands on the turn, but does not jump over the one that reads
    let timer;
    try {
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), waitMs); });
      let isMyTurn = await Promise.race([before.then(() => true), late]);
      while (isMyTurn && !free()) {
        if (performance.now() >= end) isMyTurn = false;
        else await pause(20);
      }
      waiting--;
      return isMyTurn ? await work() : null;
    } finally {
      clearTimeout(timer);
      finish();
    }
  };
}
