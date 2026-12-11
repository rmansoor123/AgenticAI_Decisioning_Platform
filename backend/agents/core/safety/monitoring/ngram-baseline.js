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
// Memory bounds per agent baseline (persisted via toJSON, updated on the live decision path). A trigram model can hold
// ~V^3 grams, so both axes are capped. MAX_TOOLS: once the vocabulary is full, further new tools are learnt as the single
// OTHER token (scoring still treats them as unseen, by their own name). MAX_GRAMS: once full, NEW grams are not added
// (existing grams keep counting); this is the simplest deterministic option and keeps early, routine behaviour intact.
export const MAX_TOOLS = 256;
export const MAX_GRAMS = 5000;
export const OTHER = '__other__';

const topEntries = (obj, limit) => {
  const entries = Object.entries(obj && typeof obj === 'object' ? obj : {})
    .filter(([, v]) => Number.isFinite(v) && v > 0);
  if (entries.length <= limit) return entries;
  return entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, limit);
};

export class NgramBaseline {
  constructor({ n = 3, k = 0.1, counts = {}, contexts = {}, tools = [], runs = 0, surprises = [] } = {}) {
    if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error('n must be an integer in [1, 5]');
    if (typeof k !== 'number' || !Number.isFinite(k) || k <= 0) throw new Error('k must be a finite number > 0');
    this.n = n;
    this.k = k;
    this.counts = new Map(topEntries(counts, MAX_GRAMS));      // gram (context + SEP + token, or token) -> count
    this.contexts = new Map(topEntries(contexts, MAX_GRAMS));  // context ('' for unigrams) -> number of continuations seen
    this.tools = new Set((Array.isArray(tools) ? tools : []).slice(0, MAX_TOOLS));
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
    const learnt = [];
    for (const t of tools) {
      const name = String(t);
      if (!this.tools.has(name) && this.tools.size >= MAX_TOOLS) { learnt.push(OTHER); continue; }
      this.tools.add(name);
      learnt.push(name);
    }
    const toks = NgramBaseline.tokens(learnt);
    for (let i = 1; i < toks.length; i++) {
      for (let len = 0; len <= Math.min(i, this.n - 1); len++) {
        const ctx = toks.slice(i - len, i).join(SEP);
        const gram = ctx ? `${ctx}${SEP}${toks[i]}` : toks[i];
        if (!this.counts.has(gram) && this.counts.size >= MAX_GRAMS) continue;
        if (!this.contexts.has(ctx) && this.contexts.size >= MAX_GRAMS) continue;
        this.contexts.set(ctx, (this.contexts.get(ctx) || 0) + 1);
        this.counts.set(gram, (this.counts.get(gram) || 0) + 1);
      }
    }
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
