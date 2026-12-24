/* global importScripts, chrome */
importScripts(
  "src/shared/validation.js",
  "src/shared/tab-binding.js",
  "src/shared/slide-actions.js",
  "src/shared/ai-tab-ranking.js",
);

const V = globalThis.AISlideSyncValidation;
const TB = globalThis.AISlideSyncTabBinding;
const SA = globalThis.AISlideSyncSlideActions;
const AR = globalThis.AISlideSyncAiTabRanking;
const VIEWER_URL = chrome.runtime.getURL("viewer.html");
const SESSION_STATE_KEY = "aiSlideSyncSessionV2";

let cachedAutoOpen = null;
let sessionQueue = Promise.resolve();

function createEmptySessionState() {
  return {
    lastActiveAiTabId: null,
    lastDeliveredByTab: {},
    bindingsByViewerTab: {},
    autoContinueActiveByAiTab: {},
  };
}

async function readSessionState() {
  if (!chrome.storage?.session) {
    return createEmptySessionState();
  }
  try {
    const data = await chrome.storage.session.get(SESSION_STATE_KEY);
    const stored = data?.[SESSION_STATE_KEY];
    if (!stored || typeof stored !== "object") {
      return createEmptySessionState();
    }
    return {
      lastActiveAiTabId:
        typeof stored.lastActiveAiTabId === "number"
          ? stored.lastActiveAiTabId
          : null,
      lastDeliveredByTab:
        stored.lastDeliveredByTab &&
        typeof stored.lastDeliveredByTab === "object"
          ? { ...stored.lastDeliveredByTab }
          : {},
      bindingsByViewerTab:
        stored.bindingsByViewerTab &&
        typeof stored.bindingsByViewerTab === "object"
          ? { ...stored.bindingsByViewerTab }
          : {},
      autoContinueActiveByAiTab:
        stored.autoContinueActiveByAiTab &&
        typeof stored.autoContinueActiveByAiTab === "object"
          ? { ...stored.autoContinueActiveByAiTab }
          : {},
    };
  } catch {
    return createEmptySessionState();
  }
}

async function writeSessionState(state) {
  if (!chrome.storage?.session) return;
  try {
    await chrome.storage.session.set({ [SESSION_STATE_KEY]: state });
  } catch {
    // Ignore transient session storage errors
  }
}

function updateSessionState(mutator) {
  const run = sessionQueue.then(async () => {
    const state = await readSessionState();
    const result = await mutator(state);
    await writeSessionState(state);
    return result;
  });
  sessionQueue = run.catch(() => {});
  return run;
}

function buildViewerUrl(pdfUrl) {
  return `${VIEWER_URL}?file=${encodeURIComponent(pdfUrl)}`;
}

async function isAutoOpenEnabled() {
  if (typeof cachedAutoOpen === "boolean") {
    return cachedAutoOpen;
  }
  try {
    const { autoOpen } = await chrome.storage.local.get("autoOpen");
    cachedAutoOpen = autoOpen !== false; // پیش‌فرض: فعال
    return cachedAutoOpen;
  } catch {
    return true;
  }
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.autoOpen) {
    cachedAutoOpen = changes.autoOpen.newValue !== false;
  }
});

isAutoOpenEnabled().catch(() => {});

// وقتی یک PDF محلی در تب باز می‌شود، خودکار در نمایشگر همگام باز شود
// با جلوگیری از تله دکمه Back وقتی کاربر از viewer.html به همان فایل برمی‌گردد
chrome.webNavigation.onBeforeNavigate.addListener(
  async (details) => {
    if (details.frameId !== 0) return;
    if (typeof details.tabId !== "number" || details.tabId < 0) return;
    if (details.documentLifecycle === "prerender") return;
    if (!V.isLocalPdfUrl(details.url)) return;

    const autoOpenEnabled = await isAutoOpenEnabled();
    if (!autoOpenEnabled) return;

    let currentTabUrl = "";
    try {
      const tab = await chrome.tabs.get(details.tabId);
      currentTabUrl = typeof tab?.url === "string" ? tab.url : "";
    } catch {
      return;
    }

    const shouldRedirect = V.shouldAutoRedirectLocalPdf({
      targetUrl: details.url,
      currentTabUrl,
      viewerBaseUrl: VIEWER_URL,
      autoOpenEnabled,
    });

    if (!shouldRedirect) return;

    try {
      await chrome.tabs.update(details.tabId, {
        url: buildViewerUrl(details.url),
      });
    } catch {
      // Tab closed or navigated away before update completed
    }
  },
  { url: [{ schemes: ["file"] }] },
);

