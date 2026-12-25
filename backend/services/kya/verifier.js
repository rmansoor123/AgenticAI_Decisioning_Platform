// backend/services/kya/verifier.js — the ingress verifier (spec §5, plan K1 R2-R5, rulings 3-10, 15-16). One handle() per
// HTTP request, in this order (amended 2026-12-23): IP rate limit -> raw body rules -> structure (core parseSignedRequest)
// and window -> key lookup (proof of possession for `apply`) -> Ed25519 -> key role and status at `created` -> nonce (Redis
// SET NX) and key rate limit in one step -> window again -> key, agent and operator read again (standing, Signature-Agent) ->
// the route's action (registry / mandates). A checkout reads the standing once, inside the mandate lock, in one statement with
// the mandate.
//  * Nothing about a key is answered before its signature verified. A signature proves who signed, not who sends: anyone can
//    resend a captured request. So the key's limit is charged only once the nonce was claimed as new, and a request whose
//    nonce was not is logged with the key as a claim only (keyId; no keyRef, agent, operator or run of the key). A refusal
//    for the key's role or status comes before the nonce claim and does log keyRef and run: the holder signed it, whoever sent it.
//  * From the standing read on (the nonce is claimed by then) the agent and operator are logged, also when they are refused; for a
//    row that is missing or could not be read, the id on the key's row.
//  * `verified` needs a known success code of the route's action (whoami: its standing); an exception, an unexpected answer
//    or a missing one is dependency_unavailable.
// The verdict is the core trustResultOf(codes); the request is logged in kya_requests (codes, ids, claimed key id, nonce hash;
// never a body, principal or IP) and announced on the private kya.requests topic (ids and codes only); the wait for the log write is bounded. verifyMs covers
// everything up to the verdict; the log write and the publish are outside it. Rate-limited requests are answered 429 and
// counted, never logged (flood bound); so are applications over their own limit per IP (429) or the cap on pending operators
// (503), which the registry asks for once the application is signed, new and well formed.
// The run header (constants.js) is unsigned: it counts only with `simRunTags`, else every row that inherits no run is real.
import { performance } from 'perf_hooks';
import { parseSignedRequest, windowCodes, verifyEd25519 } from '../../agents/core/agent-identity/verify-request.js';
import { jwkThumbprint, normalizePublicJwk } from '../../agents/core/agent-identity/jwk.js';
import { keyStatusCodes } from '../../agents/core/agent-identity/key-status.js';
import { trustResultOf, normalizeCodes, classOf, isKnownCode } from '../../agents/core/agent-identity/reason-codes.js';
import { NONCE_TTL_MS } from '../../agents/core/agent-identity/signature-base.js';
import { percentiles } from '../../agents/core/account-security/stats.js';
import { operatorIdFor, keyRefFor, newRequestId, signatureAgentFor } from './ids.js';
import { requestEvent } from './events.js';
import { recordBrowse } from './browse.js';
import { rateAddress } from './rate-limit.js';
import { STORE_TIMEOUT_MS, assertTimeoutMs, withTimeout } from './timeouts.js';
import { INGRESS_BASE, SIM_RUN_HEADER, SIM_RUN_ID_RE, OPERATOR_ID_RE, AGENT_ID_RE, KEY_REF_RE, MANDATE_ID_RE, CODE_RE, errorCode } from './constants.js';

/** signer: who signs; standing: what the operator's status must allow; done: the action's success codes (one is needed for
 *  `verified`; whoami has no action of its own); rowIsAction: storing the request row is all the action does. */
export const ROUTES = Object.freeze({
  apply: { signer: 'proof', standing: null, done: ['operator_pending', 'operator_exists'] },
  register_agent: { signer: 'root', standing: 'register', done: ['agent_registered', 'agent_exists'] },
  register_key: { signer: 'root', standing: 'register', done: ['key_registered', 'key_exists'] },
  rotate_key: { signer: 'root', standing: 'manage', done: ['key_rotated'] },
  revoke_key: { signer: 'root', standing: 'manage', done: ['key_revoked_now'] },
  submit_mandate: { signer: 'agent', standing: 'agent', done: ['mandate_created', 'mandate_exists'] },
  checkout: { signer: 'agent', standing: 'agent', done: ['reservation_ok', 'reservation_existing'] },
  browse: { signer: 'agent', standing: 'agent', done: ['browse_recorded'], rowIsAction: true },
  whoami: { signer: 'agent', standing: 'agent', done: null },
  revoke_mandate: { signer: 'principal', standing: null, done: ['mandate_revoked_now', 'mandate_already_revoked'] }
});
const PARAM_RE = { operatorId: OPERATOR_ID_RE, agentId: AGENT_ID_RE, keyRef: KEY_REF_RE, mandateId: MANDATE_ID_RE };
const HTTP = { verified: 200, unverified: 403, invalid: 401 };
/** Refused for the load they would cause, so not logged either (flood bound): answered, and counted by code. */
const UNLOGGED = { application_rate_limited: 429, applications_full: 503 };
const LATENCY_WINDOW = 2000;
const fault = (code) => Object.assign(new Error(code), { code });

