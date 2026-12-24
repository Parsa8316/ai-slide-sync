const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");

function createMockElement(tag, { id = "", className = "", attrs = {}, text = "", rect = null } = {}) {
  const classSet = new Set(className.split(/\s+/).filter(Boolean));
  const attrMap = new Map(Object.entries(attrs));
  if (id) attrMap.set("id", id);
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id,
    get className() { return Array.from(classSet).join(" "); },
    classList: {
      contains: (c) => classSet.has(c),
      add: (c) => classSet.add(c),
      remove: (c) => classSet.delete(c),
    },
    dataset: {},
    style: {},
    contentEditable: "inherit",
    parentElement: null,
    childNodes: [],
    get children() { return el.childNodes.filter((n) => n.nodeType === 1); },
    _rect: rect || { top: 100, bottom: 130, left: 0, right: 400, width: 400, height: 30 },
    _docRoot: null,
    get isConnected() {
      let cur = el;
      while (cur) {
        if (cur._isDocRoot) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    get textContent() {
      return el.childNodes.map((n) => (n.nodeType === 3 ? n.nodeValue : n.textContent)).join("");
    },
    set textContent(val) {
      el.childNodes = val ? [{ nodeType: 3, nodeValue: String(val), parentElement: el }] : [];
    },
    appendChild(child) {
      if (child.parentElement) child.parentElement.removeChild(child);
      child.parentElement = el;
      el.childNodes.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.childNodes.indexOf(child);
      if (idx >= 0) {
        el.childNodes.splice(idx, 1);
        child.parentElement = null;
      }
      return child;
    },
    getAttribute: (k) => (attrMap.has(k) ? attrMap.get(k) : null),
    setAttribute: (k, v) => {
      attrMap.set(k, String(v));
      if (k === "id") el.id = String(v);
    },
    addEventListener: () => {},
    getBoundingClientRect: () => ({ ...el._rect }),
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    matches(selector) {
      return selector.split(",").some((part) => matchSimple(el, part.trim()));
    },
    closest(selector) {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(selector) {
      if (el._onQsa) el._onQsa(selector);
      const out = [];
      const walk = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            if (child.matches(selector)) out.push(child);
            walk(child);
          }
        }
      };
      walk(el);
      return out;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] || null;
    },
    compareDocumentPosition(other) {
      if (el === other) return 0;
      const root = getTreeRoot(el);
      const order = [];
      const walk = (n) => {
        order.push(n);
        if (n.nodeType === 1) n.childNodes.forEach(walk);
      };
      walk(root);
      const i = order.indexOf(el);
      const j = order.indexOf(other);
      if (i === -1 || j === -1) return 0;
      return i < j ? 4 : 2;
    },
  };
  if (text) el.textContent = text;
  return el;
}

function getTreeRoot(node) {
  let cur = node;
  while (cur.parentElement) cur = cur.parentElement;
  return cur;
}

function matchSimple(el, sel) {
  if (!sel) return false;
  // Strip :not(...) simple clauses cleanly
  let rest = sel.replace(/:not\(([^)]+)\)/g, (_m, inner) => {
    return matchAtom(el, inner.trim()) ? "\u0000FAIL" : "";
  });
  if (rest.includes("\u0000FAIL")) return false;
  const parts = rest.match(/^[a-z0-9-]+|#[a-z0-9_-]+|\.[a-z0-9_-]+|\[[^\]]+\]/gi) || [];
  if (parts.join("") !== rest.replace(/\s+/g, "")) return false;
  return parts.every((p) => matchAtom(el, p));
}

