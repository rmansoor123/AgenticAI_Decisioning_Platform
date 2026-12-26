// plan K1 Task 13 (R12, ruling 23): pure UI helpers; static checks on the KYA pages (React children only, requests through
// kyaApi, no page padding, the reviewer token only as a header, reasons pinned to the backend list).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { KYA_POLICY_IDS } from '../policies/kya-pack.js';
import { STATUS_CLASS, VERDICT_CLASS, ANALYST_REASONS as UI_REASONS, ACTIONS_FOR, CODE_TEXT, fmtCents, spentRatio, codesText, errorText, needsConfirm, actionResultText, actionErrorNote, scopeText, PAGE_SIZE, pageInfo, CONFIRM_TEXT, operatorsPath, emptyRequestsText, keyBadge, headroomText, hijackText, outcomeText, verificationsPath, DECISION_TEXT, HIJACK_NOTE, SHADOW_NOTE, KYA_POLICIES, policyModeNote } from '../../../../src/components/kya/kyaFormat.js';
import { ANALYST_REASONS, OPERATOR_STATUSES } from '../constants.js';
import { KYA_CODES } from '../public-codes.js';
import { SIGNAL_TEXT } from '../../../../src/components/kya/kyaCodes.js';
import { HIJACK_SIGNALS } from '../../../agents/core/agent-identity/hijack-signals.js';
import { MANDATE_VIEW_STATUSES } from '../views.js';
import { KEY_STATUSES } from '../../../agents/core/agent-identity/key-status.js';

const read = (rel) => readFileSync(new URL(`../../../../src/${rel}`, import.meta.url), 'utf8');
const FILES = ['components/kya/kyaApi.js', 'components/kya/useKyaLoad.js', 'components/kya/KyaLoadError.jsx', 'components/kya/KyaActionNote.jsx', 'components/kya/KyaReviewerBar.jsx', 'components/kya/KyaStatusCard.jsx', 'components/kya/AnalystActionForm.jsx', 'components/kya/KyaRequestsCard.jsx', 'components/kya/KyaPager.jsx', 'components/kya/kyaActions.js', 'pages/kya/KyaOverview.jsx', 'pages/kya/KyaOperators.jsx', 'pages/kya/KyaAgents.jsx', 'pages/kya/KyaMandates.jsx',
  'components/kya/VerificationTiles.jsx', 'components/kya/VerificationsTable.jsx', 'components/kya/VerificationDetail.jsx', 'pages/kya/KyaVerifications.jsx',
  'components/kya/detectorFormat.js', 'components/kya/KyaStat.jsx', 'components/kya/DetectorStatus.jsx', 'components/kya/DetectorFigures.jsx', 'components/kya/HijackComparison.jsx', 'components/kya/AgentChecks.jsx'];

