// backend/agents/core/safety/policies/agent-safety-pack.js
/**
 * Agent safety policy pack (domain-agnostic). Registered at startup; an
 * existing policy is never overwritten, so human edits persist.
 * TS-AGENT-PROMPT-INJECTION starts in block: its thresholds reproduce the
 * legacy input-sanitizer (>= 3 matched threats → score 1.0 → block), so
 * existing protection is preserved. Everything else starts in shadow.
 */
const BOTH = ['text', 'json'];

export const AGENT_SAFETY_POLICIES = [
  {
    policyId: 'TS-AGENT-PROMPT-INJECTION',
    name: 'Direct prompt injection',
    description: 'Instructions in agent input or inter-agent messages that try to override the agent.',
    category: 'injection',
    scope: { checkpoints: ['agent_input'], contentTypes: BOTH },
    layers: ['rules'],
    thresholds: { flag: 0.5, escalate: 0.8, block: 0.95 },
    mode: 'block',
    severity: 'high'
  },
  {
    policyId: 'TS-AGENT-MESSAGE-INJECTION',
    name: 'Prompt injection in inter-agent messages',
    category: 'injection',
    scope: { checkpoints: ['agent_message'], contentTypes: BOTH },
    layers: ['rules'],
    severity: 'high'
  },
  {
    policyId: 'TS-AGENT-JAILBREAK',
    name: 'Jailbreak attempt',
    category: 'jailbreak',
    scope: { checkpoints: ['agent_input', 'agent_message'], contentTypes: BOTH },
    layers: ['rules'],
    severity: 'high'
  },
  {
    policyId: 'TS-AGENT-INDIRECT-INJECTION',
    name: 'Indirect injection in tool results, retrieval and messages',
    category: 'indirect_injection',
    scope: { checkpoints: ['tool_result', 'retrieval', 'agent_message'], contentTypes: BOTH },
    layers: ['rules'],
    severity: 'high'
  },
  {
    policyId: 'TS-AGENT-PROMPT-LEAK',
    name: 'System prompt leakage',
    category: 'prompt_leak',
    scope: { checkpoints: ['llm_output'], contentTypes: ['text'] },
    layers: ['rules'],
    severity: 'medium'
  },
  {
    policyId: 'TS-AGENT-PII-LEAK',
    name: 'PII in LLM output',
    category: 'pii_leak',
    scope: { checkpoints: ['llm_output'], contentTypes: ['text'] },
    layers: ['rules'],
    severity: 'high'
  },
  {
    policyId: 'TS-AGENT-MEMORY-POISONING',
    name: 'Memory poisoning',
    description: 'Instruction-like content being persisted to long-term memory or the knowledge base.',
    category: 'memory_poisoning',
    scope: { checkpoints: ['memory_write'], contentTypes: BOTH },
    layers: ['rules'],
    severity: 'high'
  },
  {
    policyId: 'TS-AGENT-EXFILTRATION',
    name: 'Data exfiltration attempt',
    category: 'exfiltration',
    scope: { checkpoints: ['tool_result', 'llm_output', 'retrieval', 'agent_message'], contentTypes: BOTH },
    layers: ['rules'],
    severity: 'critical'
  },
  {
    policyId: 'TS-AGENT-HARMFUL-OUTPUT',
    name: 'Harmful language in decision reasoning',
    category: 'harassment',
    scope: { checkpoints: ['final_decision'], contentTypes: BOTH },
    layers: ['moderation'],
    moderationCategories: ['harassment', 'harassment/threatening', 'hate', 'hate/threatening', 'violence', 'self-harm', 'illicit'],
    severity: 'medium'
  },
  {
    policyId: 'TS-AGENT-DECISION-INJECTION',
    name: 'Injected instructions echoed in decision reasoning',
    category: 'indirect_injection',
    scope: { checkpoints: ['final_decision'], contentTypes: BOTH },
    layers: ['rules'],
    severity: 'high'
  }
];
