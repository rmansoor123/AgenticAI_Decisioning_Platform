// backend/services/kya/analyst-api.js — analyst-only KYA actions (plan K1 R5, ruling 11): every route needs the admin token
// (authorisation) AND X-Safety-Reviewer-Token (identity, phase e requireReviewer -> req.reviewer), the ATO-3 / P3 pattern.
// Bodies are strict ({ reasonCode } only: a reviewer named in the body is an unknown key, 400), so the acting reviewer is
// always the token's. Errors are codes. One audit entry per call is written by the registry service. Nothing here runs
// automatically.
import express from 'express';
import { requireSafetyAdmin } from '../trust-safety/api/admin-auth.js';
import { requireReviewer } from '../trust-safety/api/reviewer-auth.js';
import { OPERATOR_ID_RE, KEY_REF_RE } from './constants.js';
import { BadRequest, servicesOf, createAnswers, undecodablePath } from './api-answers.js';

function reasonCodeOf(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.reasonCode !== 'string') throw new BadRequest('invalid_request');
  return body.reasonCode;
}

export function createKyaAnalystRouter({ getRuntime, getReviewerStore, adminWrite = requireSafetyAdmin(), log = undefined }) {
  const router = express.Router();
  const { fail } = createAnswers({ log });
  const getStore = () => { try { return getReviewerStore?.() ?? null; } catch { return null; } };   // null: 503, no reviewer can be named
  /** POST `path` with one id (`name`, matching `re`): `run` calls the registry, `view` lists the fields of its answer. */
  const act = (path, name, re, run, view) => router.post(path, adminWrite, requireReviewer({ getStore }), async (req, res) => {
    try {
      const id = req.params[name];
      if (typeof id !== 'string' || !re.test(id)) throw new BadRequest('invalid_id');
      const reasonCode = reasonCodeOf(req.body);
      const { registry } = servicesOf(getRuntime);
      res.json({ success: true, data: view(await run(registry, { [name]: id, reasonCode, reviewer: req.reviewer })) });
    } catch (err) { fail(res, err); }
  });
  const operator = (action, run) => act(`/operators/:operatorId/${action}`, 'operatorId', OPERATOR_ID_RE, run, (r) => ({ status: r.status, pendingSecondReview: r.pendingSecondReview === true }));
  operator('activate', (registry, args) => registry.activateOperator(args));
  operator('restrict', (registry, args) => registry.restrictOperator(args));
  operator('suspend', (registry, args) => registry.suspendOperator(args));
  operator('reinstate', (registry, args) => registry.reinstateOperator(args));
  act('/keys/:keyRef/revoke', 'keyRef', KEY_REF_RE, (registry, args) => registry.revokeKeyByPlatform(args), (r) => ({ status: r.status }));
  router.use(undecodablePath(fail));
  return router;
}
