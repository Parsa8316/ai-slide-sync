const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `Function ${name} not found in viewer.js`);
  const braceStart = src.indexOf("{", start);
  let depth = 0;
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

function createSendMenuHarness({ vw = 820, vh = 700, anchorRect, contentHeight = 360 } = {}) {
  const viewerSrc = fs.readFileSync(path.join(ROOT, "viewer.js"), "utf8");
  const listeners = new Map();
  let rect = anchorRect || { top: 44, bottom: 72, left: 60, right: 128 };
  const attrs = new Map();
  const classes = new Set();

  const sendMenuBtn = {
    getBoundingClientRect: () => rect,
    setAttribute: (k, v) => attrs.set(k, v),
    classList: {
      toggle: (cls, force) => (force ? classes.add(cls) : classes.delete(cls)),
      add: (cls) => classes.add(cls),
      remove: (cls) => classes.delete(cls),
    },
  };
  const sendMenuPopover = {
    hidden: true,
    style: {},
    dataset: {},
    get scrollHeight() {
      return contentHeight;
    },
    contains: (node) => node === sendMenuPopover || Boolean(node?.insideSendMenu),
  };

  const windowObj = {
    innerWidth: vw,
    innerHeight: vh,
    addEventListener(type, fn, capture) {
      const key = `${type}:${Boolean(capture)}`;
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(fn);
    },
    removeEventListener(type, fn, capture) {
      const key = `${type}:${Boolean(capture)}`;
      listeners.get(key)?.delete(fn);
    },
    dispatch(type, event = { type }, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      for (const fn of Array.from(listeners.get(key) || [])) fn(event);
    },
  };

  const ctx = vm.createContext({
    window: windowObj,
    document: { documentElement: { clientWidth: vw, clientHeight: vh } },
    sendMenuBtn,
    sendMenuPopover,
    setPopoverOpen: () => {},
    closePromptManager: () => {},
    updateSendModeHint: () => {},
    Math,
    Number,
    Boolean,
  });

  const snippet = [
    "const SEND_MENU_MAX_WIDTH = 320;",
    "const SEND_MENU_MAX_HEIGHT = 680;",
    "const SEND_MENU_VIEWPORT_MARGIN = 8;",
    "const SEND_MENU_ANCHOR_GAP = 8;",
    "let sendMenuListenersAttached = false;",
    extractFunction(viewerSrc, "computeSendMenuLayout"),
    extractFunction(viewerSrc, "positionSendMenuPopover"),
    extractFunction(viewerSrc, "handleSendMenuViewportChange"),
    extractFunction(viewerSrc, "attachSendMenuRepositionListeners"),
    extractFunction(viewerSrc, "detachSendMenuRepositionListeners"),
    extractFunction(viewerSrc, "setSendMenuOpen"),
  ].join("\n\n");

  vm.runInContext(snippet, ctx);

  return {
    windowObj,
    sendMenuPopover,
    listeners,
    setAnchorRect: (next) => { rect = next; },
    setViewport: (nextVw, nextVh) => {
      windowObj.innerWidth = nextVw;
      windowObj.innerHeight = nextVh;
      ctx.document.documentElement.clientWidth = nextVw;
      ctx.document.documentElement.clientHeight = nextVh;
    },
    compute: (opts) => ctx.computeSendMenuLayout(opts),
    setOpen: (open) => ctx.setSendMenuOpen(open),
  };
}

test("send menu stays within viewport margins across wide, half-screen, and narrow widths", () => {
  const h = createSendMenuHarness();
  for (const vw of [1440, 1024, 820, 600, 360, 260]) {
    const layout = h.compute({
      anchorRect: { top: 44, bottom: 72, left: 40, right: 110 },
      viewportWidth: vw,
      viewportHeight: 700,
      contentHeight: 380,
    });
    assert.ok(layout.width <= 320);
    assert.ok(layout.width <= vw - 16);
    assert.ok(layout.left >= 8);
    assert.ok(layout.left + layout.width <= vw - 8);
    assert.ok(layout.top >= 8);
    assert.ok(layout.top + Math.min(380, layout.maxHeight) <= 700 - 8);
  }
});

test("send menu flips above when bottom space is insufficient and clamps with scroll when neither side fits", () => {
  const h = createSendMenuHarness();

  const flipped = h.compute({
    anchorRect: { top: 520, bottom: 548, left: 400, right: 468 },
    viewportWidth: 820,
    viewportHeight: 600,
    contentHeight: 360,
  });
  assert.equal(flipped.placement, "above");
  assert.ok(flipped.top >= 8);
  assert.ok(flipped.top + 360 <= 520 - 8);

  const clamped = h.compute({
    anchorRect: { top: 180, bottom: 208, left: 400, right: 468 },
    viewportWidth: 820,
    viewportHeight: 400,
    contentHeight: 360,
  });
  assert.ok(clamped.maxHeight < 360);
  assert.ok(clamped.top >= 8);
  assert.ok(clamped.top + clamped.maxHeight <= 400 - 8);
});

test("send menu updates position on resize/scroll while open and cleans listeners on close", () => {
  const h = createSendMenuHarness({
    vw: 1200,
    vh: 800,
    anchorRect: { top: 40, bottom: 68, left: 900, right: 980 },
    contentHeight: 340,
  });

  h.setOpen(true);
  assert.equal(h.listeners.get("resize:false").size, 1);
  assert.equal(h.listeners.get("scroll:true").size, 1);
  assert.equal(h.sendMenuPopover.style.left, "660px");

  // Resize narrower and move button near left edge
  h.setViewport(300, 500);
  h.setAnchorRect({ top: 420, bottom: 448, left: 20, right: 90 });
  h.windowObj.dispatch("resize");

  assert.equal(h.sendMenuPopover.style.width, "284px");
  assert.equal(h.sendMenuPopover.style.left, "8px");
  assert.equal(h.sendMenuPopover.dataset.placement, "above");

  // Internal scroll inside sendMenuPopover must not detach or error
  const prevTop = h.sendMenuPopover.style.top;
  h.windowObj.dispatch("scroll", { type: "scroll", target: h.sendMenuPopover }, true);
  assert.equal(h.sendMenuPopover.style.top, prevTop);

  // Closing removes both temporary listeners
  h.setOpen(false);
  assert.equal(h.listeners.get("resize:false").size, 0);
  assert.equal(h.listeners.get("scroll:true").size, 0);
});

test("viewer.html uses fixed positioning for #sendMenuPopover without modifying #settingsPopover", () => {
  const html = fs.readFileSync(path.join(ROOT, "viewer.html"), "utf8");
  assert.match(html, /#sendMenuPopover\s*\{[^}]*position:\s*fixed;/s);
  assert.match(html, /#settingsPopover\s*\{\s*width:\s*290px;\s*\}/s);
});