chrome.action.onClicked.addListener((tab) => {
  if (tab && typeof tab.id === "number" && V.isLocalPdfUrl(tab.url)) {
    chrome.tabs
      .update(tab.id, { url: buildViewerUrl(tab.url) })
      .catch(() => {});
  } else {
    chrome.tabs.create({ url: VIEWER_URL }).catch(() => {});
  }
});

async function queryUniqueAiTabs() {
  const tabs = await chrome.tabs.query({ url: [...V.AI_URLS] });
  const byId = new Map();
  for (const tab of tabs) {
    if (
      typeof tab.id === "number" &&
      V.isSupportedAiUrl(tab.url) &&
      !byId.has(tab.id)
    ) {
      byId.set(tab.id, tab);
    }
  }
  return Array.from(byId.values());
}

async function queryOpenViewerTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: `${VIEWER_URL}*` });
    return tabs.filter((t) => typeof t.id === "number");
  } catch {
    return [];
  }
}

function buildViewerSnapshot(viewerTabId, aiTabs, session) {
  const rawBinding =
    viewerTabId !== null
      ? session.bindingsByViewerTab[String(viewerTabId)]
      : null;
  const binding = TB.normalizeBinding(rawBinding);

  // If pinned tab disappeared between restarts, surface explicit disconnected state
  if (
    binding.mode === "pinned" &&
    !binding.disconnected &&
    binding.targetAiTabId !== null &&
    !aiTabs.some((t) => t.id === binding.targetAiTabId)
  ) {
    binding.disconnected = true;
    binding.disconnectedReason = "pinned_tab_closed";
  }

  const resolved = TB.resolveTargetForViewer({
    binding,
    aiTabs,
    lastActiveAiTabId: session.lastActiveAiTabId,
  });

  const resolvedTargetId = resolved.ok ? resolved.target.id : null;
  const autoContinueRunning = Boolean(
    resolvedTargetId !== null &&
    session.autoContinueActiveByAiTab[String(resolvedTargetId)]?.active,
  );

  return {
    ok: true,
    viewerTabId,
    tabs: aiTabs.map(TB.formatAiTabSummary),
    binding,
    resolvedTargetId,
    resolvedReason: resolved.ok ? null : resolved.reason,
    autoContinueRunning,
  };
}

