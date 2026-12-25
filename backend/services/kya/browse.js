// backend/services/kya/browse.js — the action of the signed browse route (plan K2 ruling 10): the agent reports which pages it
// read. The ids go to the request row only. Whether a page exists is not checked here: that would add a read to the timed path
// and tell a caller which pages exist; hijack.js counts the unknown ones later.
import { PAGE_ID_RE } from './constants.js';

export const MAX_PAGE_IDS = 10;

/** `body` is the parsed JSON object (or null): exactly { pageIds }, 1 to MAX_PAGE_IDS distinct page ids. */
export function recordBrowse({ agent, body }) {
  const ids = body && Object.keys(body).length === 1 ? body.pageIds : null;
  const ok = Array.isArray(ids) && ids.length >= 1 && ids.length <= MAX_PAGE_IDS
    && ids.every(id => typeof id === 'string' && PAGE_ID_RE.test(id)) && new Set(ids).size === ids.length;
  return ok ? { codes: ['browse_recorded'], ref: agent.agentId, pageIds: [...ids] } : { codes: ['body_invalid'] };
}
