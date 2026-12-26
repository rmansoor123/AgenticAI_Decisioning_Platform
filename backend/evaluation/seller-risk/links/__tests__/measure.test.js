// seller plan S2 Task 5: the measurement of links. Seeds under 100 only; the seeds of the one measurement are never run here.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, describe, it, expect, vi } from 'vitest';
import { CROWD_LIMIT, WEAK_CROWD_LIMIT, linksOf } from '../../../../services/seller-risk/links/rules.js';
import { LINK_DEVELOPMENT_SEEDS, REFUSED_SEEDS, planLinks } from '../../../../services/seller-risk/simulator/links-plan.js';
import { main, summary } from '../cli.js';
import { LIMITS, REPORT_FILE, TEST_KEY, assertSeeds, assessAll, runDevelopment, runTrial } from '../measure.js';
import { createMemoryStore } from '../memory-store.js';
import { TARGETS, scoreOf } from '../score.js';

const dir = mkdtempSync(path.join(tmpdir(), 'seller-links-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const print = (kind, value = 'a') => ({ kind, fingerprint: `${kind}-${value}` });

describe('the stand-in for the store', () => {
  const withHolders = (kind, n) => { const store = createMemoryStore(); for (let i = 0; i < n; i++) store.save(`S${i}`, [print(kind), print('taxId', i)]); return store; };
  it('counts everybody and lists the others, up to the limit of a crowd', () => {
    for (const [kind, limit] of [['bankAccount', CROWD_LIMIT], ['address', WEAK_CROWD_LIMIT]]) {
      const at = withHolders(kind, limit).around('S0');
      expect(at.counts.find(c => c.kind === kind).count).toBe(limit);
      expect(at.others).toHaveLength(limit - 1);
      const over = withHolders(kind, limit + 1).around('S0');
      expect(over.counts.find(c => c.kind === kind).count).toBe(limit + 1);
      expect(over.others).toEqual([]);
      expect(linksOf(over).crowds).toEqual([{ kind, count: limit + 1, reason: null }]);
    }
  });
  it('a block counts from its moment on, for the others only', async () => {
    const store = withHolders('bankAccount', 3);
    const blockedOf = (id) => store.around(id).counts.find(c => c.kind === 'bankAccount').blocked;
    expect(blockedOf('S1')).toBe(false);
    store.block('S0');
    expect([blockedOf('S0'), blockedOf('S1')]).toEqual([false, true]);
    const { links, missing, partial } = await store.neighbours(['S1']);
    expect(links.map(l => [l.from, l.sellerId, l.blocked])).toEqual([['S1', 'S0', true], ['S1', 'S2', false]]);
    expect([missing, partial]).toEqual([0, false]);
    expect(() => store.block('nobody')).toThrow('blocked_before_signup');
    expect(() => store.save('S1', [])).toThrow('saved_twice');
  });
});

describe('assessAll', () => {
  const base = { country: 'US', routingNumber: '021000021' };
  const apply = (id, more) => ({ sellerId: id, ...base, ...more });
  const signup = (sellerId) => ({ type: 'signup', sellerId });
  const block = (sellerId) => ({ type: 'block', sellerId });
  it('judges a seller by what was known when it applied, and again at the end', async () => {
    const sellers = [apply('A', { accountNumber: '4837201955', email: 'ann@shop.example' }), apply('B', { accountNumber: '4837 201 955' }), apply('C', { accountNumber: 4837201955, email: 'ann@shop.example' })];
    const [a, b, c] = await assessAll({ sellers, events: [signup('A'), signup('B'), block('A'), signup('C')] });
    expect([a, b, c].map(r => [r.atSignup.blocked, r.atEnd.blocked])).toEqual([[null, null], [null, 'linked_to_blocked'], ['linked_to_blocked', 'linked_to_blocked']]);
    expect([a, b, c].map(r => r.atSignup.group)).toEqual([[], ['A'], ['A', 'B']]);
    expect(c.atSignup.linkedBlocked).toEqual(['A']);
  });
  it('junk sellers behind a direct link: the link stays, only the circle is not whole', async () => {
    // A is blocked and shares its account with B. B shares a document with 8 J, each J a tax number with 9 K, each K an account with 3 L.
    const doc = { documentType: 'passport', documentNumber: 'KX7201934' };
    const sellers = [apply('A', { accountNumber: '4837201955' }), apply('B', { accountNumber: '4837201955', ...doc })];
    for (let i = 0; i < 8; i++) {
      const taxId = `94-83720${10 + i}`;
      sellers.push(apply(`J${i}`, { ...doc, taxId }));
      for (let k = 0; k < 9; k++) {
        const accountNumber = `59${i}${k}7301${k}${i}`;
        sellers.push(apply(`K${i}${k}`, { taxId, accountNumber }), ...[0, 1, 2].map(m => apply(`L${i}${k}${m}`, { accountNumber })));
      }
    }
    const [, b] = await assessAll({ sellers, events: [signup('A'), block('A'), ...sellers.slice(1).map(s => signup(s.sellerId))] });
    expect(b.atSignup).toMatchObject({ blocked: 'linked_to_blocked', tooLarge: false, groupPartial: false });
    expect(b.atEnd).toMatchObject({ blocked: 'linked_to_blocked', linkedBlocked: ['A'], tooLarge: true, groupPartial: true });
  });
  it('the rule of S1 compares the written text of e-mail, phone, tax number and business name', async () => {
    const sellers = [apply('A', { taxId: '94-8372019', businessName: 'Amber Crate', phone: '' }), apply('B', { taxId: '94 8372019', businessName: 'Amber Crate', phone: '' }), apply('C', { taxId: '94-8372019', phone: '' })];
    const [, b, c] = await assessAll({ sellers, events: [signup('A'), block('A'), signup('B'), signup('C')] });
    expect([b.atSignup.duplicates, c.atSignup.duplicates, c.atSignup.blockedDuplicates]).toEqual([[], ['A'], ['A']]);
    expect(b.atSignup.blocked).toBe('linked_to_blocked');
  });
  it('is given no label, and a wrong key is an error', async () => {
    const { sellers, events } = planLinks({ seed: 3 });
    const seen = [];
    const watched = sellers.slice(0, 5).map(s => new Proxy(s.sellerData, { getOwnPropertyDescriptor: (t, k) => { seen.push(k); return Reflect.getOwnPropertyDescriptor(t, k); } }));
    const ids = new Set(watched.map(s => s.sellerId));
    await assessAll({ sellers: watched, events: events.filter(e => ids.has(e.sellerId)) });
    expect(seen).not.toContain('truth');
    await expect(assessAll({ sellers: [apply('A', {})], events: [signup('A')], key: 'short' })).rejects.toThrow('key_invalid');
    expect(TEST_KEY).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('the tables', () => {
  const look = (over = {}) => ({ blocked: null, linkedBlocked: [], group: [], tooLarge: false, groupPartial: false, duplicates: [], blockedDuplicates: [], ...over });
  const seller = (id, truth, atSignup = {}, atEnd = atSignup, unreadable = []) => ({ sellerId: `R-${id}`, truth: { class: 'fraud', group: 1, returned: null, predecessor: null, knowsBlocked: false, ...truth }, result: { atSignup: look(atSignup), atEnd: look(atEnd), unreadable } });
  const banned = seller('0', { role: 'banned' });
  const back = (id, returned, atSignup, unreadable) => seller(id, { role: 'returning', returned, predecessor: 'R-0' }, atSignup, atSignup, unreadable);
  const linked = { blocked: 'linked_to_blocked', linkedBlocked: ['R-0'], group: ['R-0'] };
  const near = { blocked: 'near_blocked' };

  it('a returning seller is found only by the link to the seller it was, not by an accident or a note', () => {
    const { returning, targets } = scoreOf([banned, back('1', 'one_strong_detail', linked), back('2', 'one_strong_detail', { ...linked, linkedBlocked: ['R-9'] }), back('3', 'strong_detail_rewritten', near), back('4', 'behind_junk_crowd'), back('5', 'nothing'), back('6', 'only_weak_details', { blockedDuplicates: ['R-0'] })]);
    expect(returning.all.found).toMatchObject({ count: 1, of: 6, method: 'wilson' });
    expect(returning.keepOneStrongDetail).toMatchObject({ found: { count: 1, of: 4 }, noteOnly: { count: 1 }, nothingSaid: { count: 1 } });
    expect(returning.byClass.only_weak_details).toMatchObject({ found: { count: 0, of: 1 }, foundByS1: { count: 1 } });
    expect(returning.byClass.only_email_or_phone.found).toMatchObject({ count: 0, of: 0, rate: null, ci95: null });
    expect(returning.changedEverything).toBeUndefined();
    expect(targets.returningWithStrongDetailFound).toMatchObject({ verdict: 'missed', atLeast: 0.7, measured: { rate: 0.25 } });
    expect(targets.honestLinkedToBlocked.verdict).toBe('not_measured');
  });
  it('counts returning sellers with a detail that cannot be read', () => {
    const { returning } = scoreOf([banned, back('1', 'one_strong_detail', linked, ['taxId']), back('2', 'one_strong_detail', linked, []), back('3', 'nothing', {}, ['phone', 'taxId'])]);
    expect(returning.all.unreadableDetail).toMatchObject({ count: 2, of: 3 });
    expect(returning.byClass.one_strong_detail.unreadableDetail).toMatchObject({ count: 1, of: 2 });
  });
  it('junk sign-ups have a table of their own and count nowhere else', () => {
    const junk = (id, atSignup, atEnd) => seller(id, { role: 'junk' }, atSignup, atEnd);
    const scored = scoreOf([banned, junk('1', linked), junk('2', linked, near), junk('3', near), junk('4', {}, linked)]);
    expect(scored.junk).toMatchObject({ linkedToBlocked: { count: 2, of: 4, groups: 1 }, noteOnly: { count: 1, of: 4 } });
    expect(scored.sellers).toMatchObject({ all: 5, junk: 4, honest: 0, returning: 0, ringMembers: 0, banned: 1 });
  });
  it('counts the sellers whose group was too large at the end', () => {
    expect(scoreOf([banned, seller('1', { role: 'junk' }, {}, { tooLarge: true }), seller('2', { role: 'junk' }, { tooLarge: true }, {})]).groupsTooLarge).toMatchObject({ count: 1, of: 3 });
  });
  it('counts the sellers whose wider circle was not read whole, apart from the answer about direct links', () => {
    const scored = scoreOf([banned, back('1', 'one_strong_detail', { ...linked, groupPartial: true })]);
    expect(scored.widerCircleNotWhole).toMatchObject({ count: 1, of: 2 });
    expect(scored.returning.all.found.count).toBe(1);
  });
  it('honest sellers: by kind, by whether they know a blocked one, and in a group with any fraudster', () => {
    const honest = (id, role, knowsBlocked, atSignup, atEnd, group = 1) => seller(id, { class: 'honest', role, knowsBlocked, group }, atSignup, atEnd);
    const rows = [banned, seller('9', { role: 'ring', group: 2 }), honest('1', 'joint_account', true, linked), honest('2', 'joint_account', false, {}, linked, 3), honest('3', 'accountant', true, { blocked: 'near_blocked', blockedDuplicates: ['R-0'] }, undefined, 4), honest('4', 'ordinary', false, { group: ['R-9'] }, undefined, null), honest('5', 'ordinary', false, { group: ['R-4'] }, undefined, null)];
    const { honest: { atSignup, atEnd, groups, underOtherShares }, targets } = scoreOf(rows);
    expect(atSignup.all).toMatchObject({ linkedToBlocked: { count: 1, of: 5, groups: 5 }, nearBlocked: { count: 1 }, linkedOrNoted: { count: 2 }, inGroupWithFraudster: { count: 2 }, linkedToBlockedByS1: { count: 1 } });
    expect(atSignup.byKind.joint_account.linkedToBlocked).toMatchObject({ count: 1, of: 2 });
    expect(atSignup.honestWhoKnowABlockedSeller.joint_account.linkedToBlocked).toMatchObject({ count: 1, of: 1 });
    expect(atSignup.allOthers.linkedToBlocked).toMatchObject({ count: 0, of: 3, method: 'wilson_over_groups' });
    expect(atEnd.all.linkedToBlocked.count).toBe(2);
    expect(groups).toMatchObject({ joint_account: { groups: 2, withBlocked: 1 }, accountant: { groups: 1, withBlocked: 1 }, two_shops: { groups: 0, withBlocked: 0 } });
    // at 1/3 one of three families: (2/3) of a linked seller among 5 + 2/3 (an accountant without a blocked client has one honest client more)
    expect(underOtherShares.linkedToBlocked.rates.map(r => r.share)).toEqual([1 / 12, 1 / 6, 1 / 3]);
    expect(underOtherShares.linkedToBlocked.rates[2].rate).toBeCloseTo((2 / 3) / (2 + 2 / 3 + 1 + 2), 3);
    expect(underOtherShares.linkedToBlocked.assumedWithout).toEqual(['accountant']);
    expect(targets.honestLinkedToBlocked).toMatchObject({ verdict: 'missed', atMost: 0.01, underAssumedShares: { joint_account: 0.5, accountant: 1 } });
    expect(targets.honestLinkedToBlocked.missedWhen).toEqual(underOtherShares.linkedToBlocked.limitPassed);
  });
  it('a ring member is found with a member of the same ring: of all at the own sign-up, of those who were not the first, and when all are there', () => {
    const member = (id, group, ids, end = ids, s1 = [[], []]) => seller(id, { role: 'ring', group }, { group: ids, duplicates: s1[0] }, { group: end, duplicates: s1[1] });
    const { ringMembers } = scoreOf([member('0', 1, [], ['R-1'], [[], ['R-1']]), member('1', 1, ['R-0'], ['R-0'], [['R-0'], ['R-0']]), member('2', 1, ['R-3'], ['R-3'], [['R-3'], ['R-3']]), member('3', 2, [], [])]);
    expect(ringMembers.atSignup).toMatchObject({ found: { count: 1, of: 4, groups: 2 }, foundWithoutTheFirst: { count: 1, of: 2 }, foundByS1: { count: 1, of: 4 }, foundByS1WithoutTheFirst: { count: 1, of: 2 } });
    expect(ringMembers.atEnd).toMatchObject({ found: { count: 2, of: 4 }, foundByS1: { count: 2, of: 4 } });
  });
  it('a target is met at its limit by the exact share, and says whether the interval agrees', () => {
    const rows = (n, hits) => [banned, ...Array.from({ length: n }, (_, i) => back(String(i + 1), 'one_strong_detail', i < hits ? linked : {}))];
    const target = (n, hits) => scoreOf(rows(n, hits)).targets.returningWithStrongDetailFound;
    expect(target(10, 7)).toMatchObject({ verdict: 'met', intervalAgrees: false });
    expect(target(1000, 699)).toMatchObject({ verdict: 'missed', intervalAgrees: false });
    expect(target(30001, 21000)).toMatchObject({ verdict: 'missed', measured: { rate: 0.7 } });
    expect(target(100, 95)).toMatchObject({ verdict: 'met', intervalAgrees: true });
    expect(target(100, 20)).toMatchObject({ verdict: 'missed', intervalAgrees: true });
    expect(TARGETS).toEqual({ returningWithStrongDetailFound: { atLeast: 0.7 }, honestLinkedToBlocked: { atMost: 0.01 } });
  });
});

describe('the run', () => {
  const COMMIT = 'c'.repeat(40);
  const gitOf = (...states) => { let i = 0; return { state: () => states[Math.min(i++, states.length - 1)] }; };
  const clean = { commit: COMMIT, changed: [] };
  const results = scoreOf([]);

  it('a trial is the same again, fits its plan and writes nothing', async () => {
    const reports = path.dirname(REPORT_FILE);
    const before = existsSync(reports) ? readdirSync(reports) : null;
    const [one, two] = [await runTrial({ seeds: [2, 3] }), await runTrial({ seeds: [2, 3] })];
    expect({ ...one, generatedAt: '' }).toEqual({ ...two, generatedAt: '' });
    expect(one).toMatchObject({ version: 'seller-links-v1', kind: 'trial', seeds: [2, 3], commit: null, limits: [...LIMITS] });
    const truths = [2, 3].flatMap(seed => planLinks({ seed }).sellers.map(s => s.truth));
    expect(one.sellers).toMatchObject({ all: truths.length, honest: truths.filter(t => t.class === 'honest').length, returning: truths.filter(t => t.returned).length });
    expect(one.returning.byClass.nothing.found.count).toBe(0);
    expect(one.honest.atSignup.byKind.ordinary.linkedToBlocked.count).toBe(0);
    expect(existsSync(reports) ? readdirSync(reports) : null).toEqual(before);
  });
  it('trials take seeds under 100, the measurement exactly its six', async () => {
    for (const seed of [...LINK_DEVELOPMENT_SEEDS, ...REFUSED_SEEDS, 100, 5300, 5307]) {
      const run = vi.fn();
      await expect(runTrial({ seeds: [1, seed], run })).rejects.toThrow('seed_refused');
      expect(run).not.toHaveBeenCalled();
    }
    for (const seeds of [[], [1, 1], ['1'], [1.5], [-1], undefined]) expect(() => assertSeeds(seeds, 'trial')).toThrow('seeds_invalid');
    expect(() => assertSeeds([5301], 'development')).toThrow('seed_refused');
    expect(() => assertSeeds([...LINK_DEVELOPMENT_SEEDS.slice(1), 5201], 'development')).toThrow('seed_refused');
  });
  it('writes the report once, with commit, hashes, assumptions and limits', async () => {
    const reportFile = path.join(dir, 'new', 'report.json');
    const run = vi.fn(async () => results);
    const report = await runDevelopment({ reportFile, git: gitOf(clean), run });
    expect(run.mock.calls).toEqual([[[...LINK_DEVELOPMENT_SEEDS], true]]);
    expect(JSON.parse(readFileSync(reportFile, 'utf8'))).toEqual(JSON.parse(JSON.stringify(report)));
    expect(report).toMatchObject({ kind: 'development', commit: COMMIT, seeds: [...LINK_DEVELOPMENT_SEEDS], assumptions: { targets: TARGETS, returningWhoChangeEverything: { count: 5, of: 34 } } });
    expect(Object.values(report.hashes).every(h => /^[0-9a-f]{64}$/.test(h))).toBe(true);
    expect(Object.keys(report.hashes)).toContain('services/seller-risk/links/kinds.js');
    const again = vi.fn();
    await expect(runDevelopment({ reportFile, git: gitOf(clean), run: again })).rejects.toThrow('links_report_exists');
    expect(again).not.toHaveBeenCalled();
  });
  it('needs a clean commit before and after', async () => {
    const run = vi.fn(async () => results);
    const reportFile = path.join(dir, 'dirty.json');
    await expect(runDevelopment({ reportFile, git: gitOf({ commit: COMMIT, changed: ['x.js'] }), run })).rejects.toThrow('working_tree_dirty');
    expect(run).not.toHaveBeenCalled();
    for (const after of [{ commit: COMMIT, changed: ['x.js'] }, { commit: 'd'.repeat(40), changed: [] }]) await expect(runDevelopment({ reportFile, git: gitOf(clean, after), run })).rejects.toThrow('tree_changed_during_run');
    expect(existsSync(reportFile)).toBe(false);
  });
  it('the command refuses anything unclear, and shows a code only', async () => {
    const call = async (argv, over = {}) => { const [out, err, development, trial] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()]; return { code: await main(argv, { out, err, development, trial, ...over }), out, err, development, trial }; };
    for (const argv of [[], ['--development', '--seeds', '1'], ['--seeds'], ['--seeds', ''], ['--seeds', '1,'], ['--seeds', '1.5'], ['--seed', '1'], ['5301']]) {
      const r = await call(argv);
      expect([argv, r.code, r.out.mock.calls.length, r.development.mock.calls.length, r.trial.mock.calls.length]).toEqual([argv, 1, 0, 0, 0]);
    }
    for (const seed of [5301, 5306, 5101, 5206, 5071]) {
      const run = vi.fn();   // no plan of these seeds, even if the guard were broken
      const r = await call(['--seeds', String(seed)], { trial: ({ seeds }) => runTrial({ seeds, run }) });
      expect([r.code, r.out.mock.calls, r.err.mock.calls, run.mock.calls]).toEqual([1, [], [['failed: seed_refused']], []]);
    }
    expect((await call(['--help'])).code).toBe(0);
  });
  it('the summary: verdicts first, the honest one under its assumption; what everybody changed is an assumption', async () => {
    const out = vi.fn();
    expect(await main(['--seeds', '4'], { out })).toBe(0);
    const text = out.mock.calls[0][0];
    const lines = text.split('\n');
    expect(lines[1]).toMatch(/^target (MET|MISSED): returning sellers with one strong detail found .* at least 70 %/);
    expect(lines[2]).toMatch(/^target (MET|MISSED) under the assumed share of groups with a blocked member: honest sellers linked to a blocked one .* at most 1 %; missed above a share of [\d.]+ % \([\d.]+-[\d.]+\)/);
    const [findings, assumptions] = text.split('\nASSUMPTIONS');
    expect(findings).not.toMatch(/change every/i);
    expect(assumptions).toMatch(/change everything: 5 of 34/);
    expect(assumptions).toMatch(/joint_account +1 of 6/);
    expect(lines.at(-1)).toBe(LIMITS.at(-1));
  });
  it('the summary tells a target that is missed at no share from one missed at every share', () => {
    const base = scoreOf([]);
    const measured = { count: 1, of: 100, rate: 0.01, ci95: [0, 0.03] };
    const line = (missedWhen) => summary({ kind: 'trial', seeds: [1], ...base, targets: { honestLinkedToBlocked: { verdict: 'met', atMost: 0.01, intervalAgrees: true, measured, missedWhen } }, assumptions: { returningWhoChangeEverything: { count: 5, of: 34 } }, limits: [] }).split('\n')[1];
    const none = { share: null, ci95: null };
    expect(line({ when: 'never', ...none })).toMatch(/; not missed at any share$/);
    expect(line({ when: 'at_every_share', ...none })).toMatch(/; missed at every share, even without a blocked member$/);
    expect(line({ when: 'below_share', share: 0.2, ci95: null })).toMatch(/; missed below a share of 20.0 %$/);
    expect(line({ when: 'above_share', share: 0.382, ci95: [0.29, 0.43] })).toMatch(/; missed above a share of 38.2 % \(29.0-43.0\)$/);
    expect(line(null)).toMatch(/; no other share can be told$/);
  });
  it('names the two known gaps for a number that is the same', () => {
    const gaps = LIMITS.filter(l => l.includes('letter O for a zero'));
    expect(gaps).toHaveLength(1);
    for (const part of ['another country', 'register numbers', 'short', 'bank codes']) expect(gaps[0]).toContain(part);
  });
  it('the report says which method each figure uses and what an interval without a case means', () => {
    const text = LIMITS.join(' ');
    for (const part of ['groups_resampled', 'wilson_over_groups', '`wilson`', 'tax']) expect(text).toContain(part);
  });
});