async function broadcastViewerTabsState({
  closedTabId = null,
  affectedPinnedViewers = [],
} = {}) {
  const viewerTabs = await queryOpenViewerTabs();
  if (viewerTabs.length === 0) return;

  const [aiTabs, session] = await Promise.all([
    queryUniqueAiTabs(),
    readSessionState(),
  ]);

  const affectedSet = new Set(affectedPinnedViewers);

  for (const vTab of viewerTabs) {
    const snapshot = buildViewerSnapshot(vTab.id, aiTabs, session);
    chrome.tabs
      .sendMessage(vTab.id, {
        type: "VIEWER_TABS_STATE",
        ...snapshot,
        closedTabId,
        pinnedTargetJustClosed: affectedSet.has(vTab.id),
      })
      .catch(() => {});
  }
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.url && V.isSupportedAiUrl(tab.url)) {
      await updateSessionState((state) => {
        state.lastActiveAiTabId = tabId;
      });
      await broadcastViewerTabsState();
    }
  } catch {
    // Tab closed before get() resolved
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const isAiTab = Boolean(tab?.url && V.isSupportedAiUrl(tab.url));

  if (changeInfo.status === "loading" || typeof changeInfo.url === "string") {
    updateSessionState((state) => {
      delete state.lastDeliveredByTab[String(tabId)];
      if (state.autoContinueActiveByAiTab[String(tabId)]) {
        delete state.autoContinueActiveByAiTab[String(tabId)];
      }
    }).catch(() => {});
  }

  if (
    isAiTab &&
    (typeof changeInfo.title === "string" ||
      typeof changeInfo.url === "string" ||
      changeInfo.status === "complete")
  ) {
    broadcastViewerTabsState().catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  updateSessionState((state) => {
    const key = String(tabId);
    delete state.lastDeliveredByTab[key];
    delete state.autoContinueActiveByAiTab[key];

    if (state.lastActiveAiTabId === tabId) {
      state.lastActiveAiTabId = null;
    }

    return TB.applyTabRemovedToBindings(state.bindingsByViewerTab, tabId);
  })
    .then((affectedPinnedViewers) =>
      broadcastViewerTabsState({
        closedTabId: tabId,
        affectedPinnedViewers: affectedPinnedViewers || [],
      }),
    )
    .catch(() => {});
});

async function handleGetAiTabs(sender) {
  if (!V.isTrustedViewerSender(sender, chrome.runtime.id, VIEWER_URL)) {
    return { ok: false, reason: "untrusted_sender" };
  }
  const viewerTabId =
    typeof sender?.tab?.id === "number" ? sender.tab.id : null;
  const [aiTabs, session] = await Promise.all([
    queryUniqueAiTabs(),
    readSessionState(),
  ]);

  const snapshot = buildViewerSnapshot(viewerTabId, aiTabs, session);

  // Persist detected disconnection if a pinned tab went away while SW was asleep
  if (
    viewerTabId !== null &&
    snapshot.binding.mode === "pinned" &&
    snapshot.binding.disconnected &&
    !session.bindingsByViewerTab[String(viewerTabId)]?.disconnected
  ) {
    await updateSessionState((state) => {
      state.bindingsByViewerTab[String(viewerTabId)] = snapshot.binding;
    });
  }

  return snapshot;
}

async function handleSetTargetTab(msg, sender) {
  if (!V.isTrustedViewerSender(sender, chrome.runtime.id, VIEWER_URL)) {
    return { ok: false, reason: "untrusted_sender" };
  }
  const viewerTabId =
    typeof sender?.tab?.id === "number" ? sender.tab.id : null;
  if (viewerTabId === null) {
    return { ok: false, reason: "missing_viewer_tab_id" };
  }

  const mode = msg.mode === "pinned" ? "pinned" : "auto";
  const targetTabId =
    typeof msg.targetTabId === "number" ? msg.targetTabId : null;
  const setRes = TB.setViewerTargetMode(mode, targetTabId);
  if (!setRes.ok) {
    return { ok: false, reason: setRes.reason };
  }

  const aiTabs = await queryUniqueAiTabs();
  if (mode === "pinned" && !aiTabs.some((t) => t.id === targetTabId)) {
    return { ok: false, reason: "pinned_tab_closed" };
  }

  await updateSessionState((state) => {
    state.bindingsByViewerTab[String(viewerTabId)] = setRes.binding;
    if (targetTabId !== null) {
      delete state.lastDeliveredByTab[String(targetTabId)];
    }
  });

  const session = await readSessionState();
  return buildViewerSnapshot(viewerTabId, aiTabs, session);
}

async function probeAllAiTabs(aiTabs, payload) {
  const probeMessage = {
    type: "PROBE_SYNC_TO_PAGE",
    filePage: payload.filePage,
    printedPage: payload.printedPage,
    totalPages: payload.totalPages,
    mode: payload.mode,
    offset: payload.offset,
    syncBasePage: payload.syncBasePage,
    fileKey: payload.fileKey,
    fileName: payload.fileName,
  };

  return Promise.all(
    aiTabs.map(async (tab) => {
      try {
        const probe = await chrome.tabs.sendMessage(tab.id, probeMessage);
        return {
          tab,
          probe: probe && typeof probe === "object" ? probe : null,
        };
      } catch {
        // A tab may still be loading or may not have the current content script.
        return { tab, probe: null };
      }
    }),
  );
}

