// backend/services/seller-risk/detection/findings.js — what was found about a seller (plan S3 Task 1): codes only, from the stored checks, links and
// duplicates. Pure, throws nothing. NEVER a finding: country, nationality, kind of name, language, a foreign document, what the seller
// claims, or a check without an answer. The points are elsewhere (points-v1.json); here stands why a finding can tell something about a
// REAL seller, so that none is kept only because of the way the simulator is built.
import { CHECKS, checkResult } from '../checks/result.js';
import { KINDS } from '../links/kinds.js';
import { isKind, isText } from '../links/rules.js';

const against = (group, why) => ({ group, side: 'against', why });
const confirms = (group, why) => ({ group, side: 'for', why });
const LINKS = 'links';

/** code -> { group: findings of one group say the same thing and count once; side: 'against' or 'for' the seller; why } */
export const FINDINGS = Object.freeze({
  identity_malformed: against('identity', 'No country has document numbers of this length: made up in a hurry, or a slip.'),
  identity_mismatch: against('identity', 'The document belongs to another name: a borrowed or stolen identity, but also a changed name or a slip.'),
  identity_not_verified: against('identity', 'The issuer or provider does not know the document: an invented identity, but also a gap in the data of the provider.'),
  identity_confirmed: confirms('identity', 'An invented identity fails here; a stolen one with a genuine document does not.'),
  business_mismatch: against('business', 'The register has other details under this number: the number of another firm, but also a slip.'),
  business_not_verified: against('business', 'The register does not know the firm: a shell that was never registered, but also a very new one.'),
  business_register_inactive: against('business', 'The firm was closed: dead firms are bought or used again for their history, but some owners forget a filing.'),
  business_confirmed: confirms('business', 'A live register entry costs effort and leaves a trace; a shell bought ready-made has one too.'),
  address_mismatch: against('address', 'The address belongs elsewhere: goods and letters would not arrive, but maps have errors.'),
  address_not_verified: against('address', 'Nobody knows the address: invented, but also new buildings and the country.'),
  address_confirmed: confirms('address', 'An address that exists; says little, because anyone can copy one.'),
  sanctions_list_match: against('sanctions', 'The name is on a sanctions list: that person, or one of the many with the same name.'),
  sanctions_confirmed: confirms('sanctions', 'Neither the person nor the firm is on the list, as nearly everybody; a hidden owner stays hidden.'),
  fraud_lists_list_match: against('fraud_lists', 'The address was reported for fraud or spam before, by its owner or by somebody who misused it.'),
  fraud_lists_confirmed: confirms('fraud_lists', 'Nobody reported the address so far; says little, because a new address was never reported.'),
  bank_malformed: against('bank', 'The bank code cannot exist: invented, but far more often a slip.'),
  bank_mismatch: against('bank', 'The account belongs to somebody else: pay-outs to a mule or a stolen identity, but also a spouse or an earlier name.'),
  bank_not_verified: against('bank', 'The bank does not know the account: invented or closed, but also a slip.'),
  bank_confirmed: confirms('bank', 'The account is in the name of the seller, so money that goes there can be traced to them.'),
  credit_mismatch: against('credit', 'The credit file is of somebody else: a borrowed identity, but also mixed-up files.'),
  credit_not_verified: against('credit', 'Bad debts make a planned default a little more likely; most people with debts are honest.'),
  credit_confirmed: confirms('credit', 'A history over years is hard to invent. Who has none is not counted against.'),
  email_malformed: against('email', 'No message can arrive: a slip, or somebody who does not want to be reached.'),
  email_disposable: against('email', 'A throwaway address is made to be lost after use; some use one against advertising.'),
  email_undeliverable: against('email', 'The mailbox does not exist: invented, or a slip.'),
  email_suspicious: against('email', 'The mail provider sees unusual use of the mailbox, as with accounts made in series.'),
  email_confirmed: confirms('email', 'The mailbox works; says little, because one is made in a minute.'),
  ip_anonymous_network: against('ip', 'The origin is hidden, as people do who were banned before; many hide it for privacy.'),
  ip_hosting_network: against('ip', 'Sign-up from a data centre points to a script; some firms go out through one.'),
  ip_abuse_reports: against('ip', 'Others reported the address for misuse; it can have a new owner by now.'),
  ip_confirmed: confirms('ip', 'An ordinary connection; says little, because most fraudsters have one too.'),
  linked_to_blocked: against(LINKS, 'Has the account, tax id, document or register number of a blocked seller: the same person again, but also a spouse or partner.'),
  near_blocked: against(LINKS, 'A blocked seller is near over contact details, a second seller or a crowd: a return with new papers, but also family, an accountant or an office.'),
  strong_links_several: against(LINKS, 'Shares strong details with two sellers or more: one person behind many accounts, but also a family business or an owner of several shops.'),
  shared_contact: against(LINKS, 'Another seller has the same e-mail address or phone number: one person twice, but also couples, accountants and agencies.'),
  crowd: against(LINKS, 'More than ten sellers have the same number or contact detail: sign-ups in series, but also the clients of one accountant.'),
});

