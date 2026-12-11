// backend/agents/core/safety/monitoring/ngram-baseline.js
/**
 * Per-agent tool-call sequence baseline (spec §7.1; plan d1 ruling 3): an add-k smoothed n-gram model over
 * `<s> tool_1 … tool_m </s>` with back-off to the longest context seen. surprise(tools) is the mean -log2 P per
 * transition. observe(tools) scores the run under the model *before* learning it (an honest, held-out-like value)
 * and keeps the last SURPRISE_RING of those scores; threshold(q) is their q-quantile, so each agent is judged against
 * its own history. Domain-agnostic: tool names are opaque strings. JSON round-trip for persistence.
 */
export const START = '<s>';
export const END = '</s>';
const SEP = '␟';
const SURPRISE_RING = 500;

export class NgramBaseline {
  constructor({ n = 3, k = 0.1, counts = {}, contexts = {}, tools = [], runs = 0, surprises = [] } = {}) {
    if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error('n must be an integer in [1, 5]');
    this.n = n;
    this.k = k;
    this.counts = new Map(Object.entries(counts));      // gram (context + SEP + token, or token) -> count
    this.contexts = new Map(Object.entries(contexts));  // context ('' for unigrams) -> number of continuations seen
    this.tools = new Set(tools);
    this.runs = runs;
    this.surprises = surprises.slice(-SURPRISE_RING);
  }

  static tokens(tools) {
    return [START, ...tools.map(t => String(t).split(SEP).join('')), END];
  }

  vocabSize() {
    return this.tools.size + 2;   // known tools + END + one slot for unknown tokens
  }

  prob(context, token) {
    for (let len = Math.min(context.length, this.n - 1); len >= 0; len--) {
      const ctx = context.slice(context.length - len).join(SEP);
      const total = this.contexts.get(ctx) || 0;
      if (total === 0 && len > 0) continue;
      const c = this.counts.get(ctx ? `${ctx}${SEP}${token}` : token) || 0;
      return (c + this.k) / (total + this.k * this.vocabSize());
    }
    return 1 / this.vocabSize();
  }

  surprise(tools) {
    const toks = NgramBaseline.tokens(tools);
    let sum = 0;
    for (let i = 1; i < toks.length; i++) sum += -Math.log2(this.prob(toks.slice(0, i), toks[i]));
    return sum / (toks.length - 1);
  }

  unseenTools(tools) {
    return [...new Set(tools.map(String))].filter(t => !this.tools.has(t));
  }

  observe(tools) {
    const score = this.runs > 0 ? this.surprise(tools) : null;
    const toks = NgramBaseline.tokens(tools);
    for (let i = 1; i < toks.length; i++) {
      for (let len = 0; len <= Math.min(i, this.n - 1); len++) {
        const ctx = toks.slice(i - len, i).join(SEP);
        this.contexts.set(ctx, (this.contexts.get(ctx) || 0) + 1);
        const gram = ctx ? `${ctx}${SEP}${toks[i]}` : toks[i];
        this.counts.set(gram, (this.counts.get(gram) || 0) + 1);
      }
    }
    for (const t of tools) this.tools.add(String(t));
    this.runs++;
    if (score !== null) {
      this.surprises.push(score);
      if (this.surprises.length > SURPRISE_RING) this.surprises.shift();
    }
    return score;
  }

  threshold(q = 0.99) {
    if (!this.surprises.length) return null;
    const sorted = [...this.surprises].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  }

  toJSON() {
    return { n: this.n, k: this.k, counts: Object.fromEntries(this.counts), contexts: Object.fromEntries(this.contexts),
      tools: [...this.tools].sort(), runs: this.runs, surprises: [...this.surprises] };
  }

  static fromJSON(json) {
    return new NgramBaseline(json && typeof json === 'object' ? json : {});
  }
}