async function handlePdfPageChanged(rawMsg, sender) {
  if (!V.isTrustedViewerSender(sender, chrome.runtime.id, VIEWER_URL)) {
    return { ok: false, reason: "untrusted_sender" };
  }

  const parsed = V.validatePageChangedMessage(rawMsg);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }

  const payload = parsed.data;
  const viewerTabId =
    typeof sender?.tab?.id === "number" ? sender.tab.id : null;

  const [aiTabs, session] = await Promise.all([
    queryUniqueAiTabs(),
    readSessionState(),
  ]);

  const binding = TB.normalizeBinding(
    viewerTabId !== null
      ? session.bindingsByViewerTab[String(viewerTabId)]
      : null,
  );

  let target = null;
  let selectedProbe = null;
  let selectionReason = "fallback";

  // Pinned mode is an explicit user choice and must never silently fail over.
  // Auto mode probes all open AI tabs without scrolling, typing, or sending.
  if (binding.mode === "pinned" || payload.targetTabId !== null) {
    const resolved = TB.resolveTargetForViewer({
      binding,
      aiTabs,
      lastActiveAiTabId: session.lastActiveAiTabId,
      requestedTabId: payload.targetTabId,
    });

    if (!resolved.ok || !resolved.target) {
      if (
        viewerTabId !== null &&
        binding.mode === "pinned" &&
        resolved.reason === "pinned_tab_closed" &&
        !binding.disconnected
      ) {
        await updateSessionState((state) => {
          const b = TB.normalizeBinding(
            state.bindingsByViewerTab[String(viewerTabId)],
          );
          b.disconnected = true;
          b.disconnectedReason = "pinned_tab_closed";
          state.bindingsByViewerTab[String(viewerTabId)] = b;
        });
      }
      return {
        ok: false,
        reason: resolved.reason || "no_ai_tab",
        binding,
      };
    }

    target = resolved.target;
    selectionReason = binding.mode === "pinned" ? "pinned" : "explicit_target";
  } else {
    const probes = await probeAllAiTabs(aiTabs, payload);
    const boundTabForThisPdf =
      payload.fileKey && binding.lastResolvedFileKey === payload.fileKey
        ? binding.lastResolvedAiTabId
        : null;
    const ranked = AR.pickBestProbeCandidate(probes, {
      boundTabId: boundTabForThisPdf,
      lastActiveAiTabId: session.lastActiveAiTabId,
    });

    if (ranked) {
      target = ranked.tab;
      selectedProbe = ranked.probe;
      selectionReason = ranked.reason;
    } else {
      // If no content/filename evidence exists yet, preserve the viewer's own
      // previous binding before falling back to the last focused AI tab.
      const fallbackBinding = {
        ...binding,
        lastResolvedAiTabId: boundTabForThisPdf,
      };
      const resolved = TB.resolveTargetForViewer({
        binding: fallbackBinding,
        aiTabs,
        lastActiveAiTabId: session.lastActiveAiTabId,
      });
      if (!resolved.ok || !resolved.target) {
        return {
          ok: false,
          reason: resolved.reason || "no_ai_tab",
          binding,
          probedTabs: probes.length,
        };
      }
      target = resolved.target;
      selectionReason =
        boundTabForThisPdf === target.id
          ? "previous_viewer_binding_for_same_pdf"
          : "recent_active_fallback";
    }
  }

  if (!target) {
    return { ok: false, reason: "no_ai_tab", binding };
  }

  const signature = V.buildSyncSignature(payload);
  const prevSig = session.lastDeliveredByTab[String(target.id)];
  const autoContinueRunning = Boolean(
    session.autoContinueActiveByAiTab[String(target.id)]?.active,
  );

  if (!payload.force && !payload.userInitiated && prevSig === signature) {
    return {
      ok: true,
      skipped: true,
      targetTabId: target.id,
      targetSummary: TB.formatAiTabSummary(target),
      platform: V.getPlatformFromUrl(target.url),
      autoContinueRunning,
      selectionReason,
      probeResult: selectedProbe,
    };
  }

  const outgoing = {
    type: "SYNC_TO_PAGE",
    filePage: payload.filePage,
    printedPage: payload.printedPage,
    totalPages: payload.totalPages,
    autoContinue: payload.autoContinue,
    continuePrompt: SA.resolveContinuePrompt(payload.continuePrompt),
    mode: payload.mode,
    offset: payload.offset,
    scrollOffsetPx: payload.scrollOffsetPx,
    syncBasePage: payload.syncBasePage,
    userInitiated: payload.userInitiated,
    fileKey: payload.fileKey,
    fileName: payload.fileName,
  };

  try {
    const syncResult = await chrome.tabs.sendMessage(target.id, outgoing);
    await updateSessionState((state) => {
      state.lastDeliveredByTab[String(target.id)] = signature;
      if (viewerTabId !== null) {
        const nextBinding = TB.normalizeBinding(
          state.bindingsByViewerTab[String(viewerTabId)],
        );
        nextBinding.lastResolvedAiTabId = target.id;
        nextBinding.lastResolvedFileKey = payload.fileKey || null;
        state.bindingsByViewerTab[String(viewerTabId)] = nextBinding;
      }
    });

    return {
      ok: true,
      targetTabId: target.id,
      targetTitle: target.title || "",
      targetSummary: TB.formatAiTabSummary(target),
      platform: V.getPlatformFromUrl(target.url),
      syncResult: syncResult || null,
      autoContinueRunning,
      selectionReason,
      probeResult: selectedProbe,
    };
  } catch (err) {
    return {
      ok: false,
      targetTabId: target.id,
      targetSummary: TB.formatAiTabSummary(target),
      reason: err?.message || "message_delivery_failed",
      selectionReason,
    };
  }
}

