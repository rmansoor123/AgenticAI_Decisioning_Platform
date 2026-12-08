import { describe, it, expect } from 'vitest';
import { parseMedia, mediaDescriptor, MediaError, MAX_MEDIA_BYTES } from '../media-forensics/media.js';
import { createForensicsClient, ForensicsUnavailableError } from '../media-forensics/forensics-client.js';
import { DocumentReader, DocumentReadError } from '../media-forensics/document-reader.js';

const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('parseMedia', () => {
  it('parses a data URL and a bare base64 PNG', () => {
    const a = parseMedia(`data:image/png;base64,${PNG_1x1}`);
    const b = parseMedia(PNG_1x1);
    expect(a.mimeType).toBe('image/png');
    expect(b.mimeType).toBe('image/png');
    expect(a.sha256).toBe(b.sha256);
    expect(a.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
  });
  it('rejects a mime that disagrees with the bytes', () => {
    expect(() => parseMedia(`data:image/jpeg;base64,${PNG_1x1}`)).toThrow(MediaError);
  });
  it('rejects unsupported types and oversize input', () => {
    expect(() => parseMedia(Buffer.from('GIF89a....').toString('base64'))).toThrow(/unsupported/);
    expect(() => parseMedia('A'.repeat(Math.ceil(MAX_MEDIA_BYTES * 4 / 3) + 8))).toThrow(/too_large/);
  });
  it('accepts image/jpg as an alias and canonicalises base64', () => {
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64');
    expect(parseMedia(`data:image/jpg;base64,${jpg}`).mimeType).toBe('image/jpeg');
    const unpadded = PNG_1x1.replace(/=+$/, '');
    expect(unpadded).not.toBe(PNG_1x1);
    const r = parseMedia(`data:image/png;base64,${unpadded}`);
    expect(r.dataBase64).toBe(PNG_1x1);
    expect(r.dataUrl).toBe(`data:image/png;base64,${PNG_1x1}`);
  });
  it('rejects 200k adversarial characters quickly', () => {
    const t = performance.now();
    for (const input of ['A'.repeat(200000) + '!', 'data:image/png;base64,' + '='.repeat(200000), 'data:' + 'a'.repeat(200000)]) {
      try { parseMedia(input); } catch { /* expected */ }
    }
    expect(performance.now() - t).toBeLessThan(500);
  });
  it('builds a byte-free descriptor', () => {
    expect(mediaDescriptor({ kind: 'image', sha256: 'ab', mimeType: 'image/png', bytes: 3, sellerId: 'S-1', imageType: 'SELFIE' }))
      .toBe('image sha256=ab mime=image/png bytes=3 seller=S-1 type=SELFIE');
  });
});

describe('forensics client', () => {
  it('returns parsed JSON', async () => {
    const c = createForensicsClient({ baseUrl: 'http://x', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ format: 'PNG' }) }) });
    expect((await c.analyze({ dataBase64: 'x', mimeType: 'image/png' })).format).toBe('PNG');
  });
  it('maps 5xx and network errors to ForensicsUnavailableError and 4xx to MediaError', async () => {
    const down = createForensicsClient({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    await expect(down.analyze({ dataBase64: 'x', mimeType: 'image/png' })).rejects.toBeInstanceOf(ForensicsUnavailableError);
    const five = createForensicsClient({ fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }) });
    await expect(five.analyze({ dataBase64: 'x', mimeType: 'image/png' })).rejects.toBeInstanceOf(ForensicsUnavailableError);
    const four = createForensicsClient({ fetchImpl: async () => ({ ok: false, status: 415, json: async () => ({}) }) });
    await expect(four.analyze({ dataBase64: 'x', mimeType: 'image/png' })).rejects.toBeInstanceOf(MediaError);
  });
});

