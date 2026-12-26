// seller plan S1 Task 3: tools that give a model stored sellers leave the honest assessment out.
import { describe, it, expect, vi } from 'vitest';

const ROW = vi.hoisted(() => ({ sellerId: 'SLR-1', status: 'ACTIVE', riskScore: 5, honestAssessment: { action: 'HONESTMARK' }, linkAssessment: { blocked: 'HONESTMARK' }, reviewPriority: { priority: 'HONESTMARK' } }));
const state = vi.hoisted(() => ({ raw: null }));
vi.mock('../../../shared/common/database.js', async (original) => ({ ...(await original()), db_ops: {
  getById: async () => ({ seller_id: 'SLR-1', data: ROW }), getAll: async (t) => (t === 'sellers' ? [{ seller_id: 'SLR-1', data: ROW }] : []), count: async () => 1,
  raw: (sql) => state.raw(sql),
} }));
const { withoutHonestAssessment, rowWithoutHonestAssessment } = await import('../../../shared/common/seller-view.js');
const { executeSafeSQL } = await import('../data-tools.js');
const { getDataPlaygroundAgent } = await import('../../specialized/data-playground-agent.js');
const { getFeatureEngineeringAgent } = await import('../../specialized/feature-engineering-agent.js');
const { honestAssessment: _mark, linkAssessment: _links, reviewPriority: _priority, ...CLEAN } = ROW;

describe('the honest assessment is left out', () => {
  it('of a seller, which is copied only when it has one', () => {
    expect(withoutHonestAssessment(ROW)).toEqual(CLEAN);
    expect(ROW.honestAssessment).toEqual({ action: 'HONESTMARK' });
    for (const field of ['honestAssessment', 'linkAssessment', 'reviewPriority']) expect(withoutHonestAssessment({ ...CLEAN, [field]: 1 })).toEqual(CLEAN);
    for (const v of [CLEAN, null, undefined, 'x', 7]) expect(withoutHonestAssessment(v)).toBe(v);
    expect(rowWithoutHonestAssessment({ seller_id: 'SLR-1', d: ROW, n: null, t: 'x' })).toEqual({ seller_id: 'SLR-1', d: CLEAN, n: null, t: 'x' });
    expect(rowWithoutHonestAssessment(ROW)).toEqual(CLEAN);
    expect(rowWithoutHonestAssessment(null)).toBe(null);
  });
  it('of profile_entity', async () => {
    state.raw = async () => [];
    const result = await getDataPlaygroundAgent().tools.get('profile_entity').handler({ sellerId: 'SLR-1' });
    expect(result.data.profile).toEqual(CLEAN);
  });
  it('of the rows of a query, answered at once or later', async () => {
    const rows = [{ seller_id: 'SLR-1', data: ROW }];
    state.raw = () => rows;
    expect(executeSafeSQL('SELECT * FROM sellers')).toMatchObject({ success: true, rowCount: 1, rows: [{ seller_id: 'SLR-1', data: CLEAN }] });
    expect(JSON.stringify(await getDataPlaygroundAgent().tools.get('execute_sql').handler({ sql: 'SELECT * FROM sellers' }))).not.toContain('HONESTMARK');
    state.raw = async () => rows;
    expect(await executeSafeSQL('SELECT * FROM sellers').rows).toEqual([{ seller_id: 'SLR-1', data: CLEAN }]);
  });
  it('of every tool of the feature agent that reads a table', async () => {
    const said = [];
    for (const [name, tool] of getFeatureEngineeringAgent().tools) {
      if (name === 'search_knowledge_base') continue;
      said.push(JSON.stringify(await tool.handler({ entity: 'seller', tableName: 'sellers', column: 'riskScore', targetColumn: 'riskScore' })));
    }
    expect(said.some(t => t.includes('SLR-1'))).toBe(true);
    expect(said.filter(t => /HONESTMARK|honestAssessment|linkAssessment|reviewPriority/.test(t))).toEqual([]);
  });
});