async function handleAutoContinueStatus(rawMsg, sender) {
  if (!sender || sender.id !== chrome.runtime.id) {
    return { ok: false, reason: "untrusted_sender" };
  }
  const aiTabId = typeof sender?.tab?.id === "number" ? sender.tab.id : null;
  if (aiTabId === null || !V.isSupportedAiUrl(sender?.tab?.url || "")) {
    return { ok: false, reason: "untrusted_ai_tab" };
  }

  const parsed = TB.validateAutoContinueStatusMessage(rawMsg);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }

  const statusData = parsed.data;
  const linkedViewers = await updateSessionState((state) => {
    if (statusData.phase === "running") {
      state.autoContinueActiveByAiTab[String(aiTabId)] = {
        active: true,
        maxSlide: statusData.maxSlide,
      };
    } else {
      delete state.autoContinueActiveByAiTab[String(aiTabId)];
    }
    return TB.findViewerTabsLinkedToAiTab(state.bindingsByViewerTab, aiTabId);
  });

  for (const viewerTabId of linkedViewers || []) {
    chrome.tabs
      .sendMessage(viewerTabId, {
        type: "VIEWER_AUTO_CONTINUE_STATUS",
        aiTabId,
        ...statusData,
      })
      .catch(() => {});
  }

  return { ok: true, notifiedViewers: (linkedViewers || []).length };
}

