const test = require("node:test");
const assert = require("node:assert/strict");

const TB = require("../src/shared/tab-binding.js");

test("resolveTargetForViewer isolates per-viewer pinned bindings and NEVER fails over when pinned tab closes", () => {
  const aiTabs = [
    { id: 10, active: false, url: "https://gemini.google.com/app/a", title: "درس ۱ - Gemini" },
    { id: 20, active: true, url: "https://claude.ai/chat/b", title: "کار پروژه | Claude" },
  ];

  // Viewer 1 pinned to tab 10
  const b1 = TB.setViewerTargetMode("pinned", 10).binding;
  const r1 = TB.resolveTargetForViewer({
    binding: b1,
    aiTabs,
    lastActiveAiTabId: 20,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.target.id, 10);

  // Now tab 10 is closed; only tab 20 remains open
  const bindings = { "101": b1, "102": TB.setViewerTargetMode("pinned", 20).binding };
  const affected = TB.applyTabRemovedToBindings(bindings, 10);
  assert.deepEqual(affected, [101]);
  assert.equal(bindings["101"].disconnected, true);
  assert.equal(bindings["101"].disconnectedReason, "pinned_tab_closed");
  assert.equal(bindings["102"].disconnected, false);

  // Viewer 1 MUST stay disconnected and NEVER hijack tab 20!
  const remainingTabs = [aiTabs[1]];
  const r1AfterClose = TB.resolveTargetForViewer({
    binding: bindings["101"],
    aiTabs: remainingTabs,
    lastActiveAiTabId: 20,
  });
  assert.equal(r1AfterClose.ok, false);
  assert.equal(r1AfterClose.target, null);
  assert.equal(r1AfterClose.reason, "pinned_tab_closed");

  // Viewer 2 pinned to tab 20 continues working unaffected
  const r2AfterClose = TB.resolveTargetForViewer({
    binding: bindings["102"],
    aiTabs: remainingTabs,
    lastActiveAiTabId: 20,
  });
  assert.equal(r2AfterClose.ok, true);
  assert.equal(r2AfterClose.target.id, 20);
});

test("resolveTargetForViewer in auto mode chooses most recent active AI tab and disconnects if none open", () => {
  const binding = TB.createDefaultBinding();
  const aiTabs = [
    { id: 10, active: false, url: "https://gemini.google.com/app/a" },
    { id: 20, active: true, url: "https://chatgpt.com/c/1" },
  ];

  const autoRes = TB.resolveTargetForViewer({
    binding,
    aiTabs,
    lastActiveAiTabId: 10,
  });
  assert.equal(autoRes.ok, true);
  assert.equal(autoRes.target.id, 10);
  assert.equal(autoRes.mode, "auto");

  const emptyRes = TB.resolveTargetForViewer({
    binding,
    aiTabs: [],
    lastActiveAiTabId: 10,
  });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.reason, "no_ai_tab");
});

test("findViewerTabsLinkedToAiTab only notifies viewers actively targeting that AI tab", () => {
  const bindings = {
    "101": {
      mode: "pinned",
      targetAiTabId: 10,
      disconnected: false,
      disconnectedReason: null,
      lastResolvedAiTabId: 10,
    },
    "102": {
      mode: "pinned",
      targetAiTabId: 10,
      disconnected: true,
      disconnectedReason: "pinned_tab_closed",
      lastResolvedAiTabId: null,
    },
    "103": {
      mode: "auto",
      targetAiTabId: null,
      disconnected: false,
      disconnectedReason: null,
      lastResolvedAiTabId: 10,
    },
    "104": {
      mode: "pinned",
      targetAiTabId: 20,
      disconnected: false,
      disconnectedReason: null,
      lastResolvedAiTabId: 20,
    },
  };

  assert.deepEqual(TB.findViewerTabsLinkedToAiTab(bindings, 10), [101, 103]);
  assert.deepEqual(TB.findViewerTabsLinkedToAiTab(bindings, 20), [104]);
});

test("formatAiTabSummary strips redundant platform suffixes and truncates cleanly", () => {
  const s1 = TB.formatAiTabSummary({
    id: 5,
    url: "https://chatgpt.com/c/abc",
    title: "تحلیل فصل سوم شبکه‌های کامپیوتری پیشرفته - ChatGPT",
    active: true,
  });
  assert.equal(s1.platform, "chatgpt");
  assert.equal(s1.platformLabel, "ChatGPT");
  assert.equal(s1.shortTitle.endsWith("…"), true);
  assert.equal(s1.label.startsWith("ChatGPT — "), true);

  const s2 = TB.formatAiTabSummary({
    id: 6,
    url: "https://gemini.google.com/app",
    title: "Gemini",
    active: false,
  });
  assert.equal(s2.label, "Gemini — گفت‌وگوی فعال");
});

test("validateAutoContinueStatusMessage accepts only strict phases and safe fields", () => {
  const ok = TB.validateAutoContinueStatusMessage({
    phase: "running",
    maxSlide: 12,
    label: "اسلاید 12",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.data.phase, "running");
  assert.equal(ok.data.maxSlide, 12);

  assert.equal(
    TB.validateAutoContinueStatusMessage({ phase: "hacked" }).ok,
    false
  );
});

test("validateAutoContinueStatusMessage preserves duplicate-match metadata safely", () => {
  const valid = TB.validateAutoContinueStatusMessage({
    phase: "idle",
    maxSlide: 12,
    found: true,
    matchCount: 3,
    matchIndex: 2,
    filePage: 8,
    fileKey: "pdfStateV3_test",
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.data.matchCount, 3);
  assert.equal(valid.data.matchIndex, 2);
  assert.equal(valid.data.filePage, 8);
  assert.equal(valid.data.fileKey, "pdfStateV3_test");

  const unsafe = TB.validateAutoContinueStatusMessage({
    phase: "idle", matchCount: 999999, matchIndex: -4, filePage: "8", fileKey: "x".repeat(200),
  });
  assert.equal(unsafe.ok, true);
  assert.equal(unsafe.data.matchCount, 1000);
  assert.equal(unsafe.data.matchIndex, 0);
  assert.equal(unsafe.data.filePage, null);
  assert.equal(unsafe.data.fileKey.length, 128);
});