function matchAtom(el, atom) {
  if (atom.startsWith("#")) return el.id === atom.slice(1);
  if (atom.startsWith(".")) return el.classList.contains(atom.slice(1));
  if (atom.startsWith("[")) {
    const inner = atom.slice(1, -1).trim();
    const m = inner.match(/^([a-z0-9_-]+)(?:\s*([*$]?=)\s*['"]([^'"]*)['"](?:\s+i)?)?$/i);
    if (!m) return false;
    const val = el.getAttribute(m[1]);
    if (val === null) return false;
    if (!m[2]) return true;
    const cmpVal = inner.toLowerCase().endsWith(" i") ? val.toLowerCase() : val;
    const cmpTarget = inner.toLowerCase().endsWith(" i") ? m[3].toLowerCase() : m[3];
    if (m[2] === "=") return cmpVal === cmpTarget;
    if (m[2] === "*=") return cmpVal.includes(cmpTarget);
    if (m[2] === "$=") return cmpVal.endsWith(cmpTarget);
    return false;
  }
  return el.tagName === atom.toUpperCase();
}

function createContentHarness(url = "https://gemini.google.com/app/chat-1") {
  const docEl = createMockElement("html");
  docEl._isDocRoot = true;
  const head = createMockElement("head");
  const body = createMockElement("body");
  docEl.appendChild(head);
  docEl.appendChild(body);

  const location = new URL(url);
  const windowListeners = new Map();
  let messageListener = null;
  let scrollCalls = [];
  let qsaCalls = 0;

  body._onQsa = () => { qsaCalls += 1; };
  const document = {
    documentElement: docEl,
    head,
    body,
    createElement: (tag) => createMockElement(tag),
    getElementById: (id) => body.querySelector(`#${id}`) || head.querySelector(`#${id}`),
    querySelectorAll: (sel) => { qsaCalls += 1; return body.querySelectorAll(sel); },
    querySelector: (sel) => document.querySelectorAll(sel)[0] || null,
  };

  const windowObj = {
    scrollY: 0,
    scrollTo: (opts) => scrollCalls.push(opts),
    getComputedStyle: (el) => ({
      display: el.style.display || "block",
      visibility: el.style.visibility || "visible",
      opacity: el.style.opacity || "1",
      overflow: "visible",
      overflowY: el.style.overflowY || "visible",
      clip: "auto",
      clipPath: "none",
    }),
    addEventListener: (t, fn) => {
      if (!windowListeners.has(t)) windowListeners.set(t, []);
      windowListeners.get(t).push(fn);
    },
    dispatchEvent: (t) => {
      for (const fn of windowListeners.get(t) || []) fn();
    },
  };

  const chrome = {
    runtime: {
      id: "ext-test",
      sendMessage: async () => ({ ok: true }),
      onMessage: { addListener: (fn) => { messageListener = fn; } },
    },
    storage: { onChanged: { addListener: () => {} } },
  };

  const sandbox = {
    chrome,
    document,
    window: windowObj,
    location,
    URL,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Math,
    Date,
    RegExp,
    Error,
    console,
    setTimeout: () => 1,
    clearTimeout: () => {},
    MutationObserver: class { observe() {} disconnect() {} },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  for (const rel of [
    "src/shared/validation.js",
    "src/shared/text-matcher.js",
    "src/shared/auto-continue-policy.js",
    "src/shared/slide-actions.js",
    "content-ai.js",
  ]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), "utf8"), ctx, { filename: rel });
  }

  function send(msg) {
    return new Promise((resolve) => {
      const asyncResp = messageListener(msg, { id: "ext-test" }, resolve);
      if (!asyncResp) return;
    });
  }

  return {
    body,
    location,
    windowObj,
    createEl: createMockElement,
    send,
    getScrollCalls: () => scrollCalls,
    clearScrollCalls: () => { scrollCalls = []; },
    getQsaCalls: () => qsaCalls,
    resetQsaCalls: () => { qsaCalls = 0; },
    setUrl: (next) => {
      const parsed = new URL(next);
      location.pathname = parsed.pathname;
      location.href = parsed.href;
      windowObj.dispatchEvent("popstate");
    },
  };
}