async function handleAiJumpToSlide(rawMsg, sender) {
  if (!sender || sender.id !== chrome.runtime.id) {
    return { ok: false, reason: "untrusted_sender" };
  }
  const aiTabId = typeof sender?.tab?.id === "number" ? sender.tab.id : null;
  if (aiTabId === null || !V.isSupportedAiUrl(sender?.tab?.url || "")) {
    return { ok: false, reason: "untrusted_ai_tab" };
  }

  const parsed = SA.validateAiJumpMessage(rawMsg);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }

  const [openViewers, aiTabs, session] = await Promise.all([
    queryOpenViewerTabs(),
    queryUniqueAiTabs(),
    readSessionState(),
  ]);

  const targetViewerIds = [];
  for (const vTab of openViewers) {
    const binding = TB.normalizeBinding(
      session.bindingsByViewerTab[String(vTab.id)],
    );

    if (binding.mode === "pinned") {
      if (!binding.disconnected && binding.targetAiTabId === aiTabId) {
        targetViewerIds.push(vTab.id);
      }
      continue;
    }

    // Auto mode: match if bound to this AI tab, or if not yet synced and auto-resolves to it
    if (binding.lastResolvedAiTabId === aiTabId) {
      targetViewerIds.push(vTab.id);
    } else if (binding.lastResolvedAiTabId === null) {
      const resolved = TB.resolveTargetForViewer({
        binding,
        aiTabs,
        lastActiveAiTabId: session.lastActiveAiTabId,
      });
      if (resolved.ok && resolved.target?.id === aiTabId) {
        targetViewerIds.push(vTab.id);
      }
    }
  }

  if (targetViewerIds.length === 0) {
    return { ok: false, deliveredCount: 0, reason: "no_linked_viewer" };
  }

  let deliveredCount = 0;
  for (const viewerTabId of targetViewerIds) {
    try {
      const res = await chrome.tabs.sendMessage(viewerTabId, {
        type: "VIEWER_JUMP_TO_SLIDE",
        aiTabId,
        ...parsed.data,
      });
      if (res?.ok !== false) {
        deliveredCount += 1;
      }
    } catch {
      // Viewer tab may be reloading or closed
    }
  }

  return {
    ok: deliveredCount > 0,
    deliveredCount,
    reason: deliveredCount > 0 ? null : "viewer_unreachable",
  };
}

async function handleSelectSyncMatch(rawMsg, sender) {
  if (!V.isTrustedViewerSender(sender, chrome.runtime.id, VIEWER_URL)) {
    return { ok: false, reason: "untrusted_sender" };
  }
  if (
    !Number.isSafeInteger(rawMsg.matchIndex) ||
    rawMsg.matchIndex < 0 ||
    rawMsg.matchIndex > 1000 ||
    typeof rawMsg.fileKey !== "string" ||
    rawMsg.fileKey.length < 1 ||
    rawMsg.fileKey.length > 128
  ) {
    return { ok: false, reason: "invalid_match_selection" };
  }

  const viewerTabId =
    typeof sender?.tab?.id === "number" ? sender.tab.id : null;
  if (viewerTabId === null)
    return { ok: false, reason: "missing_viewer_tab_id" };

  const [aiTabs, session] = await Promise.all([
    queryUniqueAiTabs(),
    readSessionState(),
  ]);
  const binding = TB.normalizeBinding(
    session.bindingsByViewerTab[String(viewerTabId)],
  );
  let target = null;

  if (binding.mode === "pinned") {
    const pinned = TB.resolveTargetForViewer({
      binding,
      aiTabs,
      lastActiveAiTabId: session.lastActiveAiTabId,
    });
    if (!pinned.ok || !pinned.target) {
      return { ok: false, reason: pinned.reason || "pinned_tab_closed" };
    }
    target = pinned.target;
  } else {
    // Prefer the AI tab that was actually selected for this exact PDF, not the
    // most recently-focused AI tab (which may belong to another open PDF).
    if (
      binding.lastResolvedFileKey === rawMsg.fileKey &&
      binding.lastResolvedAiTabId !== null
    ) {
      target =
        aiTabs.find((tab) => tab.id === binding.lastResolvedAiTabId) || null;
    }
    if (!target && Number.isSafeInteger(rawMsg.targetTabId)) {
      target = aiTabs.find((tab) => tab.id === rawMsg.targetTabId) || null;
    }
    if (!target) {
      const resolved = TB.resolveTargetForViewer({
        binding,
        aiTabs,
        lastActiveAiTabId: session.lastActiveAiTabId,
      });
      if (resolved.ok) target = resolved.target;
    }
  }

  if (!target) return { ok: false, reason: "no_ai_tab" };

  try {
    const result = await chrome.tabs.sendMessage(target.id, {
      type: "SELECT_SYNC_MATCH",
      matchIndex: rawMsg.matchIndex,
      fileKey: rawMsg.fileKey,
    });
    return {
      ...(result && typeof result === "object" ? result : { ok: false }),
      targetTabId: target.id,
      targetSummary: TB.formatAiTabSummary(target),
      result: result && typeof result === "object" ? result : null,
    };
  } catch (err) {
    return {
      ok: false,
      targetTabId: target.id,
      targetSummary: TB.formatAiTabSummary(target),
      reason: err?.message || "message_delivery_failed",
    };
  }
}