describe('the SQL tool of the agents refuses what is recorded only', () => {
  const REFUSED = { success: false, error: 'This query asks for data that is not available to agents' };
  const ask = (sql, params) => { state.raw = vi.fn(() => [{ n: 1 }]); const r = executeSafeSQL(sql, params); return [r, state.raw.mock.calls.length]; };
  it('by name, in any spelling, before the database is asked', () => {
    for (const sql of [
      'SELECT * FROM seller_verifications', 'SELECT v.result FROM sellers s JOIN "Seller_Verifications" v ON TRUE', "SELECT * FROM x WHERE ref LIKE 'slv_%'", 'SELECT * FROM slv_x',
      'SELECT * FROM seller_fingerprints', 'select * from Seller_Fingerprints f', 'SELECT * FROM "seller_fingerprints"', 'SELECT * FROM public . "seller_fingerprints"', 'SELECT f.* FROM sellers s, seller_fingerprints AS f',
      "SELECT data->'linkAssessment' AS x FROM sellers", "SELECT data->>'honestAssessment' FROM sellers", "SELECT data #> '{linkAssessment,links}' FROM sellers", "SELECT jsonb_path_query(data, '$.linkAssessment.links') FROM sellers",
      "SELECT data->('link' || 'Assessment') FROM sellers", "SELECT data->('link'||/* x */'Assessment') FROM sellers", "SELECT data->('link'|| -- x\n'Assessment') FROM sellers", 'SELECT * FROM U&"seller\\005ffingerprints"',
      "SELECT data->(E'link\\x41ssessment') FROM sellers", "SELECT data->('link'||chr(65)||'ssessment') FROM sellers", 'PRAGMA table_info(seller_fingerprints)', 'EXPLAIN SELECT * FROM seller_fingerprints',
      "SELECT data->'reviewPriority'->>'priority' FROM sellers", "SELECT data->('review' || 'Priority') FROM sellers", "SELECT seller_id FROM sellers ORDER BY data #>> '{reviewPriority,sum}'",
      'SELECT data->\'"reviewPriority"\' FROM sellers', "SELECT data->('review'||/* a, b */'Priority') FROM sellers", "SELECT data->('review'|| -- a, b\n 'Priority') FROM sellers", "SELECT data->('REVIEW'  ||  'priority') FROM sellers",
      "SELECT '--', data->('review'/*,*/||'Priority') FROM sellers", "SELECT '--', data->('review'-- ,\n||'Priority') FROM sellers", "SELECT data->('re' || 'viewPri' || 'ority') FROM sellers", "SELECT data->concat('review', 'Priority') FROM sellers",
      "SELECT data->concat('re', 'view', 'Priority') FROM sellers", "SELECT data->format('%s%s', 'review', 'Priority') FROM sellers", "SELECT data->concat('link', 'Assessment') FROM sellers", 'SELECT link, assessment FROM cases',
      "SELECT '--', data->'linkAssessment' FROM sellers", "SELECT '/*', data->'linkAssessment', '*/' FROM sellers",
    ]) expect([sql, ...ask(sql)]).toEqual([sql, REFUSED, 0]);
    expect(ask('SELECT data->? FROM sellers', ['linkAssessment'])).toEqual([REFUSED, 0]);
    expect(ask('SELECT data->? FROM sellers', ['slv_abc'])).toEqual([REFUSED, 0]);
    for (const parts of [['link', 'Assessment'], ['review', 'Priority']]) expect(ask('SELECT data->(?||?) FROM sellers', parts)).toEqual([REFUSED, 0]);
  });
  it('reviewPriority put together from pieces by a function, an operator or an array', () => {
    for (const sql of [
      "SELECT data->(left('review',6)||'Priority') FROM sellers", "SELECT data->(nullif('review','')||'Priority') FROM sellers", "SELECT data->(rpad('review',6)||'Priority') FROM sellers",
      "SELECT data->replace('review,Priority',',','') FROM sellers", "SELECT data->regexp_replace('review,Priority',',','') FROM sellers", "SELECT data->translate('review,Priority',',','') FROM sellers",
      "SELECT data->(('{review,Priority}'::text[])[1]||('{review,Priority}'::text[])[2]) FROM sellers",
      'SELECT data->concat($$review$$,$$Priority$$) FROM sellers', 'SELECT data->concat($a$review$a$,$b$Priority$b$) FROM sellers', "SELECT data->concat('review',$$Priority$$) FROM sellers",
    ]) expect([sql, ...ask(sql)]).toEqual([sql, REFUSED, 0]);
    for (const text of ['review,Priority', 'link,Assessment']) expect(ask('SELECT data->replace(?,?,?) FROM sellers', [text, ',', ''])).toEqual([REFUSED, 0]);
  });
  it('a query or a parameter that is too long, before any pattern; the longest is still answered fast', () => {
    const TOO_LONG = { success: false, error: 'The query or one of its parameters is longer than 20000 characters' };
    const sized = (n) => `SELECT '${'x'.repeat(n - 9)}'`;
    expect(ask(sized(20_000))[1]).toBe(1);
    expect(ask(sized(20_001))).toEqual([TOO_LONG, 0]);
    expect(ask(`SELECT 1${' '.repeat(100_000)}`)).toEqual([TOO_LONG, 0]);
    expect(ask('SELECT ?, ?', ['a', 'x'.repeat(20_000)])[1]).toBe(1);
    expect(ask('SELECT ?, ?', ['a', 'x'.repeat(20_001)])).toEqual([TOO_LONG, 0]);
    const start = performance.now();
    for (const piece of ['r/*', ' ', "'", '--', '/*', '$a$', '$', 'review,', "||'r"]) {
      const text = `SELECT 1 ${piece.repeat(20_000)}`.slice(0, 19_999);
      ask(`${text}x`); ask('SELECT ?', [text]);
    }
    expect(performance.now() - start).toBeLessThan(20_000); // without the limit one of them alone took seconds
  });
  it('and by the answer, at once or later', async () => {
    for (const row of [{ t: JSON.stringify(ROW) }, { all: [ROW] }, { key: 'linkAssessment', value: {} }, { value: { version: 'seller-links-v1' } }, { key: 'reviewPriority', value: {} }, { value: { version: 'seller-priority-v1' } }, { v: `slk_${'a'.repeat(32)}` }, { v: `slv_${'a'.repeat(32)}` }, { table_name: 'seller_verifications' }]) {
      state.raw = () => [{ n: 1 }, row];
      expect(executeSafeSQL('SELECT x FROM sellers')).toEqual(REFUSED);
      state.raw = async () => [{ n: 1 }, row];
      expect(await executeSafeSQL('SELECT x FROM sellers').rows).toEqual([]);
    }
  });
  it('other queries go through as before', () => {
    for (const sql of ['SELECT * FROM sellers', 'SELECT details, lv, total_lv FROM listings', "SELECT seller_id FROM sellers WHERE data->>'riskTier' = 'HIGH' -- a comment", "SELECT data->>'onboardingRiskAssessment' FROM sellers", "SELECT * FROM risk_events WHERE t ~ '\\d+'", 'SELECT char_length(x) FROM listings /* links */', "SELECT data->>'priority' FROM cases WHERE data->>'status' = 'IN_REVIEW' ORDER BY data->>'priority'",
      'SELECT needs_review, priority FROM cases', 'SELECT id FROM cases ORDER BY needs_review , priority', "SELECT id FROM cases WHERE kind IN ('review', 'priority')", 'SELECT id, review /* open, or not */, priority FROM cases', 'SELECT concat(first, last), needs_review, priority FROM cases',
      "SELECT first || ' ' || last AS name, needs_review, priority FROM cases"]) {
      const [r, calls] = ask(sql);
      expect([sql, r.success, r.rowCount, r.sql, calls]).toEqual([sql, true, 1, `${sql} LIMIT 500`, 1]);
    }
  });
});