const isEmptyObject = (o) => o !== null && typeof o === 'object' && Object.getPrototypeOf(o) === Object.prototype && Reflect.ownKeys(o).length === 0;

/** The received bytes: a Buffer, null for a request without a body, undefined when the bytes cannot be known (another parser
 *  read them, or they were changed on the way) — that must never read as "no body". Express leaves `{}` where nothing was sent. */
function receivedBody({ headers, body }) {
  const length = headers?.['content-length'];
  if (Buffer.isBuffer(body)) {
    const encoding = headers?.['content-encoding'];
    const asSent = (encoding === undefined || String(encoding).toLowerCase() === 'identity') && (length === undefined || Number(length) === body.length);
    return asSent ? body : undefined;
  }
  const declaresNone = headers && headers['transfer-encoding'] === undefined && (length === undefined || /^0+$/.test(length));
  return declaresNone && (body === undefined || body === null || isEmptyObject(body)) ? null : undefined;
}

/** The JSON object these bytes hold, or null. Bytes that are not UTF-8 are refused, not replaced. */
function parseJson(body) {
  try {
    const v = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body));
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

export class KyaVerifier {
  constructor({ stores, hasher, nonceStore, rateLimiter, registry, mandates, checkoutRead, publisher = null, origin, simRunTags = false, clock = Date.now, logTimeoutMs = STORE_TIMEOUT_MS, log = (m) => console.warn(m) }) {
    Object.assign(this, { stores, hasher, nonceStore, rateLimiter, registry, mandates, checkoutRead, publisher, origin, simRunTags: simRunTags === true, clock, log, logTimeoutMs: assertTimeoutMs(logTimeoutMs) });
    this.stats = { handled: 0, verified: 0, unverified: 0, invalid: 0, rateLimited: 0, logFailed: 0, lastFailureCode: null, codes: {} };
    this.latency = [];
    this.logged = new Set();
  }

  async handle({ route, params = {}, request }) {
    if (!Object.hasOwn(ROUTES, route)) throw fault('route_unknown');
    const spec = ROUTES[route];
    const t0 = performance.now();
    const nowMs = this.clock();
    if (!Number.isFinite(nowMs)) throw fault('clock_invalid');
    const address = rateAddress(request.remoteAddress);
    if (!(await this._within('ip', 'ip', address))) return this._unlogged(429, 'rate_limited');
    const requestId = newRequestId();
    const runHeader = request.headers?.[SIM_RUN_HEADER];
    const headerRun = this.simRunTags && typeof runHeader === 'string' && SIM_RUN_ID_RE.test(runHeader) ? runHeader : null;
    const ctx = {
      route, requestId, address, headerRun, codes: [], acted: false, limited: false, parsed: null, key: null, keyRef: null, operator: null, agent: null, signer: null,
      ref: null, mandateId: null, reservationId: null, pageIds: null, promoKey: null, amountCents: null, currency: null, runId: headerRun, simulated: headerRun !== null
    };
    try {
      const body = receivedBody(request);
      if (body === undefined) ctx.codes.push('body_invalid');
      else if (Object.entries(params).some(([k, v]) => Object.hasOwn(PARAM_RE, k) && !(typeof v === 'string' && PARAM_RE[k].test(v)))) ctx.codes.push('target_uri_invalid');
      else if (spec.signer === 'principal') await this._principal(ctx, spec, params, body);
      else await this._signed(ctx, spec, params, request, body, nowMs);
      if (ctx.limited) return this._unlogged(429, 'rate_limited');
      const refused = Object.keys(UNLOGGED).find(c => ctx.codes.includes(c));
      if (refused) { this.stats.codes[refused] = (this.stats.codes[refused] || 0) + 1; return this._unlogged(UNLOGGED[refused], refused); }
      if (trustResultOf(ctx.codes) === 'verified' && !ctx.acted) throw fault('verdict_incomplete');
    } catch (err) {
      ctx.codes = [...ctx.codes.filter(isKnownCode), 'dependency_unavailable'];
      this._failed(err);
    }
    let codes = normalizeCodes(ctx.codes);
    let verdict = trustResultOf(codes);
    const verifyMs = Math.round((performance.now() - t0) * 1000) / 1000;
    const row = {
      requestId, ts: new Date(nowMs).toISOString(), route, verdict, codes, keyId: ctx.parsed?.keyid ?? null, keyRef: ctx.keyRef,
      nonceHash: ctx.parsed ? this._nonceHash(ctx.parsed) : null, created: ctx.parsed?.created ?? null, expires: ctx.parsed?.expires ?? null,
      components: ctx.parsed?.components ?? null, operatorId: ctx.operator?.operatorId ?? ctx.signer?.operatorId ?? null, agentId: ctx.agent?.agentId ?? ctx.signer?.agentId ?? null, mandateId: ctx.mandateId, reservationId: ctx.reservationId,
      ref: ctx.ref, pageIds: ctx.pageIds ?? undefined, promoKey: ctx.promoKey ?? undefined, httpStatus: HTTP[verdict], verifyMs, runId: ctx.runId, simulated: ctx.simulated
    };
    // Only the wait is bounded: a write that is still running may be stored after it was counted as failed.
    try { await withTimeout(this.stores.requests.put({ ...row, totalMs: Math.round((performance.now() - t0) * 1000) / 1000 }), this.logTimeoutMs, 'kya_log_timeout'); } catch (err) {
      this.stats.logFailed++; this._failed(err);
      if (spec.rowIsAction && verdict === 'verified') {
        codes = ['dependency_unavailable']; verdict = trustResultOf(codes); ctx.ref = null;
        Object.assign(row, { codes, verdict });   // for the event
      }
    }
    this._count(verdict, codes, verifyMs);
    try { this.publisher?.publishRequest(requestEvent(row, { amountCents: ctx.amountCents ?? undefined, currency: ctx.currency ?? undefined })); } catch (err) { this._failed(err); }
    return { http: HTTP[verdict], verdict, codes, requestId, ref: ctx.ref };
  }

