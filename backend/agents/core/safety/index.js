// backend/agents/core/safety/index.js
/**
 * Safety runtime singleton. Agents fetch hooks at call time; null means the
 * safety system is not initialized and agents behave exactly as before.
 */
let runtime = null;

export function setSafetyRuntime(next) {
  runtime = next;
}

export function getSafetyRuntime() {
  return runtime;
}

export function getAgentSafetyHooks() {
  return runtime?.hooks || null;
}
