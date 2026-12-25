// backend/services/payments/disputes/boot.js — builds and starts the P3 component (plan P3 Task 10): ledger adapter, ONE loss
// service (A17: shared with the dispute service and the admin API), risk-event writer, evidence builder, the drafter (only when
// PAYMENTS_DISPUTE_DRAFTER is exactly 'true'), the dispute service with the INJECTED simulated issuer decider (A19: built with
// the same evidence weights object the service and builder use), the payments.disputes consumer, the deadline sweep and the
// read-only ATO funds_lost mirror (every ATO_LOSS_SYNC_MS). Called by services/payments/boot.js only after ingestion runs and
// migration 028 was probed; `agentEvidence` (optional, injected by the gateway) answers for purchases made by an agent;
// a throw here is reported by the caller as start_failed:<code> (what started is stopped).
import { errorCode, ATO_LOSS_SYNC_MS } from '../constants.js';
import { PaymentsLedger } from './ledger-adapter.js';
import { LossService } from './losses.js';
import { createDisputeRiskEventWriter } from './risk-events.js';
import { EvidenceBuilder } from './evidence.js';
import { EVIDENCE_WEIGHTS } from './evidence-config.js';
import { DisputeService } from './dispute-service.js';
import { PaymentsDisputeIngestion } from './dispute-ingestion.js';
import { AtoLossReader } from './ato-loss-reader.js';
import { createRepresentmentDrafter } from './drafter.js';

const prefixed = (prefix, obj, keys) => Object.fromEntries(keys.filter(k => k in obj).map(k => [`${prefix}${k[0].toUpperCase()}${k.slice(1)}`, obj[k]]));

export async function startDisputes({ env = process.env, getDb, streaming, getSafetyRuntime = null, createIssuerDecider = null, agentEvidence = null, createDrafter = createRepresentmentDrafter, log = console.log, clock = Date.now }) {
  const audit = () => { try { return (typeof getSafetyRuntime === 'function' ? getSafetyRuntime()?.audit : null) ?? null; } catch { return null; } };
  const ledger = new PaymentsLedger({ getDb, clock });
  const riskEvents = createDisputeRiskEventWriter({ getDb, clock, enabled: String(env.PAYMENTS_RISK_EVENTS ?? 'true').toLowerCase() !== 'false' });
  const losses = new LossService({ getDb, ledger, riskEvents, getAudit: audit, clock, log });
  let drafter = null;
  let drafterStatus = { enabled: false, reason: 'disabled_by_env' };
  if (env.PAYMENTS_DISPUTE_DRAFTER === 'true') {
    try { drafter = await createDrafter({ env, log, clock }); drafterStatus = { enabled: true, reason: null }; } catch (err) { drafterStatus = { enabled: false, reason: `start_failed:${errorCode(err)}` }; log(`[payments] dispute drafter OFF: ${errorCode(err)}`); }
  }
  const weights = EVIDENCE_WEIGHTS;
  const decider = typeof createIssuerDecider === 'function' ? createIssuerDecider({ weights }) : null;
  const evidence = new EvidenceBuilder({ getDb, weights, agentEvidence, clock });
  const service = new DisputeService({ getDb, ledger, losses, riskEvents, evidence, decider, drafter, getAudit: audit, weights, clock, log });
  const ingestion = new PaymentsDisputeIngestion({ service, log });
  const atoReader = new AtoLossReader({ getDb, clock });
  let atoTimer = null;
  try {
    await ingestion.start({ streaming });
    service.start();
    atoTimer = setInterval(() => { atoReader.sync().catch(() => {}); }, ATO_LOSS_SYNC_MS);
    atoTimer.unref?.();
    atoReader.sync().catch(() => {});
  } catch (err) {
    clearInterval(atoTimer);
    await Promise.allSettled([ingestion.stop(), service.stop({ timeoutMs: 1000 }), drafter?.stop?.({ timeoutMs: 1000 })]);
    throw err;
  }
  const component = {
    service, ingestion, losses, ledger, atoReader, drafter,
    status: () => ({
      ...ingestion.status(), ...service.status(),
      ...prefixed('ledger', ledger.status(), ['posted', 'adopted', 'exists', 'imbalanced', 'refused', 'failed']),
      ...prefixed('loss', losses.status(), ['exists', 'refused', 'failed', 'riskEvents']), lossRows: losses.status().recorded,
      ...prefixed('ato', atoReader.status(), ['syncs', 'mirrored', 'removed', 'invalid', 'truncated', 'syncFailed']), lastAtoSyncAt: atoReader.status().lastSyncAt
    }),
    async stop({ timeoutMs = 1000 } = {}) {
      clearInterval(atoTimer);
      await ingestion.stop();
      await Promise.allSettled([service.stop({ timeoutMs }), drafter?.stop?.({ timeoutMs })]);
    }
  };
  return { status: { enabled: true, reason: null }, drafterStatus, component };
}