  async _within(limit, kind, value) { return (await this.rateLimiter.hit(limit, this.hasher.hash(kind, value)))?.allowed === true; }
  _unlogged(http, code) {
    if (http === 429) this.stats.rateLimited++;
    return { http, verdict: 'unverified', codes: [code], requestId: null, ref: null };
  }
  _nonceHash(parsed) { return this.hasher.hash('nonce', `${parsed.keyid}:${parsed.nonce}`); }
  /** From here on the request belongs to this entity's run, whatever the run header says. */
  _tag(ctx, row) { ctx.runId = row.runId ?? null; ctx.simulated = row.simulated === true; }

  async _signed(ctx, spec, params, request, body, nowMs) {
    const no = (...codes) => { ctx.codes.push(...codes); };
    const url = request.originalUrl;
    if (typeof url !== 'string' || !url.startsWith(`${INGRESS_BASE}/`) || url.length > 512 || url.includes('#')) return no('target_uri_invalid');
    const { codes, parsed } = parseSignedRequest({ method: request.method, targetUri: `${this.origin}${url}`, headers: request.headers, rawHeaders: request.rawHeaders, body });
    if (codes.length) return no(...codes);
    ctx.parsed = parsed;
    const early = windowCodes(parsed, Math.floor(nowMs / 1000));
    if (early.length) return no(...early);
    const json = body?.length ? parseJson(body) : null;

    let key;
    if (spec.signer === 'proof') {
      let jwk = null;
      try { jwk = normalizePublicJwk(json?.rootKey); } catch { /* answered below */ }
      if (!jwk) return no('body_invalid');
      if (jwkThumbprint(jwk) !== parsed.keyid) return no('keyid_mismatch');
      key = { publicJwk: jwk, keyRef: keyRefFor(parsed.keyid) };
    } else {
      key = await this.stores.keys.get(parsed.keyid);
      if (!key) return no('unknown_key');
    }
    if (!verifyEd25519({ base: parsed.base, signature: parsed.signature, publicJwk: key.publicJwk })) return no('signature_invalid');

    // The key's holder signed this, so its role and status may be answered; whether the holder also sent it, only the nonce tells.
    const own = () => { ctx.keyRef = key.keyRef ?? null; if (spec.signer !== 'proof') this._tag(ctx, key); };
    if (spec.signer !== 'proof') {
      ctx.key = key;
      const ks = this._keyCodes(key, spec, parsed);
      if (ks.length) { own(); return no(...ks); }
    }
    const counter = this.rateLimiter.counterFor('key', this.hasher.hash('key', parsed.keyid));
    const claim = await this.nonceStore.claim(this._nonceHash(parsed), NONCE_TTL_MS, counter);
    if (claim === 'seen') return no('replay');
    if (claim !== 'claimed') return no('replay_check_unavailable');
    own();
    // A store that does not count (memory) leaves `count` unset.
    const within = counter.count === undefined ? await this._within('key', 'key', parsed.keyid) : this.rateLimiter.countedHit(counter).allowed === true;
    if (!within) { ctx.limited = true; return undefined; }
    // Again after the claim: a copy that waited longer than the nonce is remembered would otherwise be a second first sight.
    const late = windowCodes(parsed, Math.floor(this.clock() / 1000));
    if (late.length) return no(...late);
    if (body?.length && !json) return no('body_invalid');
    if (spec.signer !== 'proof') ctx.signer = { agentId: key.agentId, operatorId: key.operatorId };
    if (ctx.route === 'checkout') return this._settle(ctx, spec, await this._dispatch(ctx, spec, params, json));   // reads its standing in the lock
    ctx.codes.push(...(spec.signer === 'proof' ? await this._applicant(ctx, parsed) : await this._standing(ctx, spec, params, parsed)));
    if (trustResultOf(ctx.codes) !== 'verified') return undefined;
    return this._settle(ctx, spec, await this._dispatch(ctx, spec, params, json));
  }