describe('KYA UI helpers', () => {
  it('colour every operator, key and mandate status and every verdict', () => {
    for (const s of [...OPERATOR_STATUSES, ...KEY_STATUSES, ...MANDATE_VIEW_STATUSES]) expect(STATUS_CLASS[s], s).toBeTruthy();
    expect(STATUS_CLASS.expired).not.toBe(STATUS_CLASS.revoked);
    expect(Object.keys(VERDICT_CLASS)).toEqual(['verified', 'unverified', 'invalid']);
  });
  it('the reasons are the backend list; actions follow the allowed transitions', () => {
    expect(UI_REASONS).toEqual(ANALYST_REASONS);
    expect(ACTIONS_FOR).toEqual({ pending: ['activate', 'suspend'], active: ['restrict', 'suspend'], restricted: ['reinstate', 'suspend'], suspended: ['reinstate'] });
  });
  it('formats cents, spend and codes; maps API error codes to sentences', () => {
    expect(fmtCents(123456, 'USD')).toBe('1,234.56 USD');
    expect(fmtCents(null, 'USD')).toBe('—');
    expect(spentRatio(990, 1000)).toBe(0.99);
    expect(spentRatio(5, 0)).toBe(0);
    expect(codesText(['replay', 'key_revoked'])).toBe('replay, key_revoked');
    expect(codesText([])).toBe('—');
    expect(errorText({ message: 'second_reviewer_required' })).toMatch(/different reviewer/);
    expect(errorText({ reviewerRequired: true })).toMatch(/reviewer token/);
    expect(errorText({ migrationRequired: true })).toMatch(/migration 030/);
  });
  it('says each failure in a sentence; an unknown code is shown as it is', () => {
    expect(CODE_TEXT.overview_unavailable).toBe('temporarily unavailable, try again in 15 seconds');
    expect(errorText({ message: 'root_key_revoked', status: 409 })).toMatch(/root key.*revoked/i);
    expect(errorText({ message: 'admin token required: this view exposes private messages', status: 401, adminRequired: true })).toMatch(/admin token is missing or was rejected/);
    expect(errorText({ message: 'SAFETY_ADMIN_TOKEN is not configured; this view needs the admin token', status: 503, adminRequired: true })).toMatch(/not configured/);
    expect(errorText({ message: 'config_invalid:origin', status: 503 })).toMatch(/KYA is off.*\(config_invalid:origin\)/);
    expect(errorText({ message: 'Could not reach the server' })).toBe('Could not reach the server');
    expect(errorText({ message: 'brand_new_code' })).toBe('brand_new_code');
    expect(errorText({ message: 'constructor' })).toBe('constructor');
    for (const off of ['hash_key_missing', 'hash_key_invalid', 'core_off', 'disabled_by_env', 'not_started', 'stopped', 'kya_unavailable', 'db_probe_failed', 'start_failed', 'config_invalid']) {
      expect(KYA_CODES).toContain(off);
      expect(errorText({ message: off, status: 503 }), off).toMatch(/^KYA is off/);
    }
  });
  it('confirms only suspend and revoke; reports the server result; names both mandate scope lists', () => {
    expect(['activate', 'restrict', 'suspend', 'reinstate', 'revoke'].filter(needsConfirm)).toEqual(['suspend', 'revoke']);
    expect(actionResultText('activate', { status: 'pending', pendingSecondReview: true })).toMatch(/second, different reviewer/);
    expect(actionResultText('restrict', { status: 'restricted', pendingSecondReview: false })).toBe('Done: status is now restricted.');
    expect(scopeText({ categories: ['books', 'toys'], counterpartyCount: 2 })).toBe('categories: books, toys · 2 counterparties');
    expect(scopeText({ categories: [], counterpartyCount: 1 })).toBe('1 counterparty');
    expect(scopeText({ categories: [], counterpartyCount: 0 })).toBe('not limited by a list');
  });
  it('a refused action failed; one without an answer is only unconfirmed', () => {
    expect(actionErrorNote('Suspend', { message: 'transition_not_allowed', status: 409 })).toBe('Suspend failed. Not allowed from the operator\'s current status.');
    expect(actionErrorNote('Revoke key', { message: 'Could not reach the server', status: 0 })).toBe('Revoke key was not confirmed: check the current status. Could not reach the server');
  });
  it('pages through the API offset, never past what it accepts', () => {
    expect(PAGE_SIZE).toBe(50);
    expect(pageInfo({ offset: 0, shown: 50, total: 120 })).toEqual({ text: '1–50 of 120', prev: null, next: 50 });
    expect(pageInfo({ offset: 100, shown: 20, total: 120 })).toEqual({ text: '101–120 of 120', prev: 50, next: null });
    expect(pageInfo({ offset: 50, shown: 0, total: 50 })).toEqual({ text: 'none of 50 on this page', prev: 0, next: null });
    expect(pageInfo({ offset: 10000, shown: 50, total: 20000 }).next).toBeNull();
    // the page is loading or failed: it names the page and claims no rows; both ways out stay open
    expect(pageInfo({ offset: 50, shown: undefined, total: 130 })).toEqual({ text: 'page 2 of 3', prev: 0, next: 100 });
  });
  it('the root key confirmation says what a revocation does not stop', () => {
    expect(CONFIRM_TEXT.revokeRoot).toMatch(/agent keys keep working/);
    expect(CONFIRM_TEXT.revokeRoot).toMatch(/stolen root key/);
    expect(CONFIRM_TEXT.revokeRoot).toMatch(/[Ss]uspend the operator to stop them/);
  });
  it('reads the pending operators from the queue (longest wait first), the others by page', () => {
    expect(operatorsPath('pending', 0)).toBe('/kyb-queue');
    expect(operatorsPath('active', 50)).toBe('/operators?limit=50&offset=50&status=active');
    expect(operatorsPath('all', 0)).toBe('/operators?limit=50&offset=0');
  });
  it('names the verdict filter in the empty text; an expired key is never green; a 403 is a sentence', () => {
    expect(emptyRequestsText('all')).toBe('No signed requests in this window.');
    expect(emptyRequestsText('invalid')).toBe('No invalid signed requests in this window.');
    expect(keyBadge({ status: 'active', expired: false })).toEqual({ className: STATUS_CLASS.active, note: '' });
    expect(keyBadge({ status: 'active', expired: true })).toEqual({ className: STATUS_CLASS.expired, note: 'expired' });
    expect(errorText({ message: 'Forbidden', status: 403 })).toBe('The server refused this request: it is not allowed from here (403).');
  });
  it('a missing migration 031 is named, and is not migration 030', () => {
    expect(errorText({ message: 'migration_031_missing', migrationRequired: true, status: 503 })).toMatch(/migration 031/);
    expect(errorText({ message: 'migration_030_missing', migrationRequired: true, status: 503 })).toMatch(/migration 030/);
    expect(errorText({ message: 'verification_not_found', status: 404 })).toBe('Verification not found.');
  });
  it('a verification in words: a check that did not run or was incomplete never reads as clear', () => {
    const v = (over, result = 'verified') => ({ result, hijack: { level: 0, signals: [], degraded: false, ...over } });
    expect(hijackText(v())).toBe('0 (no signal found)');
    expect(hijackText(v({ degraded: true }))).toBe('0 (no signal found) · check incomplete');
    expect(hijackText(v({ level: 3, signals: ['page_injection', 'page_counterparty_match'] }))).toBe('3 (page_injection, page_counterparty_match)');
    expect([hijackText(v({}, 'invalid')), hijackText({ result: 'verified', hijack: null })]).toEqual(['not checked', 'not checked']);
    expect([headroomText(0.256), headroomText(0), headroomText(null)]).toEqual(['26 %', '0 %', '—']);
    expect([outcomeText({ outcome: 'settled' }), outcomeText({ outcome: null, reservationId: 'KRS-A' }), outcomeText({ outcome: null, reservationId: null })]).toEqual(['settled', 'open', '—']);
    expect(Object.keys(DECISION_TEXT)).toEqual(['submit', 'refuse', 'confirm', 'duplicate']);
  });
  it('every hijack signal has a sentence, and no other', () => {
    expect(Object.keys(SIGNAL_TEXT)).toEqual([...HIJACK_SIGNALS]);
    for (const t of Object.values(SIGNAL_TEXT)) expect(t).toMatch(/^[A-Z].{30,}\.$/);
  });
  it('the policy note follows the modes the server gives; without all four it claims nothing', () => {
    expect([...KYA_POLICIES].sort()).toEqual(Object.values(KYA_POLICY_IDS).sort());
    const list = (over = {}) => [{ policyId: 'TS-PAY-3DS', mode: 'block' }, ...KYA_POLICIES.map(policyId => ({ policyId, mode: over[policyId] ?? 'shadow' }))];
    expect(policyModeNote(list())).toBe(SHADOW_NOTE);
    const mixed = policyModeNote(list({ 'TS-KYA-REFUSE': 'block' }));
    expect(mixed).toMatch(/^Not all of the KYA policies only record/);
    expect(mixed).toContain('TS-KYA-REFUSE is set to block');
    expect(mixed).toContain('TS-KYA-STEPUP is set to shadow');
    expect(policyModeNote(list({ 'TS-KYA-REVIEW': 'escalate' }))).toMatch(/^Not all/);
    for (const mode of ['draft', 'retired', 'flag']) {   // these do not act on a checkout
      const quiet = policyModeNote(list({ 'TS-KYA-REVIEW': mode }));
      expect(quiet, mode).toMatch(/^None of the KYA policies is set to act on a checkout/);
      expect(quiet, mode).toContain(`TS-KYA-REVIEW is set to ${mode}`);
    }
    for (const unknown of [null, undefined, {}, [], list().slice(0, -1), list().map(({ policyId }) => ({ policyId })), list({ 'TS-KYA-REFUSE': 'new_mode' })]) expect(policyModeNote(unknown)).toMatch(/modes of the four KYA policies are not known/);
  });
  it('says what the evaluation found, and that the policies only record', () => {
    expect(HIJACK_NOTE).toBe('The earlier detector kya-hijack-v2 found 0 of 24 simulated hijacks in its held-out test. A clear result here is not proof of safety.');
    expect(SHADOW_NOTE).toMatch(/four KYA policies only record/);
  });
  it('builds only the documented query', () => {
    expect(verificationsPath({ hours: 24, result: 'all', minLevel: 0, cursor: null })).toBe('/verifications?hours=24&limit=50');
    expect(verificationsPath({ hours: 6, result: 'invalid', minLevel: 2, cursor: '2026-12-24T12:00:00.000Z_KVR-A' })).toBe('/verifications?hours=6&limit=50&result=invalid&minLevel=2&cursor=2026-12-24T12%3A00%3A00.000Z_KVR-A');
  });
  it('pages: React children only, requests through kyaApi, no page padding, tokens only via the helpers', () => {
    for (const f of FILES) {
      const s = read(f);
      expect(s, f).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
      if (f.startsWith('pages/')) { expect(s, f).not.toMatch(/fetch\(/); expect(s, f).not.toMatch(/className="[^"]*\bp-6\b/); }
      expect(s, f).not.toMatch(/localStorage|window\.confirm|console\./);
    }
    expect(read('components/kya/kyaApi.js')).toMatch(/reviewerHeaders\(\)/);
    expect(read('App.jsx')).toMatch(/path="\/kya\/mandates"/);
    for (const href of ['/kya/operators', '/kya/agents', '/kya/mandates', '/kya/verifications']) expect(read('components/Layout.jsx')).toContain(`href: '${href}' }`);
    expect(read('components/Layout.jsx')).toMatch(/KYA Mandates', href: '\/kya\/mandates' \},\s*\{ name: 'KYA Verifications'/);
    expect(read('App.jsx')).toContain('<Route path="/kya/verifications" element={<KyaVerifications />} />');
    expect(read('components/Layout.jsx')).toMatch(/\{ name: 'KYA Overview', href: '\/kya' \}/);
  });
});
