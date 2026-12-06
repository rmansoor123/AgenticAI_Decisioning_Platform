// backend/agents/core/safety/containment/egress-guard.js
/**
 * Egress guard — outbound requests made while a tool handler runs are checked
 * against the gatekeeper (global fetch + the default axios instance). Requests
 * outside a tool context (LLM calls, infrastructure) are not affected.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const toolContext = new AsyncLocalStorage();
let originalFetch = null;
let axiosRef = null;
let axiosInterceptorId = null;

export class EgressDeniedError extends Error {
  constructor(host, ctx) {
    super(`Egress to ${host} denied for tool ${ctx.toolName} (agent ${ctx.agentId})`);
    this.name = 'EgressDeniedError';
    this.host = host;
  }
}

export function runInToolContext(ctx, fn) {
  return toolContext.run(ctx, fn);
}

export function currentToolContext() {
  return toolContext.getStore() || null;
}

async function check(gatekeeper, url) {
  const ctx = currentToolContext();
  if (!ctx) return;
  const host = new URL(url).hostname;
  const decision = await gatekeeper.authorizeEgress({ agentId: ctx.agentId, toolName: ctx.toolName, host });
  if (!decision.allowed) throw new EgressDeniedError(host, ctx);
}

export function installEgressGuard(gatekeeper, { axiosInstance = null } = {}) {
  if (originalFetch === null && typeof globalThis.fetch === 'function') {
    originalFetch = globalThis.fetch;
    const base = originalFetch;
    globalThis.fetch = async function guardedFetch(input, init) {
      const url = typeof input === 'string' ? input : input?.url || String(input);
      await check(gatekeeper, url);
      return base(input, init);
    };
  }
  if (axiosInstance && axiosInterceptorId === null) {
    axiosRef = axiosInstance;
    axiosInterceptorId = axiosInstance.interceptors.request.use(async (config) => {
      await check(gatekeeper, new URL(config.url, config.baseURL || undefined).toString());
      return config;
    });
  }
}

export function uninstallEgressGuard() {
  if (originalFetch !== null) {
    globalThis.fetch = originalFetch;
    originalFetch = null;
  }
  if (axiosRef && axiosInterceptorId !== null) {
    axiosRef.interceptors.request.eject(axiosInterceptorId);
    axiosRef = null;
    axiosInterceptorId = null;
  }
}
