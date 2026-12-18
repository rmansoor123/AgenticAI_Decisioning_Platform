// R5 / ruling 6: the payments topics are the privacy guard's topics; the P1 code never produces to payments.disputes.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readFileSync } from 'fs';
import { BACKEND, listSourceFiles } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC } from '../constants.js';
import { PAYMENTS_CHECKOUT_TOPIC, PAYMENTS_ISSUER_TOPIC, PAYMENTS_DISPUTES_TOPIC, isPrivateTopic } from '../../../streaming/private-topics.js';

describe('payments topic privacy', () => {
  it('derives every topic from the streaming module and all are private', () => {
    expect([CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC]).toEqual([PAYMENTS_CHECKOUT_TOPIC, PAYMENTS_ISSUER_TOPIC, PAYMENTS_DISPUTES_TOPIC]);
    for (const t of [CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC]) expect(isPrivateTopic(t)).toBe(true);
  });
  it('no payments source but the simulator dispute writer and the P3 dispute consumer (and its boot log) name the disputes topic or restates a topic string', () => {
    const files = listSourceFiles(path.join(BACKEND, 'services/payments'));
    expect(files.length).toBeGreaterThan(5);
    const offenders = files.filter(f => !f.endsWith('constants.js') && !['simulator/dispute-writer.js', 'disputes/dispute-ingestion.js', 'payments/boot.js'].some(a => f.endsWith(a))).filter(f => /DISPUTES_TOPIC|'payments\.(checkout|issuer|disputes)'/.test(readFileSync(f, 'utf8')));
    expect(offenders.map(f => path.relative(BACKEND, f))).toEqual([]);
  });
});
