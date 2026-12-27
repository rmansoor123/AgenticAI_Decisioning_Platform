// A page in a test, without a browser and without a new dependency: as much of the DOM as react-dom needs to mount one. Import this file
// before react-dom/client. Events are not dispatched: click(), type() and choose() call the handler React holds for the node, and only when
// the control is not disabled, as a browser would. Layout, focus order and real events are not covered: that takes a browser.
class MiniNode {
  constructor(type, name, doc) { this.nodeType = type; this.nodeName = name; this.ownerDocument = doc; this.childNodes = []; this.parentNode = null; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get nextSibling() { const l = this.parentNode?.childNodes; return l?.[l.indexOf(this) + 1] ?? null; }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get isConnected() { return this === this.ownerDocument || (this.parentNode?.isConnected ?? false); }
  insertBefore(node, before) {
    node.parentNode?.removeChild(node);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    if (at < 0) throw new Error('insertBefore: not a child');
    this.childNodes.splice(at, 0, node); node.parentNode = this;
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  removeChild(node) {
    const at = this.childNodes.indexOf(node);
    if (at < 0) throw new Error('removeChild: not a child');
    this.childNodes.splice(at, 1); node.parentNode = null;
    return node;
  }
  contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
  get textContent() { return this.nodeType === 3 ? this.data : this.childNodes.filter(n => n.nodeType !== 8).map(n => n.textContent).join(''); }
  set textContent(value) { if (this.nodeType === 3) { this.data = value; return; } for (const n of this.childNodes) n.parentNode = null; this.childNodes = []; if (value !== '') this.appendChild(this.ownerDocument.createTextNode(value)); }
  get nodeValue() { return this.data ?? null; }
  set nodeValue(value) { this.data = value; }
  addEventListener() {}
  removeEventListener() {}
}
class MiniElement extends MiniNode {
  constructor(tag, doc, namespace) { super(1, namespace.endsWith('xhtml') ? tag.toUpperCase() : tag, doc); this.tagName = this.nodeName; this.localName = tag; this.namespaceURI = namespace; this.attributes = new Map(); this.style = { setProperty() {} }; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  get id() { return this.getAttribute('id') ?? ''; }
  get options() { return this.all(n => n.localName === 'option'); }
  scrollIntoView() {}
  focus() { if (!isOff(this)) this.ownerDocument.activeElement = this; }
  /** For a selector of the form [name="value"] only. */
  querySelector(selector) { const [, name, value] = /^\[([\w-]+)="([^"]*)"\]$/.exec(selector); return this.all(n => n.getAttribute(name) === value)[0] ?? null; }
  /** Every element below that `test` accepts, in document order. */
  all(test) { return this.childNodes.filter(n => n.nodeType === 1).flatMap(n => [...(test(n) ? [n] : []), ...n.all(test)]); }
}

const document = new MiniNode(9, '#document', null);
Object.assign(document, {
  ownerDocument: document,
  createElement: (tag) => new MiniElement(tag, document, 'http://www.w3.org/1999/xhtml'),
  createElementNS: (ns, tag) => new MiniElement(tag, document, ns),
  createTextNode: (data) => Object.assign(new MiniNode(3, '#text', document), { data: String(data) }),
  createComment: (data) => Object.assign(new MiniNode(8, '#comment', document), { data: String(data) }),
  getElementById: (id) => document.documentElement.all(n => n.id === id)[0] ?? null
});
document.documentElement = document.appendChild(document.createElement('html'));
document.body = document.documentElement.appendChild(document.createElement('body'));
document.activeElement = document.body;
class HTMLIFrameElement {}
const window = { document, HTMLIFrameElement, addEventListener() {}, removeEventListener() {}, location: { href: 'http://test.local/', origin: 'http://test.local', pathname: '/', search: '', hash: '' }, history: { state: null, replaceState() {}, pushState() {} } };
document.defaultView = window;
Object.assign(globalThis, { window, document, HTMLIFrameElement, IS_REACT_ACT_ENVIRONMENT: true });

const React = await import('react');
globalThis.React = React;
const { createRoot } = await import('react-dom/client');

const propsOf = (node) => node[Object.keys(node).find(k => k.startsWith('__reactProps$'))];
const INLINE = new Set(['SPAN', 'A', 'B', 'EM', 'STRONG']);
const spaced = (node) => { if (node.nodeType === 3) return node.data; const inner = node.childNodes.filter(n => n.nodeType !== 8).map(spaced).join(''); return INLINE.has(node.nodeName) ? inner : ` ${inner} `; };
/** The words of a node with single spaces. */
export const words = (node) => spaced(node).replace(/\s+/g, ' ').trim();
/** What a control is called. */
export const nameOf = (node) => node.getAttribute('aria-label') ?? words(node);
const isOff = (node) => propsOf(node)?.disabled === true;

/** Mounts `element` -> { root, text, buttons, button, field, find, click, press, type, choose, tick, act, unmount }. */
export async function mount(element) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  /** Runs `work` and everything that follows from it, answers of a stubbed fetch included. */
  const act = (work) => React.act(async () => { await work?.(); for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); });
  await act(() => root.render(element));
  const one = (kind, tags, name, within = host) => {
    const found = within.all(n => tags.includes(n.localName) && (typeof name === 'string' ? nameOf(n) === name : name.test(nameOf(n))));
    if (found.length !== 1) throw new Error(`${found.length} ${kind} called ${name}: ${within.all(n => tags.includes(n.localName)).map(nameOf).join(' | ')}`);
    return found[0];
  };
  const usable = (node) => { if (isOff(node)) throw new Error(`disabled: ${nameOf(node)}`); return propsOf(node); };
  const page = {
    root: host, act, isOff, text: () => words(host),
    buttons: () => host.all(n => n.localName === 'button'),
    button: (name, within) => one('buttons', ['button'], name, within),
    field: (name, within) => one('fields', ['input', 'select', 'textarea'], name, within),
    /** Elements with this role. */
    find: (role) => host.all(n => n.getAttribute('role') === role),
    click: (name, within) => { const node = page.button(name, within); usable(node); node.focus(); return act(() => { propsOf(node).onClick({ preventDefault() {} }); }); },   // like a browser, it does not wait for what the handler returns
    /** A click on any other element with a handler, a link of the router included; the page itself is not left. */
    press: (node) => act(() => { propsOf(node).onClick({ button: 0, preventDefault() { this.defaultPrevented = true; } }); }),
    /** Two clicks before the page could draw anything in between. */
    clickTwice: (name, within) => { const { onClick } = usable(page.button(name, within)); return act(() => { onClick({}); onClick({}); }); },
    type: (name, value, within) => { const props = usable(page.field(name, within)); return act(() => props.onChange({ target: { value } })); },
    /** Picks an option of a select: one that is there and not disabled. */
    choose: (name, value, within) => {
      const node = page.field(name, within);
      if (!node.options.some(o => !isOff(o) && (propsOf(o).value ?? words(o)) === value)) throw new Error(`no option ${value} in ${nameOf(node)}`);
      return page.type(name, value, within);
    },
    tick: (node, checked) => { const props = usable(node); return act(() => props.onChange({ target: { checked } })); },
    unmount: async () => { await act(() => root.unmount()); document.body.removeChild(host); }
  };
  return page;
}

/** A fetch for `mount`: `answer(path, { method, body })` gives the data, or { status, error, ... } for a refusal, or a promise of either; an
 *  Error is a request without an answer. `calls` holds what was asked. */
export function stubServer(answer) {
  const calls = [];
  globalThis.fetch = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const call = { path, method, headers, ...(body === undefined ? {} : { body: JSON.parse(body) }) };
    calls.push(call);
    const r = await answer(path, call);
    if (r instanceof Error) throw r;
    const refused = typeof r?.status === 'number' && 'error' in r;
    const { status, ...rest } = refused ? r : { status: 200, data: r };
    const text = JSON.stringify({ success: !refused, ...rest });
    return { ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => JSON.parse(text), text: async () => text };
  };
  return { calls, posts: () => calls.filter(c => c.method === 'POST'), restore: () => { delete globalThis.fetch; } };
}
export const stubStorage = (values) => { globalThis.localStorage = { getItem: (k) => values[k] ?? null, setItem: (k, v) => { values[k] = v; } }; window.localStorage = globalThis.localStorage; };