/** Strong links to this many sellers; one alone is usually a spouse or a second shop. */
const SEVERAL = 2;
const CONTACT = ['email', 'phone'];
const BLOCKED = [null, 'near_blocked', 'linked_to_blocked'];
const RANK = { confirmed: 0, unknown: 1, contradicted: 2 };
const NOT_READ = 'unread';

const attempt = (read) => { try { return read(); } catch { return null; } };
function must(ok) { if (!ok) throw new Error('unreadable'); }

/** The codes of the checks and the parts that cannot be read. Of several results for one check the worse one counts. */
function ofChecks(checks) {
  if (!Array.isArray(checks)) return { codes: [], unread: ['checks'] };
  const held = new Map(), unread = new Set();
  for (const item of Array.from(checks)) {
    const result = attempt(() => checkResult({ ...item }));
    const check = result?.check ?? attempt(() => item.check);
    if (!CHECKS.includes(check)) { unread.add('checks'); continue; }
    if (!result) unread.add(check);
    const { outcome, reason } = result ?? { outcome: 'unknown' };
    const code = outcome === 'unknown' ? [] : [`${check}_${outcome === 'confirmed' ? outcome : reason}`];
    const before = held.get(check);
    if (!before || RANK[outcome] > RANK[before.outcome]) held.set(check, { outcome, codes: code });
    else if (outcome === before.outcome) before.codes.push(...code);
  }
  return { codes: [...held.values()].flatMap(h => h.codes), unread: [...unread] };
}

/** A link assessment as links/assess.js stores it; what was found before it broke off counts, and is told not to be all. */
function readLinks({ status, blocked, links, crowds }) {
  must(['done', 'unavailable', 'off'].includes(status) && BLOCKED.includes(blocked) && Array.isArray(links) && Array.isArray(crowds));
  must(links.every(l => isText(l.sellerId) && ['strong', 'possible'].includes(l.strength) && Array.isArray(l.kinds)) && crowds.every(c => isText(c.kind)));
  return {
    whole: status === 'done', blocked, crowd: crowds.some(c => isKind(c.kind) && KINDS[c.kind] !== 'weak'),
    strong: links.filter(l => l.strength === 'strong').map(l => l.sellerId), contact: links.some(l => l.kinds.some(k => CONTACT.includes(k))),
  };
}
/** The older search for equal details (assess.js): a tax id is a strong detail there too. */
function readDuplicates({ status, sellers }) {
  must(['done', 'unavailable'].includes(status) && Array.isArray(sellers) && sellers.every(s => isText(s.sellerId) && Array.isArray(s.kinds)));
  return { whole: status === 'done', strong: sellers.filter(s => s.kinds.includes('taxId')).map(s => s.sellerId), contact: sellers.some(s => s.kinds.some(k => CONTACT.includes(k))) };
}

/**
 * @param {{ checks: object[], links: object, duplicates: object }} input checks and duplicates of the honest assessment, links: the link
 *   assessment; as they are made or as a stored copy. Nothing else is read.
 * @returns {{ code: string, group: string }[]} sorted, no repeats. { code: 'unread', group } for a part without an answer: a check, 'checks',
 *   'links' or 'duplicates'.
 */
export function findingsOf(input) {
  const checks = ofChecks(attempt(() => input.checks));
  const links = attempt(() => readLinks(input.links)), duplicates = attempt(() => readDuplicates(input.duplicates));
  const strong = new Set([...links?.strong ?? [], ...duplicates?.strong ?? []]);
  const codes = [
    ...checks.codes,
    ...(links?.blocked ? [links.blocked] : []),
    ...(strong.size >= SEVERAL ? ['strong_links_several'] : []),
    ...(links?.contact || duplicates?.contact ? ['shared_contact'] : []),
    ...(links?.crowd ? ['crowd'] : []),
  ];
  const unread = [...checks.unread, ...(links?.whole ? [] : ['links']), ...(duplicates?.whole ? [] : ['duplicates'])];
  return [...[...new Set(codes)].sort().map(code => ({ code, group: FINDINGS[code].group })), ...unread.sort().map(group => ({ code: NOT_READ, group }))]
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
}