async function handleSendSlideToChat(rawMsg, sender) {
  if (!V.isTrustedViewerSender(sender, chrome.runtime.id, VIEWER_URL)) {
    return { ok: false, fallbackNeeded: false, reason: "untrusted_sender" };
  }

  const parsed = SA.validateSendSlideMessage(rawMsg);
  if (!parsed.ok) {
    return { ok: false, fallbackNeeded: false, reason: parsed.reason };
  }

  const viewerTabId =
    typeof sender?.tab?.id === "number" ? sender.tab.id : null;
  const [aiTabs, session] = await Promise.all([
    queryUniqueAiTabs(),
    readSessionState(),
  ]);

  const binding = TB.normalizeBinding(
    viewerTabId !== null
      ? session.bindingsByViewerTab[String(viewerTabId)]
      : null,
  );

  const resolved = TB.resolveTargetForViewer({
    binding,
    aiTabs,
    lastActiveAiTabId: session.lastActiveAiTabId,
  });

  if (!resolved.ok || !resolved.target) {
    return {
      ok: false,
      fallbackNeeded: true,
      reason: resolved.reason || "no_ai_tab",
    };
  }

  const target = resolved.target;
  try {
    const res = await chrome.tabs.sendMessage(target.id, {
      type: "INSERT_SLIDE_CONTENT",
      ...parsed.data,
    });
    return {
      ...(res && typeof res === "object"
        ? res
        : { ok: false, fallbackNeeded: true }),
      targetTabId: target.id,
      targetSummary: TB.formatAiTabSummary(target),
    };
  } catch (err) {
    return {
      ok: false,
      fallbackNeeded: true,
      targetTabId: target.id,
      targetSummary: TB.formatAiTabSummary(target),
      reason: err?.message || "message_delivery_failed",
    };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.type === "PDF_PAGE_CHANGED") {
    handlePdfPageChanged(msg, sender)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, reason: "internal_error" }));
    return true;
  }

  if (msg.type === "SELECT_SYNC_MATCH") {
    handleSelectSyncMatch(msg, sender)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, reason: "internal_error" }));
    return true;
  }

  if (msg.type === "GET_AI_TABS") {
    handleGetAiTabs(sender)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, reason: "internal_error" }));
    return true;
  }

  if (msg.type === "SET_TARGET_TAB") {
    handleSetTargetTab(msg, sender)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, reason: "internal_error" }));
    return true;
  }

  if (msg.type === "AI_AUTO_CONTINUE_STATUS") {
    handleAutoContinueStatus(msg, sender)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, reason: "internal_error" }));
    return true;
  }

  if (msg.type === "AI_JUMP_TO_SLIDE") {
    handleAiJumpToSlide(msg, sender)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, reason: "internal_error" }));
    return true;
  }

  if (msg.type === "SEND_SLIDE_TO_CHAT") {
    handleSendSlideToChat(msg, sender)
      .then((res) => sendResponse(res))
      .catch(() =>
        sendResponse({
          ok: false,
          fallbackNeeded: true,
          reason: "internal_error",
        }),
      );
    return true;
  }

  return false;
});
