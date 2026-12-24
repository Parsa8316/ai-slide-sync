const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");

function createMockBackgroundHarness({
  initialLocalStorage = {},
  initialSessionStorage = {},
  initialTabs = [],
  onTabMessage = null,
} = {}) {
  const EXT_ID = "test-ext-id";
  const localStore = { ...initialLocalStorage };
  const sessionStore = { ...initialSessionStorage };
  const tabs = new Map(initialTabs.map((t) => [t.id, { ...t }]));

  const listeners = {
    onBeforeNavigate: [],
    onActionClicked: [],
    onTabActivated: [],
    onTabUpdated: [],
    onTabRemoved: [],
    onStorageChanged: [],
    onMessage: [],
  };

  const calls = {
    tabsUpdate: [],
    tabsCreate: [],
    tabsSendMessage: [],
  };

  // Simulate MV3 without "tabs" permission: url/title are ONLY visible for
  // own extension pages, file:// (when allowed), and AI host_permissions.
  function projectTabWithoutTabsPermission(tab) {
    if (!tab) return null;
    const url = tab.url || "";
    const allowed =
      url.startsWith(`chrome-extension://${EXT_ID}/`) ||
      url.startsWith("file://") ||
      /^https:\/\/(gemini\.google\.com|chatgpt\.com|chat\.openai\.com|claude\.ai|chat\.deepseek\.com)(\/|$)/i.test(
        url
      );
    if (allowed) {
      return { ...tab };
    }
    const { url: _u, title: _t, ...redacted } = tab;
    return redacted;
  }

  const chromeMock = {
    runtime: {
      id: EXT_ID,
      getURL: (rel) => `chrome-extension://${EXT_ID}/${rel}`,
      onMessage: {
        addListener: (fn) => listeners.onMessage.push(fn),
      },
    },
    storage: {
      local: {
        get: async (keys) => {
          if (typeof keys === "string") return { [keys]: localStore[keys] };
          const out = {};
          for (const k of keys) out[k] = localStore[k];
          return out;
        },
        set: async (obj) => {
          Object.assign(localStore, obj);
        },
      },
      session: {
        get: async (keys) => {
          if (typeof keys === "string") return { [keys]: sessionStore[keys] };
          return { ...sessionStore };
        },
        set: async (obj) => {
          Object.assign(sessionStore, obj);
        },
      },
      onChanged: {
        addListener: (fn) => listeners.onStorageChanged.push(fn),
      },
    },
    webNavigation: {
      onBeforeNavigate: {
        addListener: (fn) => listeners.onBeforeNavigate.push(fn),
      },
    },
    action: {
      onClicked: {
        addListener: (fn) => listeners.onActionClicked.push(fn),
      },
    },
    tabs: {
      get: async (tabId) => {
        const t = tabs.get(tabId);
        if (!t) throw new Error("No tab with id");
        return projectTabWithoutTabsPermission(t);
      },
      query: async ({ url: patterns }) => {
        const patternList = Array.isArray(patterns) ? patterns : [patterns];
        const res = [];
        for (const t of tabs.values()) {
          const projected = projectTabWithoutTabsPermission(t);
          if (!projected.url) continue;
          const matches = patternList.some((pat) => {
            const prefix = String(pat || "").replace(/\*$/, "");
            return projected.url.startsWith(prefix);
          });
          if (matches) res.push(projected);
        }
        return res;
      },
      update: async (tabId, props) => {
        calls.tabsUpdate.push({ tabId, props });
        const t = tabs.get(tabId);
        if (t && props.url) t.url = props.url;
        return t;
      },
      create: async (props) => {
        calls.tabsCreate.push(props);
        return { id: 999, ...props };
      },
      sendMessage: async (tabId, payload) => {
        calls.tabsSendMessage.push({ tabId, payload });
        if (typeof onTabMessage === "function") {
          return onTabMessage(tabId, payload, tabs.get(tabId));
        }
        return { ok: true, found: true };
      },
      onActivated: {
        addListener: (fn) => listeners.onTabActivated.push(fn),
      },
      onUpdated: {
        addListener: (fn) => listeners.onTabUpdated.push(fn),
      },
      onRemoved: {
        addListener: (fn) => listeners.onTabRemoved.push(fn),
      },
    },
  };

  const sandbox = {
    chrome: chromeMock,
    URL,
    Map,
    Set,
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
    TextEncoder,
    Uint8Array,
    ArrayBuffer,
    console,
    importScripts: (...paths) => {
      for (const rel of paths) {
        const code = fs.readFileSync(path.join(ROOT, rel), "utf8");
        vm.runInContext(code, ctx, { filename: rel });
      }
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  const bgCode = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");
  vm.runInContext(bgCode, ctx, { filename: "background.js" });

  function dispatchMessage(msg, sender) {
    return new Promise((resolve) => {
      const listener = listeners.onMessage[0];
      const keepAlive = listener(msg, sender, (resp) => resolve(resp));
      if (!keepAlive) resolve(undefined);
    });
  }

  return {
    EXT_ID,
    VIEWER_URL: `chrome-extension://${EXT_ID}/viewer.html`,
    listeners,
    calls,
    tabs,
    sessionStore,
    dispatchMessage,
  };
}

test("Auto mode probes multiple AI chats and picks the chat containing this PDF", async () => {
  const viewerUrl = "chrome-extension://test-ext-id/viewer.html?file=file%3A%2F%2F%2Fslides.pdf";
  const h = createMockBackgroundHarness({
    initialTabs: [
      { id: 2, active: false, url: "https://gemini.google.com/app/1", title: "PDF study - Gemini" },
      { id: 3, active: true, url: "https://chatgpt.com/c/2", title: "Other chat - ChatGPT" },
      { id: 50, active: false, url: viewerUrl, title: "slides.pdf" },
    ],
    onTabMessage: async (tabId, payload) => {
      if (payload.type === "PROBE_SYNC_TO_PAGE") {
        // Tab 3 is active but only has a coincidental slide number. Tab 2 has the PDF.
        return tabId === 2
          ? { ok: true, found: true, isInLastMessage: true, exact: true, attachmentNameMatch: true }
          : { ok: true, found: true, isInLastMessage: true, exact: true, attachmentNameMatch: false };
      }
      if (payload.type === "SYNC_TO_PAGE") return { ok: true, found: true, label: "اسلاید ۵" };
      return { ok: true };
    },
  });

  await h.listeners.onTabActivated[0]({ tabId: 3 });
  const resp = await h.dispatchMessage(
    {
      type: "PDF_PAGE_CHANGED",
      filePage: 5,
      printedPage: null,
      totalPages: 20,
      autoContinue: true,
      mode: "slide_prefix",
      offset: 0,
      userInitiated: true,
      fileKey: "pdf-a-key",
      fileName: "Algorithms.pdf",
    },
    { id: h.EXT_ID, url: viewerUrl, tab: { id: 50 } }
  );

  assert.equal(resp.ok, true);
  assert.equal(resp.targetTabId, 2);
  assert.equal(resp.selectionReason, "pdf_name_and_slide_match");
  const probes = h.calls.tabsSendMessage.filter((c) => c.payload.type === "PROBE_SYNC_TO_PAGE");
  const actualSyncs = h.calls.tabsSendMessage.filter((c) => c.payload.type === "SYNC_TO_PAGE");
  assert.equal(probes.length, 2);
  assert.equal(actualSyncs.length, 1);
  assert.equal(actualSyncs[0].tabId, 2);
});

test("Auto binding stays attached to its own PDF and is not reused for a different file", async () => {
  const viewerUrl = "chrome-extension://test-ext-id/viewer.html?file=file%3A%2F%2F%2Fslides.pdf";
  let phase = 0;
  const h = createMockBackgroundHarness({
    initialTabs: [
      { id: 2, active: false, url: "https://gemini.google.com/app/1", title: "PDF A - Gemini" },
      { id: 3, active: true, url: "https://chatgpt.com/c/2", title: "PDF B - ChatGPT" },
      { id: 50, active: false, url: viewerUrl, title: "slides.pdf" },
    ],
    onTabMessage: async (tabId, payload) => {
      if (payload.type === "PROBE_SYNC_TO_PAGE") {
        if (phase === 0) {
          return tabId === 2
            ? { ok: true, found: true, isInLastMessage: true, exact: true, attachmentNameMatch: true }
            : { ok: true, found: true, isInLastMessage: true, exact: true, attachmentNameMatch: false };
        }
        return { ok: true, found: true, isInLastMessage: true, exact: true, attachmentNameMatch: false };
      }
      if (payload.type === "SYNC_TO_PAGE") return { ok: true, found: true };
      return { ok: true };
    },
  });

  await h.listeners.onTabActivated[0]({ tabId: 3 });

  const sendPage = (fileKey, filePage) => h.dispatchMessage(
    {
      type: "PDF_PAGE_CHANGED",
      filePage,
      printedPage: null,
      totalPages: 40,
      autoContinue: true,
      mode: "slide_prefix",
      offset: 0,
      userInitiated: true,
      fileKey,
      fileName: fileKey === "pdf-a" ? "Algorithms.pdf" : "Networks.pdf",
    },
    { id: h.EXT_ID, url: viewerUrl, tab: { id: 50 } }
  );

  const firstPdf = await sendPage("pdf-a", 5);
  assert.equal(firstPdf.targetTabId, 2);

  phase = 1;
  const samePdfAgain = await sendPage("pdf-a", 6);
  assert.equal(samePdfAgain.targetTabId, 2, "same PDF should retain its resolved AI tab");

  phase = 2;
  const differentPdf = await sendPage("pdf-b", 5);
  assert.equal(differentPdf.targetTabId, 3, "a different PDF must not inherit the previous binding");
});

test("background.js works without 'tabs' permission: queries AI tabs and delivers to ONE target tab", async () => {
  const h = createMockBackgroundHarness({
    initialTabs: [
      { id: 1, active: false, url: "https://mybank.example.com/account" },
      { id: 2, active: false, url: "https://gemini.google.com/app/1", title: "Gemini" },
      { id: 3, active: false, url: "https://claude.ai/chat/work", title: "Claude" },
    ],
  });

  // Activate bank tab (url redacted) -> should NOT crash or overwrite lastActiveAiTabId
  await h.listeners.onTabActivated[0]({ tabId: 1 });
  // Activate Gemini tab -> recorded in session
  await h.listeners.onTabActivated[0]({ tabId: 2 });

  const resp = await h.dispatchMessage(
    {
      type: "PDF_PAGE_CHANGED",
      filePage: 5,
      printedPage: 4,
      totalPages: 20,
      autoContinue: true,
      mode: "slide_prefix",
      offset: 0,
      userInitiated: true,
    },
    { id: h.EXT_ID, url: `${h.VIEWER_URL}?file=file%3A%2F%2F%2Fa.pdf`, tab: { id: 50 } }
  );

  assert.equal(resp.ok, true);
  assert.equal(resp.targetTabId, 2);
  // Probe all open AI tabs without side effects, then deliver exactly one real sync.
  const probeCalls = h.calls.tabsSendMessage.filter(
    (call) => call.payload?.type === "PROBE_SYNC_TO_PAGE"
  );
  const syncCalls = h.calls.tabsSendMessage.filter(
    (call) => call.payload?.type === "SYNC_TO_PAGE"
  );
  assert.equal(probeCalls.length, 2);
  assert.equal(syncCalls.length, 1);
  assert.equal(syncCalls[0].tabId, 2);
});

test("background.js rejects untrusted content-script senders and invalid payloads", async () => {
  const h = createMockBackgroundHarness({
    initialTabs: [{ id: 2, active: true, url: "https://chatgpt.com/c/1" }],
  });

  const fromContentScript = await h.dispatchMessage(
    { type: "PDF_PAGE_CHANGED", filePage: 3 },
    { id: h.EXT_ID, url: "https://chatgpt.com/c/1" }
  );
  assert.equal(fromContentScript.ok, false);
  assert.equal(fromContentScript.reason, "untrusted_sender");
  assert.equal(h.calls.tabsSendMessage.length, 0);

  const badPayload = await h.dispatchMessage(
    { type: "PDF_PAGE_CHANGED", filePage: "(a+)+$" },
    { id: h.EXT_ID, url: h.VIEWER_URL }
  );
  assert.equal(badPayload.ok, false);
  assert.equal(badPayload.reason, "invalid_file_page");
});

test("background.js onBeforeNavigate auto-opens local PDFs and prevents Back-button trap", async () => {
  const pdfUrl = "file:///C:/Docs/Slides.pdf";
  const h = createMockBackgroundHarness({
    initialTabs: [
      { id: 10, active: true, url: "https://example.com/" },
    ],
  });

  // 1. Fresh navigation to local PDF -> redirects to viewer.html
  await h.listeners.onBeforeNavigate[0]({
    frameId: 0,
    tabId: 10,
    url: pdfUrl,
    documentLifecycle: "active",
  });
  assert.equal(h.calls.tabsUpdate.length, 1);
  assert.equal(
    h.calls.tabsUpdate[0].props.url,
    `${h.VIEWER_URL}?file=${encodeURIComponent(pdfUrl)}`
  );

  // 2. User presses Back from viewer.html?file=<same pdf> -> MUST NOT redirect again!
  await h.listeners.onBeforeNavigate[0]({
    frameId: 0,
    tabId: 10,
    url: pdfUrl,
    documentLifecycle: "active",
  });
  assert.equal(h.calls.tabsUpdate.length, 1);
});

test("background.js isolates multiple PDF viewers, disconnects pinned tab on close without failover, and relays Auto-continue status", async () => {
  const viewerUrl1 = "chrome-extension://test-ext-id/viewer.html?file=file%3A%2F%2F%2Fa.pdf";
  const viewerUrl2 = "chrome-extension://test-ext-id/viewer.html?file=file%3A%2F%2F%2Fb.pdf";

  const h = createMockBackgroundHarness({
    initialTabs: [
      { id: 2, active: false, url: "https://gemini.google.com/app/1", title: "درس ۱ - Gemini" },
      { id: 3, active: true, url: "https://claude.ai/chat/work", title: "پروژه | Claude" },
      { id: 50, active: false, url: viewerUrl1, title: "a.pdf" },
      { id: 51, active: false, url: viewerUrl2, title: "b.pdf" },
    ],
  });

  // Viewer 50 pins to Gemini (tab 2); Viewer 51 pins to Claude (tab 3)
  const pin50 = await h.dispatchMessage(
    { type: "SET_TARGET_TAB", mode: "pinned", targetTabId: 2 },
    { id: h.EXT_ID, url: viewerUrl1, tab: { id: 50 } }
  );
  assert.equal(pin50.ok, true);
  assert.equal(pin50.binding.mode, "pinned");
  assert.equal(pin50.resolvedTargetId, 2);

  const pin51 = await h.dispatchMessage(
    { type: "SET_TARGET_TAB", mode: "pinned", targetTabId: 3 },
    { id: h.EXT_ID, url: viewerUrl2, tab: { id: 51 } }
  );
  assert.equal(pin51.ok, true);
  assert.equal(pin51.resolvedTargetId, 3);

  // Sync from Viewer 50 goes ONLY to tab 2; Sync from Viewer 51 goes ONLY to tab 3
  await h.dispatchMessage(
    { type: "PDF_PAGE_CHANGED", filePage: 4, mode: "slide_prefix", offset: 0, autoContinue: true },
    { id: h.EXT_ID, url: viewerUrl1, tab: { id: 50 } }
  );
  await h.dispatchMessage(
    { type: "PDF_PAGE_CHANGED", filePage: 8, mode: "slide_prefix", offset: 0, autoContinue: true },
    { id: h.EXT_ID, url: viewerUrl2, tab: { id: 51 } }
  );
  assert.equal(h.calls.tabsSendMessage[0].tabId, 2);
  assert.equal(h.calls.tabsSendMessage[1].tabId, 3);

  // Auto-continue status from tab 2 relays ONLY to Viewer 50 (NOT Viewer 51!)
  h.calls.tabsSendMessage.length = 0;
  const acResp = await h.dispatchMessage(
    { type: "AI_AUTO_CONTINUE_STATUS", phase: "running", maxSlide: 10 },
    { id: h.EXT_ID, tab: { id: 2, url: "https://gemini.google.com/app/1" } }
  );
  assert.equal(acResp.ok, true);
  assert.equal(acResp.notifiedViewers, 1);
  assert.equal(h.calls.tabsSendMessage.length, 1);
  assert.equal(h.calls.tabsSendMessage[0].tabId, 50);
  assert.equal(h.calls.tabsSendMessage[0].payload.type, "VIEWER_AUTO_CONTINUE_STATUS");
  assert.equal(h.calls.tabsSendMessage[0].payload.phase, "running");

  // Close Gemini (tab 2) while Claude (tab 3) remains open
  h.calls.tabsSendMessage.length = 0;
  h.tabs.delete(2);
  h.listeners.onTabRemoved[0](2);
  // Allow async session queue + broadcast promise chain to settle
  await new Promise((r) => setTimeout(r, 20));

  const viewer50Notify = h.calls.tabsSendMessage.find(
    (c) => c.tabId === 50 && c.payload.type === "VIEWER_TABS_STATE"
  );
  assert.ok(viewer50Notify, "Expected viewer 50 to receive disconnect state");
  assert.equal(viewer50Notify.payload.pinnedTargetJustClosed, true);
  assert.equal(viewer50Notify.payload.binding.disconnected, true);
  assert.equal(viewer50Notify.payload.resolvedTargetId, null);

  // Subsequent page flip in Viewer 50 MUST stay disconnected and NEVER send to Claude (tab 3)!
  h.calls.tabsSendMessage.length = 0;
  const syncAfterClose = await h.dispatchMessage(
    { type: "PDF_PAGE_CHANGED", filePage: 5, mode: "slide_prefix", offset: 0, autoContinue: true },
    { id: h.EXT_ID, url: viewerUrl1, tab: { id: 50 } }
  );
  assert.equal(syncAfterClose.ok, false);
  assert.equal(syncAfterClose.reason, "pinned_tab_closed");
  assert.equal(h.calls.tabsSendMessage.length, 0);

  // Viewer 51 pinned to Claude (tab 3) STILL works cleanly
  const sync51 = await h.dispatchMessage(
    { type: "PDF_PAGE_CHANGED", filePage: 9, mode: "slide_prefix", offset: 0, autoContinue: true },
    { id: h.EXT_ID, url: viewerUrl2, tab: { id: 51 } }
  );
  assert.equal(sync51.ok, true);
  assert.equal(sync51.targetTabId, 3);
});

test("background.js routes AI_JUMP_TO_SLIDE strictly to linked viewers and SEND_SLIDE_TO_CHAT with pinned isolation", async () => {
  const viewerUrl1 = "chrome-extension://test-ext-id/viewer.html?file=file%3A%2F%2F%2Fa.pdf";
  const viewerUrl2 = "chrome-extension://test-ext-id/viewer.html?file=file%3A%2F%2F%2Fb.pdf";

  const h = createMockBackgroundHarness({
    initialTabs: [
      { id: 2, active: false, url: "https://gemini.google.com/app/1", title: "درس ۱ - Gemini" },
      { id: 3, active: true, url: "https://claude.ai/chat/2", title: "پروژه | Claude" },
      { id: 50, active: false, url: viewerUrl1, title: "a.pdf" },
      { id: 51, active: false, url: viewerUrl2, title: "b.pdf" },
    ],
  });

  // Pin Viewer 50 -> Gemini (2), Viewer 51 -> Claude (3)
  await h.dispatchMessage(
    { type: "SET_TARGET_TAB", mode: "pinned", targetTabId: 2 },
    { id: h.EXT_ID, url: viewerUrl1, tab: { id: 50 } }
  );
  await h.dispatchMessage(
    { type: "SET_TARGET_TAB", mode: "pinned", targetTabId: 3 },
    { id: h.EXT_ID, url: viewerUrl2, tab: { id: 51 } }
  );

  // Jump from Gemini (tab 2) MUST go ONLY to Viewer 50 (NOT Viewer 51)
  h.calls.tabsSendMessage.length = 0;
  const jumpRes = await h.dispatchMessage(
    { type: "AI_JUMP_TO_SLIDE", slideNum: 12, inFileSlideNum: 14, headingPreview: "اسلاید ۱۲" },
    { id: h.EXT_ID, tab: { id: 2, url: "https://gemini.google.com/app/1" } }
  );
  assert.equal(jumpRes.ok, true);
  assert.equal(jumpRes.deliveredCount, 1);
  assert.equal(h.calls.tabsSendMessage.length, 1);
  assert.equal(h.calls.tabsSendMessage[0].tabId, 50);
  assert.equal(h.calls.tabsSendMessage[0].payload.type, "VIEWER_JUMP_TO_SLIDE");
  assert.equal(h.calls.tabsSendMessage[0].payload.slideNum, 12);

  // Reject AI_JUMP_TO_SLIDE from untrusted origin
  const badJump = await h.dispatchMessage(
    { type: "AI_JUMP_TO_SLIDE", slideNum: 3 },
    { id: h.EXT_ID, tab: { id: 99, url: "https://evil.example.com/" } }
  );
  assert.equal(badJump.ok, false);
  assert.equal(badJump.reason, "untrusted_ai_tab");

  // SEND_SLIDE_TO_CHAT from Viewer 50 routes ONLY to Gemini (2) with autoSend=false default
  h.calls.tabsSendMessage.length = 0;
  const sendRes = await h.dispatchMessage(
    { type: "SEND_SLIDE_TO_CHAT", kind: "text", text: "توضیح ساده‌تر این اسلاید" },
    { id: h.EXT_ID, url: viewerUrl1, tab: { id: 50 } }
  );
  assert.equal(sendRes.ok, true);
  assert.equal(h.calls.tabsSendMessage.length, 1);
  assert.equal(h.calls.tabsSendMessage[0].tabId, 2);
  assert.equal(h.calls.tabsSendMessage[0].payload.type, "INSERT_SLIDE_CONTENT");
  assert.equal(h.calls.tabsSendMessage[0].payload.autoSend, false);

  // Custom continuePrompt is forwarded safely in SYNC_TO_PAGE
  h.calls.tabsSendMessage.length = 0;
  await h.dispatchMessage(
    {
      type: "PDF_PAGE_CHANGED",
      filePage: 6,
      mode: "slide_prefix",
      offset: 0,
      autoContinue: true,
      continuePrompt: "ادامه اسلایدهای بعدی را بگو",
    },
    { id: h.EXT_ID, url: viewerUrl1, tab: { id: 50 } }
  );
  assert.equal(
    h.calls.tabsSendMessage[0].payload.continuePrompt,
    "ادامه اسلایدهای بعدی را بگو"
  );

  // Reject SEND_SLIDE_TO_CHAT from untrusted sender or SVG payload
  const badSend = await h.dispatchMessage(
    { type: "SEND_SLIDE_TO_CHAT", kind: "image", dataUrl: "data:image/svg+xml;base64,PHN2Zz4=" },
    { id: h.EXT_ID, url: viewerUrl1, tab: { id: 50 } }
  );
  assert.equal(badSend.ok, false);
  assert.equal(badSend.reason, "unsupported_image_format");
});

test("background routes SELECT_SYNC_MATCH to the PDF's pinned AI tab", async () => {
  const viewerUrl = "chrome-extension://test-ext-id/viewer.html?file=file%3A%2F%2F%2Fslides.pdf";
  const h = createMockBackgroundHarness({
    initialTabs: [
      { id: 2, active: false, url: "https://gemini.google.com/app/1", title: "Gemini" },
      { id: 3, active: true, url: "https://claude.ai/chat/2", title: "Claude" },
      { id: 50, active: false, url: viewerUrl, title: "slides.pdf" },
    ],
  });

  const pinned = await h.dispatchMessage(
    { type: "SET_TARGET_TAB", mode: "pinned", targetTabId: 2 },
    { id: h.EXT_ID, url: viewerUrl, tab: { id: 50 } }
  );
  assert.equal(pinned.ok, true);

  const response = await h.dispatchMessage(
    { type: "SELECT_SYNC_MATCH", matchIndex: 1, targetTabId: 3, fileKey: "pdfStateV3_test" },
    { id: h.EXT_ID, url: viewerUrl, tab: { id: 50 } }
  );

  assert.equal(response.ok, true);
  assert.equal(response.targetTabId, 2);
  assert.equal(h.calls.tabsSendMessage.length, 1);
  assert.equal(h.calls.tabsSendMessage[0].tabId, 2);
  assert.equal(h.calls.tabsSendMessage[0].payload.type, "SELECT_SYNC_MATCH");
  assert.equal(h.calls.tabsSendMessage[0].payload.matchIndex, 1);
});

test("background forwards syncBasePage unchanged in both PROBE_SYNC_TO_PAGE and SYNC_TO_PAGE", async () => {
  const viewerUrl = "chrome-extension://test-ext-id/viewer.html?file=file%3A%2F%2F%2Fslides.pdf";
  const h = createMockBackgroundHarness({
    initialTabs: [
      { id: 2, active: true, url: "https://gemini.google.com/app/1", title: "Gemini" },
      { id: 50, active: false, url: viewerUrl, title: "slides.pdf" },
    ],
  });

  const resp = await h.dispatchMessage(
    {
      type: "PDF_PAGE_CHANGED",
      filePage: 20,
      totalPages: 21,
      syncBasePage: 19,
      mode: "slide_prefix",
      offset: 0,
      autoContinue: false,
      userInitiated: true,
      fileKey: "pdf-base-19",
      fileName: "lecture.pdf",
    },
    { id: h.EXT_ID, url: viewerUrl, tab: { id: 50 } }
  );

  assert.equal(resp.ok, true);
  const probe = h.calls.tabsSendMessage.find((c) => c.payload.type === "PROBE_SYNC_TO_PAGE");
  const sync = h.calls.tabsSendMessage.find((c) => c.payload.type === "SYNC_TO_PAGE");
  assert.equal(probe.payload.syncBasePage, 19);
  assert.equal(sync.payload.syncBasePage, 19);
});