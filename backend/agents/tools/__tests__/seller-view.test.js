// seller plan S1 Task 3: tools that give a model stored sellers leave the honest assessment out.
import { describe, it, expect, vi } from 'vitest';

const ROW = vi.hoisted(() => ({ sellerId: 'SLR-1', status: 'ACTIVE', riskScore: 5, honestAssessment: { action: 'HONESTMARK' }, linkAssessment: { blocked: 'HONESTMARK' } }));
const state = vi.hoisted(() => ({ raw: null }));
vi.mock('../../../shared/common/database.js', async (original) => ({ ...(await original()), db_ops: {
  getById: async () => ({ seller_id: 'SLR-1', data: ROW }), getAll: async (t) => (t === 'sellers' ? [{ seller_id: 'SLR-1', data: ROW }] : []), count: async () => 1,
  raw: (sql) => state.raw(sql),
} }));
const { withoutHonestAssessment, rowWithoutHonestAssessment } = await import('../../../shared/common/seller-view.js');
const { executeSafeSQL } = await import('../data-tools.js');
const { getDataPlaygroundAgent } = await import('../../specialized/data-playground-agent.js');
const { getFeatureEngineeringAgent } = await import('../../specialized/feature-engineering-agent.js');
const { honestAssessment: _mark, linkAssessment: _links, ...CLEAN } = ROW;

describe('the honest assessment is left out', () => {
  it('of a seller, which is copied only when it has one', () => {
    expect(withoutHonestAssessment(ROW)).toEqual(CLEAN);
    expect(ROW.honestAssessment).toEqual({ action: 'HONESTMARK' });
    for (const field of ['honestAssessment', 'linkAssessment']) expect(withoutHonestAssessment({ ...CLEAN, [field]: 1 })).toEqual(CLEAN);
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
    expect(said.filter(t => /HONESTMARK|honestAssessment|linkAssessment/.test(t))).toEqual([]);
  });
});
