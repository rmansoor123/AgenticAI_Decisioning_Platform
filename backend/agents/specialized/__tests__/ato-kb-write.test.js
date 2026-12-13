// Plan ATO-3 R10b: the /evaluate path wrote knowledge to the invalid namespace 'ato' (it always threw: an unhandled
// rejection, nothing stored). The write is removed: no 'ato' write, no unhandled rejection; the KB stays byte-identical.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';

vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: () => {}, subscribe: () => {} }) }));
vi.mock('../../../shared/common/database.js', async (importOriginal) => ({ ...(await importOriginal()), db_ops: { getAll: async () => [], getById: async () => null, query: async () => [], insert: async () => ({}), update: async () => ({}), count: async () => 0 } }));
const kb = { addKnowledge: vi.fn(async (ns) => { if (ns === 'ato') throw new Error('Invalid namespace: "ato"'); return []; }), searchKnowledge: vi.fn(async () => []) };
vi.mock('../../core/knowledge-base.js', () => ({ getKnowledgeBase: () => kb, default: {} }));
vi.mock('../../core/vector-backend.js', () => ({ vectorIngest: vi.fn(async () => {}), vectorSearch: vi.fn(async () => []) }));
vi.mock('../../core/self-correction.js', () => ({ createSelfCorrection: () => ({ logPrediction: () => {}, getAccuracy: () => ({}) }), default: {} }));
const { ATODetectionAgent } = await import('../ato-detection-agent.js');

describe('ATO agent knowledge write (R10b)', () => {
  it('observe on the /evaluate path never writes the invalid ato namespace and raises no unhandled rejection', async () => {
    const rejections = [];
    const onRej = (e) => rejections.push(e);
    process.on('unhandledRejection', onRej);
    try {
      const agent = new ATODetectionAgent();
      agent.knowledgeBase = kb;
      agent.generateDecision = async () => ({ action: 'ALLOW', confidence: 0.9, reason: 'ok' });
      await agent.observe([], { input: { type: 'ato_detection', sellerId: 'SLR-KB1' } });
      await new Promise(r => setTimeout(r, 20));
      expect(kb.addKnowledge.mock.calls.filter(([ns]) => ns === 'ato')).toEqual([]);
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRej);
    }
  });
  it('the source no longer contains the ato namespace write', () => {
    expect(readFileSync(new URL('../ato-detection-agent.js', import.meta.url), 'utf8')).not.toMatch(/addKnowledge\(\s*'ato'/);
  });
});