describe('DocumentReader', () => {
  it('sends the image with high detail and records cost under SAFETY_DOC_READER', async () => {
    let seen; const costs = [];
    const reader = new DocumentReader({
      client: { chat: { completions: { create: async (req) => { seen = req; return { choices: [{ message: { content: JSON.stringify({ mrzLines: ['A'], fullName: 'X', dateOfBirth: null, documentNumber: null, expiryDate: null, documentType: 'PASSPORT' }) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }; } } } },
      budget: { canSpend: async () => true, record: async () => {} },
      costTracker: { recordCost: (...a) => { costs.push(a[0]); return { costUsd: 0 }; } }
    });
    const out = await reader.read({ dataUrl: `data:image/png;base64,${PNG_1x1}` });
    expect(out.documentType).toBe('PASSPORT');
    expect(seen.messages[1].content.find(p => p.type === 'image_url').image_url.detail).toBe('high');
    expect(costs).toEqual(['SAFETY_DOC_READER']);
  });
  it('refuses when the budget is exhausted', async () => {
    const reader = new DocumentReader({ client: {}, budget: { canSpend: async () => false }, costTracker: {} });
    await expect(reader.read({ dataUrl: 'data:image/png;base64,AA' })).rejects.toThrow(/budget_exhausted/);
  });
  const readWith = (message, finish = 'stop') => new DocumentReader({
    client: { chat: { completions: { create: async () => ({ choices: [{ message, finish_reason: finish }], usage: {} }) } } },
    budget: { canSpend: async () => true, record: async () => {} },
    costTracker: { recordCost: () => ({ costUsd: 0 }) }
  }).read({ dataUrl: `data:image/png;base64,${PNG_1x1}` });
  it('throws DocumentReadError on refusal, empty, truncated or invalid output', async () => {
    await expect(readWith({ refusal: 'no', content: null })).rejects.toMatchObject({ name: 'DocumentReadError', reason: 'refused' });
    await expect(readWith({ content: null })).rejects.toMatchObject({ reason: 'malformed' });
    await expect(readWith({ content: '{"mrzLines":[' }, 'length')).rejects.toMatchObject({ reason: 'malformed' });
    await expect(readWith({ content: 'not json' })).rejects.toBeInstanceOf(DocumentReadError);
  });
  it('sanitises parsed fields', async () => {
    const out = await readWith({ content: JSON.stringify({ mrzLines: ['a', 'b', 'c', 'd'].map(x => x.repeat(100)), fullName: 'N'.repeat(500), dateOfBirth: '12/05/1990', documentNumber: 5, expiryDate: '2030-01-01', documentType: 'BOGUS' }) });
    expect(out.mrzLines).toHaveLength(3);
    expect(out.mrzLines[0]).toHaveLength(100); // not cut: parseMrz repairs/rejects lengths itself
    expect(out.fullName).toHaveLength(120);
    expect(out.dateOfBirth).toBeNull();
    expect(out.documentNumber).toBeNull();
    expect(out.expiryDate).toBe('2030-01-01');
    expect(out.documentType).toBeNull();
  });
  it('demands exact MRZ line lengths in the prompt and schema', async () => {
    let seen;
    const reader = new DocumentReader({
      client: { chat: { completions: { create: async (req) => { seen = req; return { choices: [{ message: { content: JSON.stringify({ mrzLines: ['P<UTO' + '<'.repeat(45)], fullName: null, dateOfBirth: null, documentNumber: null, expiryDate: null, documentType: null }) } }], usage: {} }; } } } },
      budget: { canSpend: async () => true, record: async () => {} },
      costTracker: { recordCost: () => ({ costUsd: 0 }) }
    });
    const out = await reader.read({ dataUrl: `data:image/png;base64,${PNG_1x1}` });
    expect(out.mrzLines[0]).toHaveLength(50);
    const system = seen.messages[0].content;
    const desc = seen.response_format.json_schema.schema.properties.mrzLines.description;
    for (const text of [system, desc]) {
      expect(text).toMatch(/exactly 44 characters/);
      expect(text).toMatch(/36 characters/);
      expect(text).toMatch(/30 characters/);
      expect(text).toMatch(/no spaces/);
    }
    expect(system).toMatch(/counting every "<" filler/);
  });
  it('rejects a bad dataUrl before calling the model', async () => {
    const reader = new DocumentReader({ client: {}, budget: { canSpend: async () => true }, costTracker: {} });
    await expect(reader.read({ dataUrl: 'data:text/html;base64,AA' })).rejects.toMatchObject({ reason: 'malformed' });
  });
});
