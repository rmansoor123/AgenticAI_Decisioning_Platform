// backend/agents/core/private-scope.js
/**
 * Private scope (domain-neutral). Work started inside runPrivate(fn) — every await, timer and fire-and-forget
 * continuation it creates — sees inPrivateScope() === true. Callers use it to mark a run whose inputs must not reach
 * open channels: agents publish only whitelisted event fields, safety verdict broadcasts drop their content preview,
 * shared knowledge write-back and the paid eval tracker are skipped. Work outside the scope is never affected.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();

/** Runs fn inside the private scope and returns its result (a promise stays a promise). */
export const runPrivate = (fn) => als.run({ private: true }, fn);

/** True only inside runPrivate (and the continuations it created). */
export const inPrivateScope = () => als.getStore()?.private === true;
