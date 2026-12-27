// backend/services/buyer-risk/review/queue.js — one page of facts after the other. All facts of this process share 10 queries (MAX_OPEN); two
// pages at once could take them all, and the rest would read "busy". So pages wait for their turn instead of reading side by side. A source that
// hangs takes no turn of others: facts/sources.js does not ask it again until it has ended.
export const WAITING_MAX = 20;
export const WAIT_MS = 15000;

/** -> take(work, { signal }): the result of `work` when its turn came, or null when the queue is full, the turn did not come in time, or `signal`
 *  says that nobody waits any more. */
export function createQueue({ waitingMax = WAITING_MAX, waitMs = WAIT_MS } = {}) {
  let last = Promise.resolve();
  let waiting = 0;
  return async function take(work, { signal } = {}) {
    if (waiting >= waitingMax || signal?.aborted) return null;
    waiting++;
    const before = last;
    let finish, leave, timer;
    const mine = new Promise((resolve) => { finish = resolve; });
    last = before.then(() => mine);   // who gives up hands on the turn, but does not jump over the one that reads
    const left = new Promise((resolve) => { leave = () => resolve(false); });
    try {
      timer = setTimeout(leave, waitMs);
      signal?.addEventListener('abort', leave);
      const isMyTurn = await Promise.race([before.then(() => true), left]);
      waiting--;
      return isMyTurn ? await work() : null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', leave);
      finish();
    }
  };
}
