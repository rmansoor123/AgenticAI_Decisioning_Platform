// plan K3 Task 6: Node and Python make the same vector of the same stored features. The fixture (50 rows as the live observer stores
// them) holds both; here Node is compared with it, in ml-training/kya/test_kya_dataset.py Python is.
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { BEHAVIOUR_FEATURE_IDS, BEHAVIOUR_VERSION, toVector } from '../../../agents/core/agent-identity/behaviour-features.js';
import { STAGING_DIR, loadModelMeta, verifyModelFile } from '../../../services/kya/model/model-meta.js';
import { loadRuleConfigs } from '../farm-dev.js';
import { PARITY_FIXTURE, parityFixture } from '../training-export.js';

const fixture = JSON.parse(readFileSync(PARITY_FIXTURE, 'utf8'));

describe('the parity fixture', () => {
  it('holds 50 rows of this feature version, with missing values and the count that nobody knows live', () => {
    expect([fixture.featuresVersion, fixture.featureIds, fixture.rows.length]).toEqual([BEHAVIOUR_VERSION, BEHAVIOUR_FEATURE_IDS, 50]);
    expect(fixture.rows.filter(r => r.vector.includes(-1)).length).toBeGreaterThan(5);
    expect(fixture.rows.some(r => !r.vector.includes(-1))).toBe(true);
    for (const r of fixture.rows) { expect(r.features).toHaveProperty('shared_destinations', null); expect(r.vector).toHaveLength(15); }
    expect(new Set(fixture.rows.flatMap(r => BEHAVIOUR_FEATURE_IDS.filter((_, i) => r.vector[i] === -1))).size).toBeGreaterThan(3);
  });
  it('Node gives its vectors, bit for bit', () => { for (const r of fixture.rows) expect(toVector(r.features)).toEqual(r.vector); });
  it('is what the observer stores today', async () => expect(await parityFixture()).toEqual(fixture), 60000);
});

describe('the staged model', () => {
  it.skipIf(!existsSync(new URL('meta.json', STAGING_DIR)))('is one the live scorer takes: these features, these windows, this file', () => {
    const meta = loadModelMeta(STAGING_DIR, loadRuleConfigs().behaviour);
    expect(verifyModelFile(meta, STAGING_DIR)).toBe(meta.sha256);
  });
});