test("two independent Slide 16 headings stay pinned in cache and SELECT_SYNC_MATCH skips resolveMatch DOM scans", async () => {
  const h = createContentHarness();
  const r1 = h.createEl("model-response");
  const h1 = h.createEl("h3", { text: "اسلاید 16: تکنیک‌های کلاسیک رمزنگاری", rect: { top: 200, bottom: 230, left: 0, right: 400, width: 400, height: 30 } });
  const r2 = h.createEl("model-response");
  const h2 = h.createEl("h3", { text: "اسلاید 16: مثال دوم رمزنگاری", rect: { top: 900, bottom: 930, left: 0, right: 400, width: 400, height: 30 } });
  r1.appendChild(h1);
  r2.appendChild(h2);
  h.body.appendChild(r1);
  h.body.appendChild(r2);

  const syncRes = await h.send({
    type: "SYNC_TO_PAGE",
    filePage: 16,
    mode: "slide_prefix",
    offset: 0,
    scrollOffsetPx: 10,
    autoContinue: false,
    fileKey: "pdf-a",
  });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.matchCount, 2);
  assert.equal(h.getScrollCalls().at(-1).top, 200 - 62);

  // Inject a Jump Badge and mutate DOM after initial sync
  const badge = h.createEl("button", { className: "ai-slide-sync-jump-btn", text: "↗ PDF" });
  badge.dataset.aiSlideSyncUi = "1";
  h1.appendChild(badge);
  const extraResp = h.createEl("model-response");
  extraResp.appendChild(h.createEl("h3", { text: "اسلاید 16: پاسخ تازه پس از sync", rect: { top: 1500, bottom: 1530, left: 0, right: 400, width: 400, height: 30 } }));
  h.body.appendChild(extraResp);

  // Switch to match #2 and back to #1: must scroll to exact original elements without rescanning
  h.clearScrollCalls();
  h.resetQsaCalls();
  const sel2 = await h.send({ type: "SELECT_SYNC_MATCH", fileKey: "pdf-a", matchIndex: 1 });
  assert.equal(sel2.ok, true);
  assert.equal(sel2.matchCount, 2);
  assert.equal(sel2.matchIndex, 1);
  assert.equal(h.getScrollCalls().at(-1).top, 900 - 62);

  const sel1 = await h.send({ type: "SELECT_SYNC_MATCH", fileKey: "pdf-a", matchIndex: 0 });
  assert.equal(sel1.ok, true);
  assert.equal(sel1.matchIndex, 0);
  assert.equal(h.getScrollCalls().at(-1).top, 200 - 62);
});

test("split strong/spans inside one heading produce a single result targeting the heading block start", async () => {
  const h = createContentHarness();
  const resp = h.createEl("model-response");

  // Case A: semantic heading split across strong + spans
  const heading = h.createEl("h3", { rect: { top: 150, bottom: 185, left: 0, right: 450, width: 450, height: 35 } });
  const strong = h.createEl("strong", { text: "اسلاید 16:", rect: { top: 152, bottom: 180, left: 0, right: 80, width: 80, height: 28 } });
  const span1 = h.createEl("span", { text: " تکنیک‌های کلاسیک ", rect: { top: 152, bottom: 180, left: 80, right: 200, width: 120, height: 28 } });
  const span2 = h.createEl("span", { text: "رمزنگاری", rect: { top: 152, bottom: 180, left: 200, right: 320, width: 120, height: 28 } });
  heading.appendChild(strong);
  heading.appendChild(span1);
  heading.appendChild(span2);

  // Case B: large wrapper div containing a heading + long paragraphs must NOT be selected
  const bigDiv = h.createEl("div", { rect: { top: 400, bottom: 1200, left: 0, right: 500, width: 500, height: 800 } });
  const fallbackHeading = h.createEl("div", { rect: { top: 420, bottom: 450, left: 0, right: 400, width: 400, height: 30 } });
  const fbStrong = h.createEl("strong", { text: "اسلاید 16:" });
  const fbSpan = h.createEl("span", { text: " بخش دوم با ساختار div" });
  fallbackHeading.appendChild(fbStrong);
  fallbackHeading.appendChild(fbSpan);
  const bodyPara = h.createEl("p", { text: "در ادامه اسلاید 16: توضیح وسط جمله نباید انتخاب شود. ".repeat(4) });
  bigDiv.appendChild(fallbackHeading);
  bigDiv.appendChild(bodyPara);

  resp.appendChild(heading);
  resp.appendChild(bigDiv);
  h.body.appendChild(resp);

  const res = await h.send({
    type: "SYNC_TO_PAGE",
    filePage: 16,
    mode: "slide_prefix",
    offset: 0,
    autoContinue: false,
    fileKey: "pdf-split",
  });
  assert.equal(res.ok, true);
  assert.equal(res.matchCount, 2);
  // First target is top of <h3> (150), NOT <strong> (152)
  assert.equal(h.getScrollCalls().at(-1).top, 150 - 52);

  // Second target is top of fallbackHeading (420), NOT bigDiv (400) or bodyPara
  const sel2 = await h.send({ type: "SELECT_SYNC_MATCH", fileKey: "pdf-split", matchIndex: 1 });
  assert.equal(sel2.ok, true);
  assert.equal(h.getScrollCalls().at(-1).top, 420 - 52);
});