  _keyCodes(key, spec, parsed) {
    if (!key) return ['unknown_key'];
    if (key.role !== (spec.signer === 'root' ? 'operator_root' : 'agent')) return ['key_role_mismatch'];
    return keyStatusCodes(key, { createdMs: parsed.created * 1000 });
  }

  /** The key, its agent and its operator as they are now: `rows` when a checkout read them with its mandate, else one parallel
   *  read (so no answer is older than the others). */
  async _standing(ctx, spec, params, parsed, rows = null) {
    const byAgent = spec.signer === 'agent';
    const [key, agent, op] = rows ? [rows.key, rows.agent, rows.operator] : await Promise.all([
      this.stores.keys.get(parsed.keyid), byAgent && ctx.key.agentId ? this.stores.agents.get(ctx.key.agentId) : null, this.stores.operators.get(ctx.key.operatorId)
    ]);
    if (byAgent) ctx.agent = agent;   // before any check: a refused request is logged with them too
    ctx.operator = op;
    const ks = this._keyCodes(key, spec, parsed);
    if (ks.length) return ks;
    if (byAgent) {
      if (!agent) return ['agent_not_active'];
      if (agent.status !== 'active') return ['agent_not_active'];
      if (agent.operatorId !== key.operatorId) return ['agent_mismatch'];
    }
    if (!op) return ['operator_not_active'];
    const codes = [];
    if (parsed.signatureAgent !== signatureAgentFor(this.origin, op.operatorId)) codes.push('signature_agent_mismatch');
    if (spec.signer === 'root' && params.operatorId !== op.operatorId) codes.push('operator_mismatch');
    if (op.status === 'suspended') codes.push('operator_suspended');
    else if (op.status === 'restricted') codes.push(spec.standing === 'register' ? 'operator_restricted_route' : 'operator_restricted');
    else if (op.status !== 'active') codes.push('operator_not_active');
    return codes;
  }

  /** An applicant is usually unknown. One that applied before must not be answered `operator_exists` (verified) with a root
   *  key that may no longer sign, or while suspended; a pending root key or operator is what an application leaves behind. */
  async _applicant(ctx, parsed) {
    const operatorId = operatorIdFor(parsed.keyid);
    if (parsed.signatureAgent !== signatureAgentFor(this.origin, operatorId)) return ['signature_agent_mismatch'];
    const [key, op] = await Promise.all([this.stores.keys.get(parsed.keyid), this.stores.operators.get(operatorId)]);
    if (op) { ctx.operator = op; this._tag(ctx, op); }
    if (key && key.status !== 'pending') {
      const ks = keyStatusCodes(key, { createdMs: parsed.created * 1000 });
      if (ks.length) return ks;
    }
    return op?.status === 'suspended' ? ['operator_suspended'] : [];
  }

