// backend/services/payments/disputes/dispute-ingestion.js — Kafka payments.disputes -> DisputeService.intake (plan P3 Task 10).
// One serial poll loop (the domain-neutral createSerialPollLoop), its own consumer group. Strict validation first (the core
// normalizer: PAN guard, exact keys, known reason code); a rejection is counted by code and never logged with its payload.
// A failed intake is retried once (intake is idempotent per dispute reference), then counted by code. Never throws.
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { createSerialPollLoop, DEFAULT_MAX_BACKOFF_MS } from '../../../agents/core/payment-risk/poll-loop.js';
import { DISPUTES_TOPIC, DISPUTES_GROUP, errorCode } from '../constants.js';
import { isKnownReason } from './reasons.js';

function parseValue(raw) {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

export class PaymentsDisputeIngestion {
  constructor({ service, groupId = DISPUTES_GROUP, consumerId = `payments-disputes-${process.pid}`, pollMs = 500, batch = 50, log = (m) => console.warn(m) }) {
    Object.assign(this, { service, groupId, consumerId, pollMs, batch, log });
    this.group = null;
    this.loop = createSerialPollLoop({ tick: () => this._poll(), backoff: { maxMs: DEFAULT_MAX_BACKOFF_MS }, logPrefix: '[payments] disputes', log: (m) => this.log(m) });
    this.stats = { eventsReceived: 0, eventsRejected: 0, eventsRejectedBy: {}, eventsFailed: 0, lastEventAt: null, lastFailureCode: null };
  }

  async start({ streaming }) {
    await this.stop();
    if (!streaming?.createConsumerGroup) throw Object.assign(new Error('streaming engine unavailable'), { code: 'streaming_unavailable' });
    this.group = streaming.createConsumerGroup(this.groupId, DISPUTES_TOPIC);
    this.group?.addConsumer?.(this.consumerId);
    this.loop.start(this.pollMs);
  }

  async stop() {
    await this.loop.stop();
    const g = this.group;
    this.group = null;
    g?.removeConsumer?.(this.consumerId);
  }

  async _poll() {
    if (!this.group) return 0;
    const messages = (await this.group.poll(this.consumerId, this.batch)) || [];
    for (const m of messages) { try { await this.ingest(m?.value); } catch { this.stats.eventsFailed++; } }
    return messages.length;
  }

  async ingest(raw) {
    this.stats.eventsReceived++;
    const n = normalizeDisputeEvent(parseValue(raw), { isKnownReason });
    if (!n.ok) {
      this.stats.eventsRejected++;
      this.stats.eventsRejectedBy[n.reason] = (this.stats.eventsRejectedBy[n.reason] || 0) + 1;
      return { status: 'rejected', code: n.reason };
    }
    this.stats.lastEventAt = new Date().toISOString();
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await this.service.intake(n.event); } catch (err) {
        if (attempt === 1) {
          const code = errorCode(err);
          this.stats.eventsFailed++;
          this.stats.lastFailureCode = code;
          this.log(`[payments] dispute intake failed: ${code}`);
          return { status: 'failed', code };
        }
      }
    }
    return { status: 'failed', code: 'unreachable' };
  }

  status() {
    const { running, backoffMs, lastErrorCode } = this.loop.status();
    const consumerReady = Boolean(this.group) && ('_kafkaConsumer' in (this.group || {}) ? Boolean(this.group._kafkaConsumer) : true);
    return { consuming: Boolean(this.group && running && consumerReady), consumerReady, pollBackoffMs: backoffMs, lastPollErrorCode: lastErrorCode, ...this.stats, eventsRejectedBy: { ...this.stats.eventsRejectedBy } };
  }
}