test("separate fileKeys stay isolated, conversation change clears caches, and detached nodes trigger recovery or stale", async () => {
  const h = createContentHarness();
  const resp = h.createEl("model-response");
  const slide5 = h.createEl("h3", { text: "اسلاید 5: مقدمه", rect: { top: 120, bottom: 150, left: 0, right: 300, width: 300, height: 30 } });
  const slide16 = h.createEl("h3", { text: "اسلاید 16: جمع‌بندی", rect: { top: 520, bottom: 550, left: 0, right: 300, width: 300, height: 30 } });
  resp.appendChild(slide5);
  resp.appendChild(slide16);
  h.body.appendChild(resp);

  await h.send({ type: "SYNC_TO_PAGE", filePage: 5, mode: "slide_prefix", offset: 0, autoContinue: false, fileKey: "file-a" });
  await h.send({ type: "SYNC_TO_PAGE", filePage: 16, mode: "slide_prefix", offset: 0, autoContinue: false, fileKey: "file-b" });

  const pickA = await h.send({ type: "SELECT_SYNC_MATCH", fileKey: "file-a", matchIndex: 0 });
  assert.equal(pickA.ok, true);
  assert.equal(pickA.targetNum, 5);

  const pickB = await h.send({ type: "SELECT_SYNC_MATCH", fileKey: "file-b", matchIndex: 0 });
  assert.equal(pickB.ok, true);
  assert.equal(pickB.targetNum, 16);

  // Detach slide16 and replace with matching node in same message -> safe recovery
  resp.removeChild(slide16);
  const replaced16 = h.createEl("h3", { text: "اسلاید 16: جمع‌بندی", rect: { top: 610, bottom: 640, left: 0, right: 300, width: 300, height: 30 } });
  resp.appendChild(replaced16);
  const recovered = await h.send({ type: "SELECT_SYNC_MATCH", fileKey: "file-b", matchIndex: 0 });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.recovered, true);
  assert.equal(h.getScrollCalls().at(-1).top, 610 - 52);

  // Detach without confident replacement -> stale response
  resp.removeChild(replaced16);
  const stale = await h.send({ type: "SELECT_SYNC_MATCH", fileKey: "file-b", matchIndex: 0 });
  assert.equal(stale.ok, false);
  assert.equal(stale.stale, true);

  // Conversation change clears remaining cache for file-a
  h.setUrl("https://gemini.google.com/app/chat-2");
  const afterNav = await h.send({ type: "SELECT_SYNC_MATCH", fileKey: "file-a", matchIndex: 0 });
  assert.equal(afterNav.ok, false);
  assert.equal(afterNav.stale, true);
});