  /** Takes over an action's answer. Without a list of known codes, or with only info codes that do not say it was done, it is
   *  a fault: an empty list would read as verified. */
  _settle(ctx, spec, r) {
    const codes = r?.codes;
    if (!Array.isArray(codes) || (trustResultOf(codes) === 'verified' && spec.done && !codes.some(c => spec.done.includes(c)))) throw fault('action_result_invalid');
    ctx.codes.push(...codes);
    ctx.acted = true;
    ctx.ref = r.ref ?? null;
    if (r.mandateId) ctx.mandateId = r.mandateId;
    if (r.reservationId) ctx.reservationId = r.reservationId;
    if (r.pageIds) ctx.pageIds = r.pageIds;   // on the row only: requestEvent does not list them
    if (r.promoKey) ctx.promoKey = r.promoKey;   // likewise
    if (Number.isSafeInteger(r.amountCents)) ctx.amountCents = r.amountCents;
    if (typeof r.currency === 'string') ctx.currency = r.currency;
  }

  async _dispatch(ctx, spec, params, json) {
    switch (ctx.route) {
      case 'apply': {
        const r = await this.registry.applyOperator({ body: json, runId: ctx.headerRun, simulated: ctx.headerRun !== null, admit: () => this._within('apply', 'ip', ctx.address) });
        const op = r?.ref ? await this.stores.operators.get(r.ref) : null;
        if (op) { ctx.operator = op; this._tag(ctx, op); }
        return r;
      }
      case 'register_agent': return this.registry.registerAgent({ operator: ctx.operator, body: json });
      case 'register_key': return this.registry.registerKey({ operator: ctx.operator, agentId: params.agentId, body: json });
      case 'rotate_key': return this.registry.rotateKey({ operator: ctx.operator, keyRef: params.keyRef, body: json });
      case 'revoke_key': return this.registry.revokeKeyByOperator({ operator: ctx.operator, keyRef: params.keyRef, body: json });
      case 'submit_mandate': { const r = await this.mandates.submit({ agent: ctx.agent, body: json }); return { ...r, mandateId: r?.ref }; }
      case 'checkout': return this.mandates.reserve({
        agent: { agentId: ctx.key.agentId, operatorId: ctx.key.operatorId }, body: json, requestId: ctx.requestId,
        read: (mandateId) => this.checkoutRead({ keyId: ctx.parsed.keyid, agentId: ctx.key.agentId, operatorId: ctx.key.operatorId, mandateId }),
        recheck: (rows) => this._recheck(ctx, spec, params, ctx.parsed, rows)
      });
      case 'browse': return recordBrowse({ agent: ctx.agent, body: json });
      case 'whoami': return { codes: [], ref: ctx.agent.agentId };
      default: throw fault('route_unknown');
    }
  }

  /** A checkout's standing, for `reserve` inside the mandate lock (a checkout can wait there): refusal codes only, info codes
   *  go straight to the verdict. Store reads only: calling MandateService here would wait for its own lock forever. */
  async _recheck(ctx, spec, params, parsed, rows) {
    const codes = await this._standing(ctx, spec, params, parsed, rows);
    const isInfo = (c) => classOf(c) === 'info';
    ctx.codes.push(...codes.filter(isInfo));
    return codes.filter(c => !isInfo(c));
  }

  /** The principal's own signature authenticates (no agent signature). `m` comes back only for the mandate's owner. */
  async _principal(ctx, spec, params, body) {
    const json = body?.length ? parseJson(body) : null;
    if (!json) { ctx.codes.push('body_invalid'); return; }
    const r = await this.mandates.revokeByPrincipal({ mandateId: params.mandateId, body: json });
    this._settle(ctx, spec, r);
    if (r.m) { ctx.mandateId = r.m.mandateId; this._tag(ctx, r.m); ctx.agent = { agentId: r.m.agentId }; ctx.operator = { operatorId: r.m.operatorId }; }
  }

  /** Codes only, each logged once: an error's message may carry a value. */
  _failed(err) {
    const raw = errorCode(err);
    const code = CODE_RE.test(raw) ? raw : 'error';
    this.stats.lastFailureCode = code;
    if (this.logged.has(code)) return;
    this.logged.add(code);
    try { this.log(`[kya] verifier dependency failed: code=${code}`); } catch { /* logging never changes a verdict */ }
  }
  _count(verdict, codes, ms) {
    this.stats.handled++;
    this.stats[verdict]++;
    for (const c of codes) this.stats.codes[c] = (this.stats.codes[c] || 0) + 1;
    this.latency.push(ms);
    if (this.latency.length > LATENCY_WINDOW) this.latency.splice(0, this.latency.length - LATENCY_WINDOW);
  }
  status() { return { ...this.stats, simRunTags: this.simRunTags, codes: { ...this.stats.codes }, verifyMs: percentiles(this.latency) }; }
}
