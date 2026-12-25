// backend/services/kya/analyst-api.js — analyst-only KYA actions (plan K1 R5, ruling 11): every route needs the admin token
// (authorisation) AND X-Safety-Reviewer-Token (identity, phase e requireReviewer -> req.reviewer), the ATO-3 / P3 pattern.
// Bodies are strict ({ reasonCode } only: a reviewer named in the body is an unknown key, 400), so the acting reviewer is
// always the token's. Errors are codes. One audit entry per call is written by the registry service. Nothing here runs
// automatically. Different reviewers means different reviewer ids: one person who holds two tokens cannot be told apart here (ruling U31), so
// each person gets one token.
import express from 'express';
import { requireSafetyAdmin } from '../trust-safety/api/admin-auth.js';
import { requireReviewer } from '../trust-safety/api/reviewer-auth.js';
import { OPERATOR_ID_RE, KEY_REF_RE } from './constants.js';
import { LIABILITY_ID_RE } from './k4-tables.js';
import { liabilityOf } from './liability/views.js';
import { BadRequest, servicesOf, createAnswers, undecodablePath } from './api-answers.js';

function reasonCodeOf(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.reasonCode !== 'string') throw new BadRequest('invalid_request');
  return body.reasonCode;
}

/** Exactly the fields of `shape`, each accepted by its test (plan K4 Task 4). An amount to recover, or a reviewer, is never one of them. */
function fieldsOf(body, shape) {
  const names = Object.keys(shape);
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== names.length || !names.every(k => Object.hasOwn(body, k) && shape[k](body[k]))) throw new BadRequest('invalid_request');
  return Object.fromEntries(names.map(k => [k, body[k]]));
}
const isVersion = (v) => Number.isSafeInteger(v) && v >= 1;
const isString = (v) => typeof v === 'string' && v.length > 0 && v.length <= 64;
const isNumber = (v) => typeof v === 'number';

export function createKyaAnalystRouter({ getRuntime, getReviewerStore, adminWrite = requireSafetyAdmin(), log = undefined }) {
  const router = express.Router();
  const { fail } = createAnswers({ log });
  const getStore = () => { try { return getReviewerStore?.() ?? null; } catch { return null; } };   // null: 503, no reviewer can be named
  /** POST `path` with one id (`name`, matching `re`): `read` gives the body's fields, `run` acts with them, the id and the reviewer. */
  const post = (path, name, re, read, run) => router.post(path, adminWrite, requireReviewer({ getStore }), async (req, res) => {
    try {
      const id = req.params[name];
      if (typeof id !== 'string' || !re.test(id)) throw new BadRequest('invalid_id');
      res.json({ success: true, data: await run({ ...read(req.body), [name]: id, reviewer: req.reviewer }) });
    } catch (err) { fail(res, err); }
  });
  /** `run` calls the registry, `view` lists the fields of its answer. */
  const act = (path, name, re, run, view) => post(path, name, re, (body) => ({ reasonCode: reasonCodeOf(body) }), async (args) => view(await run(servicesOf(getRuntime).registry, args)));
  const operator = (action, run) => act(`/operators/:operatorId/${action}`, 'operatorId', OPERATOR_ID_RE, run, (r) => ({ status: r.status, pendingSecondReview: r.pendingSecondReview === true }));
  operator('activate', (registry, args) => registry.activateOperator(args));
  operator('restrict', (registry, args) => registry.restrictOperator(args));
  operator('suspend', (registry, args) => registry.suspendOperator(args));
  operator('reinstate', (registry, args) => registry.reinstateOperator(args));
  act('/keys/:keyRef/revoke', 'keyRef', KEY_REF_RE, (registry, args) => registry.revokeKeyByPlatform(args), (r) => ({ status: r.status }));

  // K4: the liability cases and the operators' reserves
  const liability = (path, name, re, shape, run, view) => post(path, name, re, (body) => fieldsOf(body, shape), async (args) => view(await run(liabilityOf(getRuntime).service, args)));
  const onCase = (action, shape, run, view) => liability(`/liability/:liabilityId/${action}`, 'liabilityId', LIABILITY_ID_RE, { version: isVersion, ...shape }, run, view);
  onCase('confirm', { party: isString, reasonCode: isString }, (s, args) => s.confirm(args), (r) => ({ status: r.status, pendingSecondReview: r.pendingSecondReview === true, version: r.version }));
  onCase('recover', {}, (s, args) => s.recover(args), (r) => ({ status: r.status, version: r.version, amountCents: r.amountCents }));
  onCase('reverse', { reasonCode: isString }, (s, args) => s.reverse(args), (r) => ({ status: r.status, version: r.version }));
  onCase('reopen', { reasonCode: isString }, (s, args) => s.reopen(args), (r) => ({ status: r.status, version: r.version }));
  liability('/operators/:operatorId/reserve-deposits', 'operatorId', OPERATOR_ID_RE, { amountUsd: isNumber, depositRef: isString }, (s, args) => s.deposit(args), (r) => ({ status: r.status, balanceCents: r.balanceCents }));

  router.use(undecodablePath(fail));
  return router;
}
