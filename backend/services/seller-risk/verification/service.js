// backend/services/seller-risk/verification/service.js — checks of a seller by an outside service (seller verification Task 2): started by the
// operator, answered by a signed webhook or by asking again. Nothing here starts by itself and there is no timer; refresh() is run by
// the command. An answer counts only for the details that it was about. No name, number, token or link is logged, stored or put in an error.
import { randomUUID } from 'node:crypto';
import { isReadable, isSoleTrader, namesPerson } from '../../../agents/tools/person-name.js';
import { withLimit } from '../assess.js';
import { checkResult, unknownResult } from '../checks/result.js';
import { usAccountOf } from './bank-number.js';
import { bindingOf, isSameBinding, personOf } from './binding.js';
import { statesPerson } from './company-names.js';
import { answered, attempt, failed, toCheckResult } from './contract.js';
import { canRetry, coded } from './http.js';
import { samePersonName } from './names.js';
import { CHECK_NAMES } from './store.js';
import { hashOfRef, isKey, openToken, sealToken } from './token-box.js';

const MINUTE = 60_000;
/** A start that never came back; a call to a provider ends after seconds. */
export const RESERVED_MS = 10 * MINUTE;
/** Longer than the deadline of one read (READ_LIMIT_MS) and a close before it. */
export const CLAIM_MS = 2 * MINUTE;
/** After its end a request gets this long for a last answer. */
export const GRACE_MS = 24 * 60 * MINUTE;
/** A public token of Plaid opens an item for this long. */
export const CLEANUP_MS = 30 * MINUTE;
const SAVE_TRIES = 3;
const TELL_LIMIT_MS = 10_000;

const SENT_WITH_ANSWER = { identity: [], bank: ['person_name', 'business_name'] };
/** Whose reference opens the answer by itself: kept encrypted, found by its hash. */
const CONFIDENTIAL_REF = ['plaid'];
const codeOf = (error) => (typeof error?.code === 'string' && /^[a-z]\w{0,39}$/.test(error.code) ? error.code : 'failed');

/** What the adapter compares the answer with. */
function statedOf(seller, check) {
  const personName = personOf(seller), { businessName = null, routingNumber, accountNumber } = seller;
  // a sole trader may trade under their own name
  return check === 'identity' ? { personName, businessName: isSoleTrader(seller.businessType) ? null : businessName } : { personName, businessName, routingNumber, accountNumber };
}
/** Why a paid check could answer nothing, null when it can. */
const LACKS = {
  identity({ personName, businessName }) {
    if (personName === null || !statesPerson(personName, businessName)) return 'name_missing';
    return samePersonName(personName, personName) === true ? null : 'name_not_comparable';
  },
  bank(stated) {
    if (usAccountOf(stated) === null) return 'account_missing';
    return [stated.personName, stated.businessName].some(n => namesPerson(n, null) && isReadable(n)) ? null : 'name_missing';
  },
};
/** Only a seller of whom that is not said at all, or who is marked as real. */
const isReal = (seller) => seller.simulated === undefined || seller.simulated === null || seller.simulated === false;

/**
 * @param {object} options store: createVerificationStore; adapters: { identity, bank }; config: verificationConfig(env); readSeller(id): the
 *   stored row's data or null; key: `secret` of resolvePaymentsHashKey; now: clock in ms; onAnswered(sellerId): called after an answer
 *   was stored, cannot change it
 */
