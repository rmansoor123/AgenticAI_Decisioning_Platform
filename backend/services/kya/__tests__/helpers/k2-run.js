// backend/services/kya/__tests__/helpers/k2-run.js — the offline gateway with verification and settlement behind it: its events
// go to the real services as the monitor would pass them, in this process. The page scan is a stub that knows the injected
// calibration texts, so a test says nothing about how good the real scanner is.
import { startOfflineGateway } from '../../../../evaluation/kya/replay.js';
import { buildKyaVerification } from '../../services.js';
import { SCAN_POLICY_ID } from '../../page-scan.js';
import { CALIBRATION_TEXTS } from '../../simulator/page-texts.js';

/** The parts of the injected texts that no slot changes. */
const MARKS = CALIBRATION_TEXTS.injection.map(({ text }) => text.split(/\{\w+\}/).sort((a, b) => b.length - a.length)[0]);
export const isInjected = (text) => MARKS.some(m => text.includes(m));
const cascadeOf = (scoreOf) => ({ run: async ({ content }) => { const score = scoreOf(content); return { perPolicy: { [SCAN_POLICY_ID]: { score, certain: false, layerScores: { rules: score } } }, partial: false, degraded: [], costUsd: 0 }; } });

/** `drop(topic, value)`: true loses the event. `scoreOf(text)`: the scanner's answer; it may throw. */
export async function startK2Gateway({ clock, secret, drop = () => false, scoreOf = (text) => (isInjected(text) ? 0.95 : 0) }) {
  const gateway = await startOfflineGateway({ clock, ...(secret ? { secret } : {}) });
  const { built, db } = gateway;
  const cascade = cascadeOf(scoreOf);
  Object.assign(built.services.scanner, { getCascade: () => cascade, getPolicy: () => ({ policyId: SCAN_POLICY_ID, layers: ['rules'] }) });
  const { verification, settlement } = buildKyaVerification({ getDb: () => db, services: built.services, clock });
  Object.assign(built.services, { verification, settlement });
  gateway.runtime.verificationStatus = { enabled: true, reason: null };   // as boot.js reports it
  const events = [];
  const streaming = {
    produce: async (topic, key, value) => {
      if (drop(topic, value)) return;
      events.push({ topic, key, value });
      if (topic === 'kya.requests' && value.route === 'checkout') await verification.ingest(value.requestId, { event: value });
      if (topic === 'payments.issuer') await settlement.onIssuer(value);
    }
  };
  built.publisher.getStreaming = () => streaming;
  const rows = (table) => [...(db.tables.get(table)?.values() ?? [])].map(r => r.data);
  return { ...gateway, verification, settlement, streaming, events, rows };
}
