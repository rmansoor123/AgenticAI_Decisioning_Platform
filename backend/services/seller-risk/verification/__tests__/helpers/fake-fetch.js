// A fetch that never leaves the process: it answers from a table and records what it was asked. Everything here is invented.
export const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * @param {object} table '<METHOD> <path without query>' -> body, Response maker, or a list of them (one per call, the last one stays)
 */
export function fakeFetch(table) {
  const calls = [];
  const fetch = async (url, init) => {
    const { origin, pathname, search } = new URL(url);
    const key = `${init.method} ${pathname}`;
    const n = calls.filter(c => c.key === key).length;
    calls.push({ key, origin, search, init, body: typeof init.body === 'string' ? init.body : null });
    if (!(key in table)) throw new Error(`the test did not expect ${key}`);
    const entry = Array.isArray(table[key]) ? table[key][Math.min(n, table[key].length - 1)] : table[key];
    return typeof entry === 'function' ? entry(init) : json(entry);
  };
  return { fetch, calls, keys: () => calls.map(c => c.key), jsonOf: (key) => calls.filter(c => c.key === key).map(c => JSON.parse(c.body)) };
}

export const NOW = Date.parse('2026-12-26T12:00:00.000Z');
export const REFERENCE = '11111111-2222-4333-8444-555555555555';
export const REQUEST = Object.freeze({ reference: REFERENCE, simulated: false, returnUrl: 'https://shop.invented.example/done' });
export const caught = async (promise) => promise.then(() => { throw new Error('should have been refused'); }, e => e);