export function createVerificationService({ store, adapters, config, readSeller, key, now = Date.now, onAnswered = null, tellLimitMs = TELL_LIMIT_MS }) {
  const isoIn = (ms) => new Date(now() + ms).toISOString();
  const isOn = (check) => config[check]?.status === 'on' && Boolean(adapters[check]);
  const refOf = (provider, providerRef) => (CONFIDENTIAL_REF.includes(provider) ? hashOfRef(providerRef, key) : providerRef);
  const sellerOf = async (id) => { try { return await readSeller(id); } catch { throw coded('seller_unreadable'); } };

  /** The seller of a request, or an error that says why none can be made. Neither asks a provider nor writes. */
  async function sellerFor({ sellerId, check }) {
    if (!CHECK_NAMES.includes(check)) throw coded('check_unknown');
    if (!isOn(check)) throw coded(config[check]?.reason ?? 'not_configured');
    if (!isKey(key)) throw coded('hash_key_missing');
    const seller = await sellerOf(sellerId);
    if (!seller) throw coded('seller_missing');
    if (!isReal(seller)) throw coded('simulated_seller');
    const lacking = LACKS[check](statedOf(seller, check));
    if (lacking) throw coded(lacking);
    return seller;
  }

  /** What a start would do. No call and no write. */
  async function preview({ sellerId, check }) {
    const { provider = null, live = false } = CHECK_NAMES.includes(check) ? config[check] ?? {} : {};
    const about = { check, provider, live, costs: true, sentAtStart: ['random_reference'], sentWithAnswer: SENT_WITH_ANSWER[check] ?? [], startedToday: null, dailyLimit: config.dailyLimit };
    try {
      await sellerFor({ sellerId, check });
      const at = isoIn(0), open = await store.openFor(sellerId, check);
      about.startedToday = await store.startedToday(at);
      if (open && !(open.state === 'reserved' && open.expiresAt <= at)) throw coded('open_request');
      if (about.startedToday >= config.dailyLimit) throw coded('daily_limit');
      return { possible: true, reason: null, ...about };
    } catch (error) { return { possible: false, reason: codeOf(error), ...about }; }
  }

  /** Asks the provider for a session and saves its reference. The link is given back once and kept nowhere. */
  async function ask(id, check) {
    const adapter = adapters[check], { provider } = config[check];
    // the id is random and also Stripe's idempotency key
    const { providerRef, url, expiresAt } = await adapter.start({ reference: id, simulated: false });
    try {
      await store.setStarted(id, { ref: refOf(provider, providerRef), box: CONFIDENTIAL_REF.includes(provider) ? sealToken(providerRef, { key, id }) : null, expiresAt });
    } catch (error) {
      await attempt(() => adapter.close(providerRef));   // nobody would ever read its answer
      throw error;
    }
    return { status: 'started', id, url, expiresAt };
  }

  /** @returns {Promise<{ status: 'started', id, url, expiresAt } | { status: 'refused', reason: string }>} never rejects */
  async function start({ sellerId, check }) {
    try {
      const seller = await sellerFor({ sellerId, check });
      const id = randomUUID(), at = isoIn(0);
      await store.endLost(at);
      const said = await store.reserve({
        id, sellerId, check, provider: config[check].provider, at, endsAt: isoIn(RESERVED_MS), bound: bindingOf(seller, check, key), live: adapters[check].live, dailyLimit: config.dailyLimit,
      });
      if (said !== 'reserved') return { status: 'refused', reason: said };
      try { return await ask(id, check); } catch (error) {
        // when this fails too, the reservation ends by itself
        await attempt(() => store.finish(id, { at: isoIn(0), code: codeOf(error) }));
        throw error;
      }
    } catch (error) { return { status: 'refused', reason: codeOf(error) }; }
  }

  async function tell(sellerId) {
    if (!onAnswered) return;
    try { await withLimit(async () => onAnswered(sellerId), tellLimitMs); } catch (error) { console.warn('[SellerVerification] assessment not renewed:', codeOf(error)); }
  }

  /** A read answer cannot be read again, so one failure of the database must not lose it. */
  async function save(row, claimId, answer, { fits }) {
    const at = isoIn(0), source = adapters[row.check].name;
    const result = fits ? toCheckResult(answer, { check: row.check, source, checkedAt: at }) : unknownResult(row.check, 'not_run', { source, checkedAt: at, simulated: !answer.live });
    // after a token that is over there is nothing to try again with
    const values = { at, result, live: answer.live, code: answer.code, cleanup: answer.cleanup, keepBox: answer.cleanup !== null && row.box !== null && canRetry(answer.code) };
    for (let triesLeft = SAVE_TRIES; ; triesLeft--) {
      try { return await store.saveAnswer(row.id, claimId, values); } catch (error) { if (triesLeft <= 1) throw error; }
    }
  }

  /** Reads the answer of a claimed request. */
  async function read(row) {
    const adapter = adapters[row.check];
    let ref;
    try { ref = row.box === null ? row.ref : openToken(row.box, { key, id: row.id }); } catch (error) { return { answer: failed(codeOf(error), { live: adapter.live, retry: false }), fits: true }; }
    const seller = await sellerOf(row.sellerId);
    // about other details by now: it is read all the same, so that nothing is left at the provider, but nothing is sent or compared
    const fits = Boolean(seller) && isReal(seller) && isSameBinding(row.bound, bindingOf(seller, row.check, key));
    const over = now() - Date.parse(row.expiresAt);
    if (over >= 0) await attempt(() => adapter.close(ref));   // from here on the answer is final
    const answer = await adapter.fetchResult(ref, fits ? statedOf(seller, row.check) : null);
    if (over < GRACE_MS) return { answer, fits };
    return { answer: answer.state === 'pending' ? answered(row.check, { outcome: 'unknown', reason: 'not_answered', live: answer.live }) : { ...answer, retry: false }, fits };
  }

  /** @returns {Promise<{ outcome: 'answered'|'already_answered'|'pending'|'retry'|'busy', code?: string }>} rejects when the database fails */
  async function answer(id) {
    const claimId = randomUUID();
    const row = await store.claim(id, { claimId, at: isoIn(0), until: isoIn(CLAIM_MS), state: 'open' });
    if (row === null) return { outcome: 'busy' };
    let got;
    try { got = await read(row); } catch (error) {
      await attempt(() => store.release(id, claimId));
      return { outcome: 'retry', code: codeOf(error) };
    }
    if (got.answer.state === 'pending' || got.answer.retry) {
      await store.release(id, claimId);
      return got.answer.state === 'pending' ? { outcome: 'pending' } : { outcome: 'retry', code: got.answer.code };
    }
    if (!await save(row, claimId, got.answer, got)) return { outcome: 'already_answered' };
    await tell(row.sellerId);
    return { outcome: 'answered' };
  }

  /** The message only says which request to look at. 503: the provider should send it again. @returns {Promise<{ http: 200|400|404|503, code: string }>} never rejects */
  async function handleWebhook({ provider, headers, rawBody }) {
    const check = CHECK_NAMES.find(c => isOn(c) && config[c].provider === provider);
    if (!check || !isKey(key)) return { http: 404, code: 'off' };
    try {
      const message = await adapters[check].verifyWebhook({ headers, rawBody, now: now() });
      if (message === null) return { http: 400, code: 'signature_invalid' };
      if (message.providerRef === null) return { http: 200, code: 'not_about_a_request' };
      const ref = refOf(provider, message.providerRef);
      const row = await store.findByRef(provider, ref);
      if (row === null) return { http: 200, code: 'unknown_reference' };
      if (row.state === 'finished') return { http: 200, code: 'already_answered' };
      const { outcome, code = outcome } = await answer(row.id);
      if (outcome === 'busy' && (await store.findByRef(provider, ref))?.state === 'finished') return { http: 200, code: 'already_answered' };
      return { http: outcome === 'busy' || outcome === 'retry' ? 503 : 200, code };
    } catch (error) { return { http: 503, code: codeOf(error) }; }
  }

  /** Tries once more to remove what is left at the provider. @returns {Promise<boolean|null>} null: somebody else is at it */
  async function cleanUp({ id }) {
    const claimId = randomUUID();
    const row = await store.claim(id, { claimId, at: isoIn(0), until: isoIn(CLAIM_MS), state: 'finished' });
    if (row === null || row.box === null) { if (row) await store.release(id, claimId); return null; }
    if (now() - Date.parse(row.answeredAt) > CLEANUP_MS) { await store.saveCleanup(id, claimId, { cleanup: row.cleanup, keepBox: false }); return false; }
    let said;
    try { said = await adapters[row.check].forget(openToken(row.box, { key, id })); } catch (error) { said = { ok: false, code: codeOf(error) }; }
    const again = !said.ok && said.code !== 'box_unreadable' && canRetry(said.code);
    await store.saveCleanup(id, claimId, { cleanup: said.ok ? null : again ? row.cleanup : said.code, keepBox: again });
    return said.ok;
  }

  /** Asks for every open request and ends those that are over. Rejects when the database fails. */
  async function refresh() {
    const counts = { open: 0, answered: 0, pending: 0, retry: 0, busy: 0, off: 0, lost: await store.endLost(isoIn(0)), cleaned: 0, cleanupLeft: 0 };
    // read before the answers: what was left behind just now has had its tries
    const cleanups = await store.openCleanups();
    for (const row of await store.openRequests()) {
      counts.open++;
      if (!isOn(row.check) || config[row.check].provider !== row.provider) { counts.off++; continue; }
      const { outcome } = await answer(row.id);
      counts[outcome === 'already_answered' ? 'busy' : outcome]++;
    }
    for (const row of cleanups) {
      if (!isOn(row.check) || config[row.check].provider !== row.provider) { counts.cleanupLeft++; continue; }
      if (await cleanUp(row)) counts.cleaned++; else counts.cleanupLeft++;
    }
    return counts;
  }

  /** Read again through checkResult, so that a row changed by hand finds nothing; a test answer has to say that it is one. */
  function resultOf(row) {
    try {
      const result = checkResult(row.result);
      if (result.check === row.check && (row.live || result.simulated)) return result;
    } catch { /* not a result */ }
    return unknownResult(row.check, 'unavailable');
  }

  /** The newest answer for each check that is about the details stated now. @returns {Promise<object[]>} one check result per check; never rejects */
  async function resultsFor(seller) {
    if (!isKey(key)) return CHECK_NAMES.map(c => unknownResult(c, 'unavailable'));
    try {
      const rows = isReal(seller) ? await store.latestFor(seller.sellerId) : [];
      return CHECK_NAMES.map((check) => {
        const bound = bindingOf(seller, check, key), row = rows.find(r => r.check === check && isSameBinding(r.bound, bound));
        return row ? resultOf(row) : unknownResult(check, 'not_run');
      });
    } catch { return CHECK_NAMES.map(c => unknownResult(c, 'unavailable')); }
  }

  return { preview, start, handleWebhook, refresh, resultsFor };
}
