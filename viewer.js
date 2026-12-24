import * as pdfjsLib from "./lib/pdf.mjs";

const V = globalThis.AISlideSyncValidation;
const P = globalThis.AISlideSyncPrintedNumber;
const TB = globalThis.AISlideSyncTabBinding;
const S = globalThis.AISlideSyncPdfSearch;
const SA = globalThis.AISlideSyncSlideActions;

pdfjsLib.GlobalWorkerOptions.workerSrc =
  chrome.runtime.getURL("lib/pdf.worker.mjs");

const MAX_CANVAS_PIXELS = 16_777_216; // 4096 x 4096 (~64MB RGBA cap)
const MAX_STORED_FILES = 150;
const STATE_INDEX_KEY = "pdfStateIndexV3";
const ANTI_LOOP_WINDOW_MS = 900;

let pdfDoc = null;
let currentLoadingTask = null;
let loadGeneration = 0;
let renderSeq = 0;
let currentPage = 1;
let syncBasePage = 1;
let currentScale = 1.25;
let fitWidthMode = true;
let activeRenderTask = null;
let activeTextLayer = null;
let currentStorageKey = null;
let syncTimer = null;
let resizeTimer = null;
let searchDebounceTimer = null;
let toastTimer = null;
let wheelLock = false;
let dragDepth = 0;
let lastPrintedPage = null;
let suppressSyncUntil = 0;

// Per-document search & printed-number caches
const pageSpansCache = new Map(); // pageNum -> Array<{ str, hasEOL }>
const pageIndexCache = new Map(); // pageNum -> { normText, charMap }
const printedToFileMap = new Map(); // printedNum -> filePage
const fileToPrintedMap = new Map(); // filePage -> printedNum | null
let searchSeq = 0;
let searchQuery = "";
let globalSearchMatches = []; // Array<{ pageNum, matchIndexOnPage, segments }>
let matchesByPage = new Map(); // pageNum -> Array<{ matchIndexOnPage, segments }>
let activeGlobalMatchIndex = -1;
let pendingScrollToActiveMatch = false;

// Target AI tab, custom prompt, and status indicator state
let aiTabsList = [];
let currentBinding = TB.createDefaultBinding();
let currentResolvedTargetId = null;
let currentStatusState = "disconnected";
let currentStatusDetail = "هیچ تب هوش مصنوعی باز نیست";
let lastMatchOutcome = null; // { targetTabId, found, label } | null
let lastRenderedSelectKey = "";
let savedContinuePrompt = SA.DEFAULT_CONTINUE_PROMPT;
const SLIDE_PROMPTS_STORAGE_KEY = "slidePromptsV1";
let slidePrompts = SA.createDefaultSlidePrompts();
let editingSlidePromptId = null;

// DOM references
const pageWrapper = document.getElementById("pageWrapper");
const canvas = document.getElementById("pdfCanvas");
const ctx = canvas.getContext("2d", { alpha: false });
const textLayerEl = document.getElementById("textLayer");
const container = document.getElementById("viewerContainer");
const dropHint = document.getElementById("dropHint");
const fileInput = document.getElementById("fileInput");
const pageInput = document.getElementById("pageInput");
const pageCount = document.getElementById("pageCount");
const zoomLabel = document.getElementById("zoomLabel");
const fileNameEl = document.getElementById("fileName");
const printedBadge = document.getElementById("printedBadge");
const syncToggle = document.getElementById("syncToggle");
const syncModeEl = document.getElementById("syncMode");
const offsetInput = document.getElementById("offsetInput");
const scrollOffsetInput = document.getElementById("scrollOffsetInput");
const autoOpenToggle = document.getElementById("autoOpenToggle");
const autoContinueToggle = document.getElementById("autoContinueToggle");
const quickSendAutoToggle = document.getElementById("quickSendAutoToggle");
const continuePromptInput = document.getElementById("continuePromptInput");
const continuePromptHint = document.getElementById("continuePromptHint");
const targetTabSelect = document.getElementById("targetTabSelect");
const syncStatusPill = document.getElementById("syncStatusPill");
const syncStatusText = document.getElementById("syncStatusText");
const matchNavigator = document.getElementById("matchNavigator");
const matchPrevBtn = document.getElementById("matchPrevBtn");
const matchNextBtn = document.getElementById("matchNextBtn");
const matchCountLabel = document.getElementById("matchCountLabel");
const settingsBtn = document.getElementById("settingsBtn");
const settingsPopover = document.getElementById("settingsPopover");
const sendMenuBtn = document.getElementById("sendMenuBtn");
const sendMenuPopover = document.getElementById("sendMenuPopover");
const sendMenuMain = document.getElementById("sendMenuMain");
const defaultSlidePromptButtons = document.getElementById(
  "defaultSlidePromptButtons",
);
const personalSlidePromptSection = document.getElementById(
  "personalSlidePromptSection",
);
const personalSlidePromptButtons = document.getElementById(
  "personalSlidePromptButtons",
);
const manageSlidePromptsBtn = document.getElementById("manageSlidePromptsBtn");
const promptManagerPanel = document.getElementById("promptManagerPanel");
const promptManagerItems = document.getElementById("promptManagerItems");
const promptEditorName = document.getElementById("promptEditorName");
const promptEditorText = document.getElementById("promptEditorText");
const promptEditorError = document.getElementById("promptEditorError");
const promptNewBtn = document.getElementById("promptNewBtn");
const promptSaveBtn = document.getElementById("promptSaveBtn");
const promptDeleteBtn = document.getElementById("promptDeleteBtn");
const promptResetDefaultsBtn = document.getElementById(
  "promptResetDefaultsBtn",
);
const promptManagerCloseBtn = document.getElementById("promptManagerCloseBtn");
const sendSlideImageBtn = document.getElementById("sendSlideImageBtn");
const copyStarterFaBtn = document.getElementById("copyStarterFaBtn");
const copyStarterEnBtn = document.getElementById("copyStarterEnBtn");
const sendModeHint = document.getElementById("sendModeHint");
const searchToggleBtn = document.getElementById("searchToggleBtn");
const searchBar = document.getElementById("searchBar");
const searchInput = document.getElementById("searchInput");
const searchCount = document.getElementById("searchCount");
const searchPrevBtn = document.getElementById("searchPrevBtn");
const searchNextBtn = document.getElementById("searchNextBtn");
const searchCloseBtn = document.getElementById("searchCloseBtn");
const viewerToast = document.getElementById("viewerToast");

// --- Viewer Toast ---

function showViewerToast(message, tone = "ok", durationMs = 2800) {
  viewerToast.textContent = message;
  viewerToast.setAttribute("data-tone", tone);
  viewerToast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    viewerToast.classList.remove("visible");
  }, durationMs);
}

function updateMatchNavigator(matchCount = 0, matchIndex = 0) {
  const count =
    Number.isSafeInteger(matchCount) && matchCount > 1 ? matchCount : 0;
  const index = count
    ? Math.min(Math.max(Number(matchIndex) || 0, 0), count - 1)
    : 0;
  matchNavigator.hidden = count < 2;
  matchCountLabel.textContent = count ? `${index + 1} / ${count}` : "۱ / ۱";
  matchPrevBtn.disabled = count < 2;
  matchNextBtn.disabled = count < 2;
}

async function changeMatchedOccurrence(delta) {
  const count = lastMatchOutcome?.matchCount || 0;
  if (count < 2 || !currentStorageKey) return;

  const currentIndex = lastMatchOutcome.matchIndex || 0;
  const nextIndex = (currentIndex + delta + count) % count;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "SELECT_SYNC_MATCH",
      matchIndex: nextIndex,
      targetTabId: currentResolvedTargetId,
      fileKey: currentStorageKey,
    });
    if (!response?.ok) {
      showViewerToast(
        response?.stale
          ? "نتیجه قبلی در چت تغییر کرده؛ لطفاً دوباره همگام‌سازی کنید."
          : "جابجایی به نتیجه دیگر ممکن نشد؛ صفحه را دوباره همگام کنید.",
        "warn",
      );
      return;
    }

    const result = response.result || {};
    const nextCount = Number.isSafeInteger(result.matchCount)
      ? result.matchCount
      : count;
    const resolvedIndex = Number.isSafeInteger(result.matchIndex)
      ? result.matchIndex
      : nextIndex;
    lastMatchOutcome = {
      ...lastMatchOutcome,
      targetTabId: response.targetTabId ?? currentResolvedTargetId,
      matchCount: nextCount,
      matchIndex: resolvedIndex,
      label: result.label || lastMatchOutcome.label,
    };
    updateMatchNavigator(nextCount, resolvedIndex);
  } catch {
    showViewerToast(
      "ارتباط با تب هوش مصنوعی برای جابجایی نتیجه برقرار نشد.",
      "warn",
    );
  }
}

// --- Status Indicator & Target Tab Selector ---

const STATUS_LABELS = Object.freeze({
  connected_found: "پیدا شد",
  connected_not_found: "پیدا نشد",
  auto_continue: "ادامه خودکار...",
  disconnected: "قطع",
});

function setSyncStatus(state, detail = "") {
  currentStatusState = STATUS_LABELS[state] ? state : "disconnected";
  currentStatusDetail = detail || STATUS_LABELS[currentStatusState];
  syncStatusPill.setAttribute("data-state", currentStatusState);
  syncStatusText.textContent = STATUS_LABELS[currentStatusState];
  syncStatusPill.title = currentStatusDetail;
}

function getTabSummaryById(tabId) {
  if (tabId === null || tabId === undefined) return null;
  return aiTabsList.find((t) => t.id === tabId) || null;
}

function renderTargetTabOptions() {
  const isPinnedClosed =
    currentBinding.mode === "pinned" &&
    (currentBinding.disconnected ||
      !aiTabsList.some((t) => t.id === currentBinding.targetAiTabId));

  let autoLabel = "خودکار (Auto)";
  if (currentBinding.mode === "auto" && currentResolvedTargetId !== null) {
    const resolved = getTabSummaryById(currentResolvedTargetId);
    if (resolved) {
      autoLabel = `خودکار (${resolved.platformLabel})`;
    }
  }

  const targetValue = isPinnedClosed
    ? "pinned_closed"
    : currentBinding.mode === "pinned" && currentBinding.targetAiTabId !== null
      ? `tab:${currentBinding.targetAiTabId}`
      : "auto";

  const renderKey = JSON.stringify({
    autoLabel,
    isPinnedClosed,
    targetValue,
    tabs: aiTabsList.map((t) => [t.id, t.label]),
  });

  if (renderKey === lastRenderedSelectKey) return;
  lastRenderedSelectKey = renderKey;

  const fragment = document.createDocumentFragment();

  const autoOpt = document.createElement("option");
  autoOpt.value = "auto";
  autoOpt.dir = "rtl";
  autoOpt.textContent = autoLabel;
  fragment.appendChild(autoOpt);

  if (isPinnedClosed) {
    const closedOpt = document.createElement("option");
    closedOpt.value = "pinned_closed";
    closedOpt.dir = "rtl";
    closedOpt.textContent = "⚠ تب انتخاب‌شده بسته شد (قطع)";
    closedOpt.disabled = true;
    fragment.appendChild(closedOpt);
  }

  for (const tab of aiTabsList) {
    const opt = document.createElement("option");
    opt.value = `tab:${tab.id}`;
    opt.dir = "rtl";
    opt.textContent = tab.label;
    fragment.appendChild(opt);
  }

  targetTabSelect.replaceChildren(fragment);
  targetTabSelect.value = targetValue;
  targetTabSelect.classList.toggle("disconnected-select", isPinnedClosed);
}

function applyTabsSnapshot(snapshot) {
  if (!snapshot || !snapshot.ok) return;

  aiTabsList = Array.isArray(snapshot.tabs) ? snapshot.tabs : [];
  currentBinding = TB.normalizeBinding(snapshot.binding);
  currentResolvedTargetId =
    typeof snapshot.resolvedTargetId === "number"
      ? snapshot.resolvedTargetId
      : null;

  renderTargetTabOptions();

  if (!syncToggle.checked) {
    setSyncStatus(
      "disconnected",
      "همگام‌سازی خاموش است (از منوی تنظیمات فعال کنید)",
    );
    return;
  }

  if (
    snapshot.pinnedTargetJustClosed ||
    (currentBinding.mode === "pinned" && currentBinding.disconnected)
  ) {
    lastMatchOutcome = null;
    setSyncStatus(
      "disconnected",
      "تب هوش مصنوعی انتخاب‌شده بسته شد. یک تب دیگر یا حالت «خودکار» را انتخاب کنید.",
    );
    return;
  }

  if (currentResolvedTargetId === null) {
    lastMatchOutcome = null;
    const reasonMsg =
      snapshot.resolvedReason === "pinned_tab_closed"
        ? "تب انتخاب‌شده بسته شد"
        : "هیچ تب هوش مصنوعی باز نیست";
    setSyncStatus("disconnected", reasonMsg);
    return;
  }

  const targetSummary = getTabSummaryById(currentResolvedTargetId);
  const targetLabel = targetSummary ? targetSummary.label : "تب هوش مصنوعی";

  if (snapshot.autoContinueRunning) {
    setSyncStatus(
      "auto_continue",
      `${targetLabel} • در حال اجرای Auto-continue`,
    );
    return;
  }

  if (
    lastMatchOutcome &&
    lastMatchOutcome.targetTabId === currentResolvedTargetId
  ) {
    setSyncStatus(
      lastMatchOutcome.found ? "connected_found" : "connected_not_found",
      `${targetLabel}${lastMatchOutcome.label ? ` • ${lastMatchOutcome.label}` : ""}`,
    );
  } else if (pdfDoc) {
    setSyncStatus("connected_found", `متصل به ${targetLabel}`);
  } else {
    setSyncStatus("connected_found", `آماده اتصال به ${targetLabel}`);
  }
}

async function refreshAiTabsState() {
  try {
    const snapshot = await chrome.runtime.sendMessage({ type: "GET_AI_TABS" });
    if (snapshot?.ok) {
      applyTabsSnapshot(snapshot);
    }
  } catch {
    setSyncStatus("disconnected", "عدم ارتباط با سرویس پس‌زمینه افزونه");
  }
}

targetTabSelect.addEventListener("focus", () => {
  refreshAiTabsState().catch(() => {});
});

targetTabSelect.addEventListener("change", async () => {
  const val = targetTabSelect.value;
  let req = null;

  if (val === "auto") {
    req = { type: "SET_TARGET_TAB", mode: "auto", targetTabId: null };
  } else if (val.startsWith("tab:")) {
    const id = Number.parseInt(val.slice(4), 10);
    if (Number.isSafeInteger(id) && id >= 1) {
      req = { type: "SET_TARGET_TAB", mode: "pinned", targetTabId: id };
    }
  }

  if (!req) return;

  try {
    const snapshot = await chrome.runtime.sendMessage(req);
    if (snapshot?.ok) {
      lastMatchOutcome = null;
      applyTabsSnapshot(snapshot);
      if (pdfDoc && syncToggle.checked && snapshot.resolvedTargetId !== null) {
        notifyAI(currentPage, lastPrintedPage, {
          userInitiated: true,
          force: true,
        });
      }
    } else {
      await refreshAiTabsState();
    }
  } catch {
    setSyncStatus("disconnected", "تغییر تب هدف ناموفق بود");
  }
});

matchPrevBtn.addEventListener("click", () => changeMatchedOccurrence(-1));
matchNextBtn.addEventListener("click", () => changeMatchedOccurrence(1));

// --- Bidirectional Sync (Chat -> PDF) with Reverse Mapping & Anti-Loop ---

function recordPrintedMapping(filePage, printedNum) {
  fileToPrintedMap.set(filePage, printedNum);
  if (
    typeof printedNum === "number" &&
    Number.isSafeInteger(printedNum) &&
    printedNum >= 1 &&
    !printedToFileMap.has(printedNum)
  ) {
    printedToFileMap.set(printedNum, filePage);
  }
}

async function ensurePrintedPageMapped(targetPrintedNum) {
  if (!pdfDoc) return;
  if (printedToFileMap.has(targetPrintedNum)) return;

  const activeDoc = pdfDoc;
  for (let p = 1; p <= activeDoc.numPages; p++) {
    if (activeDoc !== pdfDoc) return;
    if (fileToPrintedMap.has(p)) continue;

    try {
      const page = await activeDoc.getPage(p);
      const baseViewport = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      if (activeDoc !== pdfDoc) return;

      if (!pageSpansCache.has(p)) {
        pageSpansCache.set(p, extractSpanDescriptors(tc));
      }
      const printedNum = extractPrintedSlideNumberFromContent(
        tc,
        baseViewport,
        p,
      );
      recordPrintedMapping(p, printedNum);
      if (printedNum === targetPrintedNum) {
        return;
      }
    } catch {
      // Skip unreadable page
    }
  }
}

async function handleJumpFromAi(msg) {
  if (!pdfDoc) {
    return { ok: false, reason: "no_pdf_open" };
  }

  if (
    currentResolvedTargetId !== null &&
    typeof msg.aiTabId === "number" &&
    msg.aiTabId !== currentResolvedTargetId
  ) {
    return { ok: false, reason: "different_target_tab" };
  }

  const parsed = SA.validateAiJumpMessage(msg);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }

  const mode = V.ALLOWED_SYNC_MODES.has(syncModeEl.value)
    ? syncModeEl.value
    : "slide_prefix";
  const parsedOffset = Number.parseInt(offsetInput.value, 10);
  const offset = V.isSafeIntInRange(parsedOffset, V.MIN_OFFSET, V.MAX_OFFSET)
    ? parsedOffset
    : 0;

  if (mode === "printed") {
    await ensurePrintedPageMapped(parsed.data.slideNum);
    if (!pdfDoc) return { ok: false, reason: "no_pdf_open" };
  }

  const resolved = SA.resolvePdfPageFromAiJump({
    slideNum: parsed.data.slideNum,
    inFileSlideNum: parsed.data.inFileSlideNum,
    mode,
    offset,
    totalPages: pdfDoc.numPages,
    printedToFileMap,
  });

  if (!resolved.ok || !resolved.filePage) {
    return { ok: false, reason: resolved.reason || "resolve_failed" };
  }

  // Anti-Loop Guard: cancel any queued sync and suppress outgoing PDF_PAGE_CHANGED
  clearTimeout(syncTimer);
  suppressSyncUntil = Date.now() + ANTI_LOOP_WINDOW_MS;

  currentPage = resolved.filePage;
  renderPage(resolved.filePage, {
    notify: false,
    updateMeta: true,
    userInitiated: false,
    force: false,
  });

  const targetSummary = getTabSummaryById(msg.aiTabId);
  const targetLabel = targetSummary ? targetSummary.label : "چت هوش مصنوعی";
  setSyncStatus(
    "connected_found",
    `${targetLabel} • پرش از چت به صفحه ${resolved.filePage}`,
  );
  showViewerToast(
    `↗ پرش از چت به صفحه ${resolved.filePage}${resolved.clamped ? " (محدود به بازه فایل)" : ""}`,
    "info",
    2200,
  );

  return {
    ok: true,
    filePage: resolved.filePage,
    matchedBy: resolved.matchedBy,
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (!msg || typeof msg !== "object") return false;

  if (msg.type === "VIEWER_TABS_STATE") {
    applyTabsSnapshot(msg);
    return false;
  }

  if (msg.type === "VIEWER_AUTO_CONTINUE_STATUS") {
    if (msg.fileKey && currentStorageKey && msg.fileKey !== currentStorageKey) {
      return false;
    }
    if (
      currentResolvedTargetId !== null &&
      msg.aiTabId !== currentResolvedTargetId
    ) {
      return false;
    }

    const targetSummary = getTabSummaryById(msg.aiTabId);
    const targetLabel = targetSummary ? targetSummary.label : "تب هوش مصنوعی";

    if (msg.phase === "running") {
      const slideNote = msg.maxSlide ? ` (تا اسلاید ${msg.maxSlide})` : "";
      setSyncStatus(
        "auto_continue",
        `${targetLabel} • در حال ارسال «${savedContinuePrompt}»${slideNote}`,
      );
    } else if (msg.phase === "idle") {
      if (typeof msg.found === "boolean") {
        lastMatchOutcome = {
          ...(lastMatchOutcome || {}),
          targetTabId: msg.aiTabId,
          found: msg.found,
          label: msg.label || "",
          matchCount: Number.isSafeInteger(msg.matchCount)
            ? msg.matchCount
            : lastMatchOutcome?.matchCount || 0,
          matchIndex: Number.isSafeInteger(msg.matchIndex)
            ? msg.matchIndex
            : lastMatchOutcome?.matchIndex || 0,
          filePage: Number.isSafeInteger(msg.filePage)
            ? msg.filePage
            : lastMatchOutcome?.filePage,
          fileKey:
            typeof msg.fileKey === "string"
              ? msg.fileKey
              : lastMatchOutcome?.fileKey,
        };
        updateMatchNavigator(
          lastMatchOutcome.matchCount,
          lastMatchOutcome.matchIndex,
        );
        setSyncStatus(
          msg.found ? "connected_found" : "connected_not_found",
          `${targetLabel}${msg.label ? ` • ${msg.label}` : ""}`,
        );
      } else {
        refreshAiTabsState();
      }
    }
    return false;
  }

  if (msg.type === "VIEWER_JUMP_TO_SLIDE") {
    handleJumpFromAi(msg)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, reason: "jump_error" }));
    return true;
  }

  return false;
});

// --- Popovers (Settings & Quick-Send) ---

// function setSettingsPopoverOpen(open) {
//   if (open) setSendMenuOpen(false);
//   settingsPopover.hidden = !open;
//   settingsBtn.setAttribute("aria-expanded", String(open));
//   settingsBtn.classList.toggle("active", open);
// }

function updateSendModeHint() {
  sendModeHint.textContent = quickSendAutoToggle.checked
    ? "حالت درج: درج + ارسال خودکار در چت"
    : "حالت درج: فقط درج در کادر چت (بدون ارسال خودکار)";
}

function createSlidePromptButton(prompt) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "menu-action-btn";
  button.dataset.sendSlidePrompt = prompt.id;
  button.title = prompt.prompt; // Native hover tooltip shows the complete prompt.
  button.textContent = `${prompt.icon || "✦"} ${prompt.label}`;
  return button;
}

function renderSlidePromptButtons() {
  const builtIns = slidePrompts.filter((item) => item.builtIn);
  const personal = slidePrompts.filter((item) => !item.builtIn);
  defaultSlidePromptButtons.replaceChildren(
    ...builtIns.map(createSlidePromptButton),
  );
  personalSlidePromptButtons.replaceChildren(
    ...personal.map(createSlidePromptButton),
  );
  personalSlidePromptSection.hidden = personal.length === 0;
}

function renderPromptManagerItems() {
  const fragment = document.createDocumentFragment();
  for (const prompt of slidePrompts) {
    const row = document.createElement("div");
    row.className = "prompt-manager-item";
    const label = document.createElement("span");
    label.textContent = `${prompt.builtIn ? "آماده" : "شخصی"} • ${prompt.label}`;
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "ویرایش";
    edit.dataset.editSlidePrompt = prompt.id;
    row.append(label, edit);
    fragment.appendChild(row);
  }
  promptManagerItems.replaceChildren(fragment);
}

manageSlidePromptsBtn.addEventListener("click", () => openPromptManager());
promptManagerCloseBtn.addEventListener("click", closePromptManager);
promptNewBtn.addEventListener("click", () => clearPromptEditor());

promptManagerItems.addEventListener("click", (event) => {
  const editButton = event.target.closest("[data-edit-slide-prompt]");
  if (!editButton) return;
  const prompt = slidePrompts.find(
    (item) => item.id === editButton.dataset.editSlidePrompt,
  );
  if (prompt) loadPromptIntoEditor(prompt);
});

promptSaveBtn.addEventListener("click", async () => {
  const validation = SA.validateSlidePromptDefinition(
    promptEditorName.value,
    promptEditorText.value,
  );
  if (!validation.ok) {
    const messages = {
      empty_label: "عنوان پرامپت را وارد کنید.",
      empty_prompt: "متن پرامپت نمی‌تواند خالی باشد.",
      label_too_long: "عنوان حداکثر ۶۰ کاراکتر است.",
      prompt_too_long: "متن پرامپت حداکثر ۶۰۰۰ کاراکتر است.",
    };
    promptEditorError.textContent =
      messages[validation.reason] || "اطلاعات پرامپت معتبر نیست.";
    return;
  }

  const existingIndex = editingSlidePromptId
    ? slidePrompts.findIndex((item) => item.id === editingSlidePromptId)
    : -1;
  if (existingIndex >= 0) {
    slidePrompts[existingIndex] = {
      ...slidePrompts[existingIndex],
      label: validation.label,
      prompt: validation.prompt,
    };
  } else {
    const personalCount = slidePrompts.filter((item) => !item.builtIn).length;
    if (personalCount >= SA.MAX_CUSTOM_SLIDE_PROMPTS) {
      promptEditorError.textContent =
        "حداکثر ۵۰ پرامپت شخصی می‌توانید ذخیره کنید.";
      return;
    }
    const id = `custom-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`}`;
    slidePrompts.push({
      id,
      label: validation.label,
      prompt: validation.prompt,
      icon: "✦",
      builtIn: false,
    });
    editingSlidePromptId = id;
  }

  try {
    await persistSlidePrompts();
    const saved = slidePrompts.find((item) => item.id === editingSlidePromptId);
    if (saved) loadPromptIntoEditor(saved);
    showViewerToast("پرامپت ذخیره شد.", "ok");
  } catch {
    showViewerToast("ذخیره پرامپت در حافظه ناموفق بود.", "warn");
  }
});

promptDeleteBtn.addEventListener("click", async () => {
  if (!editingSlidePromptId) return;
  const selected = slidePrompts.find(
    (item) => item.id === editingSlidePromptId,
  );
  if (!selected || selected.builtIn) return;
  slidePrompts = slidePrompts.filter(
    (item) => item.id !== editingSlidePromptId,
  );
  try {
    await persistSlidePrompts();
    clearPromptEditor();
    showViewerToast("پرامپت شخصی حذف شد.", "ok");
  } catch {
    showViewerToast("حذف پرامپت ناموفق بود.", "warn");
  }
});

promptResetDefaultsBtn.addEventListener("click", async () => {
  // Personal prompts are deliberately preserved when built-in prompts are reset.
  slidePrompts = SA.resetBuiltInSlidePrompts(slidePrompts);
  try {
    await persistSlidePrompts();
    clearPromptEditor();
    showViewerToast(
      "پرامپت‌های آماده به پیش‌فرض بازگشتند؛ پرامپت‌های شخصی حفظ شدند.",
      "ok",
      3600,
    );
  } catch {
    showViewerToast("بازگردانی پرامپت‌های پیش‌فرض ناموفق بود.", "warn");
  }
});

sendMenuPopover.addEventListener("click", (event) => {
  const promptButton = event.target.closest("[data-send-slide-prompt]");
  if (promptButton) {
    handleSendSlideTextPrompt(promptButton.dataset.sendSlidePrompt);
  }
});

settingsBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  setSettingsPopoverOpen(settingsPopover.hidden);
});

sendMenuBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  setSendMenuOpen(sendMenuPopover.hidden);
});

document.addEventListener("click", (e) => {
  if (
    !settingsPopover.hidden &&
    !settingsPopover.contains(e.target) &&
    e.target !== settingsBtn
  ) {
    setSettingsPopoverOpen(false);
  }
  if (
    !sendMenuPopover.hidden &&
    !sendMenuPopover.contains(e.target) &&
    e.target !== sendMenuBtn
  ) {
    setSendMenuOpen(false);
  }
});

// --- Custom Auto-continue Prompt Validation & Persistence ---

function applyContinuePromptChange({ commit = false } = {}) {
  const res = SA.validateContinuePrompt(continuePromptInput.value);
  if (res.ok) {
    savedContinuePrompt = res.value;
    continuePromptInput.classList.remove("invalid-input");
    continuePromptHint.textContent = "";
    continuePromptHint.classList.remove("error");
    chrome.storage.local
      .set({ continuePrompt: savedContinuePrompt })
      .catch(() => {});
    return true;
  }

  if (res.reason === "empty_prompt") {
    continuePromptInput.classList.add("invalid-input");
    continuePromptHint.textContent = `نمی‌تواند خالی باشد (پیش‌فرض: «${SA.DEFAULT_CONTINUE_PROMPT}»)`;
    continuePromptHint.classList.add("error");
    if (commit) {
      savedContinuePrompt = SA.DEFAULT_CONTINUE_PROMPT;
      continuePromptInput.value = SA.DEFAULT_CONTINUE_PROMPT;
      continuePromptInput.classList.remove("invalid-input");
      continuePromptHint.textContent = "";
      continuePromptHint.classList.remove("error");
      chrome.storage.local
        .set({ continuePrompt: savedContinuePrompt })
        .catch(() => {});
    }
  } else if (res.reason === "too_long") {
    continuePromptInput.classList.add("invalid-input");
    continuePromptHint.textContent = `حداکثر ${SA.MAX_CONTINUE_PROMPT_LEN} کاراکتر مجاز است`;
    continuePromptHint.classList.add("error");
  }
  return false;
}

continuePromptInput.addEventListener("input", () => {
  applyContinuePromptChange({ commit: false });
});
continuePromptInput.addEventListener("change", () => {
  applyContinuePromptChange({ commit: true });
});
continuePromptInput.addEventListener("blur", () => {
  applyContinuePromptChange({ commit: true });
});

quickSendAutoToggle.addEventListener("change", () => {
  chrome.storage.local
    .set({ quickSendAutoSend: quickSendAutoToggle.checked })
    .catch(() => {});
  updateSendModeHint();
});

// --- Quick Send Current Slide (Text & Image) + Starter Prompts ---

async function extractCurrentSlidePlainText() {
  if (!pdfDoc) return "";
  let spans = pageSpansCache.get(currentPage);
  if (!spans) {
    const page = await pdfDoc.getPage(currentPage);
    const tc = await page.getTextContent();
    spans = extractSpanDescriptors(tc);
    pageSpansCache.set(currentPage, spans);
  }

  let text = "";
  for (const item of spans) {
    text += item.str;
    if (item.hasEOL) {
      text += "\n";
    } else if (item.str && !/\s$/.test(item.str)) {
      text += " ";
    }
  }
  return text.trim();
}

async function copyTextFallback(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showViewerToast(successMsg, "info", 3200);
    return true;
  } catch {
    showViewerToast("کپی در کلیپ‌بورد ناموفق بود", "warn", 3000);
    return false;
  }
}

async function handleSendSlideTextPrompt(promptId) {
  setSendMenuOpen(false);
  if (!pdfDoc) {
    showViewerToast("ابتدا یک فایل PDF باز کنید", "warn");
    return;
  }

  const prompt = slidePrompts.find((item) => item.id === promptId);
  if (!prompt) {
    showViewerToast("پرامپت انتخاب‌شده پیدا نشد.", "warn");
    return;
  }

  const slideText = await extractCurrentSlidePlainText();
  const formatted = SA.formatSlidePrompt({
    prompt: prompt.prompt,
    filePage: currentPage,
    printedPage: lastPrintedPage,
    slideText,
  });

  if (!formatted.ok) {
    showViewerToast(
      "متنی روی این صفحه یافت نشد (ممکن است اسلاید تصویری باشد؛ از «ارسال تصویر اسلاید» استفاده کنید)",
      "warn",
      3600,
    );
    return;
  }

  try {
    const resp = await chrome.runtime.sendMessage({
      type: "SEND_SLIDE_TO_CHAT",
      kind: "text",
      text: formatted.text,
      autoSend: quickSendAutoToggle.checked,
      slideLabel: `صفحه ${currentPage}`,
    });

    if (resp?.ok) {
      const targetLabel = resp.targetSummary?.platformLabel || "چت";
      showViewerToast(
        resp.autoSent
          ? `پرامپت «${prompt.label}» به ${targetLabel} ارسال شد`
          : `پرامپت «${prompt.label}» در کادر ${targetLabel} درج شد`,
        "ok",
        3200,
      );
      return;
    }
  } catch {
    // Fall through to clipboard fallback
  }

  await copyTextFallback(
    formatted.text,
    "متن پرامپت کپی شد — در کادر چت Ctrl+V بزنید",
  );
}

function canvasToBlob(canvasEl, mime, quality) {
  return new Promise((resolve) => {
    canvasEl.toBlob((blob) => resolve(blob), mime, quality);
  });
}

async function renderCurrentSlideImagePayload() {
  const page = await pdfDoc.getPage(currentPage);
  const baseViewport = page.getViewport({ scale: 1 });
  const maxSide = Math.max(baseViewport.width, baseViewport.height);
  const targetScale = Math.min(2.0, Math.max(1.2, 1600 / Math.max(maxSide, 1)));
  const viewport = page.getViewport({ scale: targetScale });

  const offscreen = document.createElement("canvas");
  offscreen.width = Math.max(1, Math.floor(viewport.width));
  offscreen.height = Math.max(1, Math.floor(viewport.height));
  const offCtx = offscreen.getContext("2d", { alpha: false });
  offCtx.fillStyle = "#ffffff";
  offCtx.fillRect(0, 0, offscreen.width, offscreen.height);

  await page.render({ canvasContext: offCtx, viewport }).promise;

  // Always retain PNG blob for ClipboardItem fallback (Chrome clipboard requires image/png)
  const pngBlob = await canvasToBlob(offscreen, "image/png");
  let dataUrl = offscreen.toDataURL("image/png");
  let fileName = `slide-${currentPage}.png`;

  // Cap payload size cleanly with JPEG fallback if PNG is heavy
  if (dataUrl.length > 2_400_000) {
    dataUrl = offscreen.toDataURL("image/jpeg", 0.86);
    fileName = `slide-${currentPage}.jpg`;
  }

  if (dataUrl.length > 3_500_000) {
    const downScale = Math.min(
      1,
      1150 / Math.max(offscreen.width, offscreen.height),
    );
    const small = document.createElement("canvas");
    small.width = Math.max(1, Math.floor(offscreen.width * downScale));
    small.height = Math.max(1, Math.floor(offscreen.height * downScale));
    const smallCtx = small.getContext("2d", { alpha: false });
    smallCtx.drawImage(offscreen, 0, 0, small.width, small.height);
    dataUrl = small.toDataURL("image/jpeg", 0.82);
    fileName = `slide-${currentPage}.jpg`;
  }

  return { dataUrl, fileName, pngBlob };
}

async function copyImageBlobToClipboard(pngBlob) {
  if (
    !pngBlob ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === "undefined"
  ) {
    return false;
  }
  try {
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": pngBlob }),
    ]);
    return true;
  } catch {
    return false;
  }
}

async function handleSendSlideImage() {
  setSendMenuOpen(false);
  if (!pdfDoc) {
    showViewerToast("ابتدا یک فایل PDF باز کنید", "warn");
    return;
  }

  showViewerToast("در حال آماده‌سازی تصویر اسلاید...", "info", 1600);

  let payload;
  try {
    payload = await renderCurrentSlideImagePayload();
  } catch {
    showViewerToast("تولید تصویر اسلاید ناموفق بود", "warn");
    return;
  }

  try {
    const resp = await chrome.runtime.sendMessage({
      type: "SEND_SLIDE_TO_CHAT",
      kind: "image",
      dataUrl: payload.dataUrl,
      fileName: payload.fileName,
      autoSend: quickSendAutoToggle.checked,
      slideLabel: `صفحه ${currentPage}`,
    });

    if (resp?.ok) {
      const targetLabel = resp.targetSummary?.platformLabel || "چت";
      showViewerToast(
        resp.autoSent
          ? `تصویر اسلاید به ${targetLabel} ارسال شد`
          : `تصویر اسلاید در کادر ${targetLabel} درج شد`,
        "ok",
      );
      return;
    }
  } catch {
    // Fall through to clipboard fallback
  }

  const copied = await copyImageBlobToClipboard(payload.pngBlob);
  if (copied) {
    showViewerToast(
      "تصویر اسلاید کپی شد — در کادر چت Ctrl+V بزنید",
      "info",
      3800,
    );
  } else {
    showViewerToast(
      "درج تصویر در چت و کپی در کلیپ‌بورد ممکن نشد",
      "warn",
      3200,
    );
  }
}

sendSlideImageBtn.addEventListener("click", () => {
  handleSendSlideImage();
});

copyStarterFaBtn.addEventListener("click", async () => {
  setSendMenuOpen(false);
  await copyTextFallback(
    SA.getStarterPrompt("fa"),
    "پرامپت شروع استاندارد (فارسی) کپی شد",
  );
});

copyStarterEnBtn.addEventListener("click", async () => {
  setSendMenuOpen(false);
  await copyTextFallback(
    SA.getStarterPrompt("en"),
    "پرامپت شروع استاندارد (English) کپی شد",
  );
});

// --- Per-File Storage (SHA-256 + LRU) ---

async function computeStorageKey(name, size) {
  const raw = `${String(name || "")}::${Number(size) || 0}`;
  try {
    if (globalThis.crypto?.subtle) {
      const encoded = new TextEncoder().encode(raw);
      const digest = await crypto.subtle.digest("SHA-256", encoded);
      const hex = Array.from(new Uint8Array(digest))
        .slice(0, 16)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      return `pdfStateV3_${hex}`;
    }
  } catch {
    // Fallback below
  }
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `pdfStateV3_${(h >>> 0).toString(16)}`;
}

async function saveState() {
  if (!currentStorageKey) return;
  const key = currentStorageKey;
  const parsedOffset = Number.parseInt(offsetInput.value, 10);
  const safeOffset = V.isSafeIntInRange(
    parsedOffset,
    V.MIN_OFFSET,
    V.MAX_OFFSET,
  )
    ? parsedOffset
    : 0;
  const mode = V.ALLOWED_SYNC_MODES.has(syncModeEl.value)
    ? syncModeEl.value
    : "slide_prefix";

  try {
    const data = await chrome.storage.local.get(STATE_INDEX_KEY);
    const prevIndex = Array.isArray(data?.[STATE_INDEX_KEY])
      ? data[STATE_INDEX_KEY]
      : [];
    const nextIndex = [key, ...prevIndex.filter((k) => k !== key)];
    const evicted = nextIndex.splice(MAX_STORED_FILES);

    await chrome.storage.local.set({
      [key]: {
        lastPage: currentPage,
        offset: safeOffset,
        mode,
        updatedAt: Date.now(),
      },
      [STATE_INDEX_KEY]: nextIndex,
    });

    if (evicted.length > 0) {
      await chrome.storage.local.remove(evicted);
    }
  } catch {
    // Ignore transient storage errors
  }
}

async function loadSavedFileState(v3Key, legacyKey) {
  try {
    const res = await chrome.storage.local.get([v3Key, legacyKey]);
    if (res[v3Key] && typeof res[v3Key] === "object") {
      return res[v3Key];
    }
    if (res[legacyKey] && typeof res[legacyKey] === "object") {
      const migrated = res[legacyKey];
      chrome.storage.local.remove(legacyKey).catch(() => {});
      return migrated;
    }
  } catch {
    // Ignore storage read errors
  }
  return null;
}

// Extra top spacing is a signed adjustment to the built-in 52px alignment.
function getScrollOffsetValue() {
  const parsed = Number.parseInt(scrollOffsetInput.value, 10);
  if (!Number.isSafeInteger(parsed)) return 0;
  return Math.min(
    Math.max(parsed, V.MIN_SCROLL_OFFSET_PX),
    V.MAX_SCROLL_OFFSET_PX,
  );
}

// --- Sync Notification to Background ---

function notifyAI(
  filePage,
  printedPage,
  { userInitiated = true, force = false } = {},
) {
  // Belt-and-suspenders anti-loop guard after a Chat -> PDF jump
  if (!force && Date.now() < suppressSyncUntil) {
    return;
  }

  if (!syncToggle.checked) {
    setSyncStatus(
      "disconnected",
      "همگام‌سازی خاموش است (از منوی تنظیمات فعال کنید)",
    );
    return;
  }

  if (
    !lastMatchOutcome ||
    lastMatchOutcome.filePage !== filePage ||
    lastMatchOutcome.fileKey !== currentStorageKey
  ) {
    updateMatchNavigator(0, 0);
  }
  const parsedOffset = Number.parseInt(offsetInput.value, 10);
  const safeOffset = V.isSafeIntInRange(
    parsedOffset,
    V.MIN_OFFSET,
    V.MAX_OFFSET,
  )
    ? parsedOffset
    : 0;
  const mode = V.ALLOWED_SYNC_MODES.has(syncModeEl.value)
    ? syncModeEl.value
    : "slide_prefix";

  clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => {
    try {
      const safeSyncBasePage =
        pdfDoc && Number.isSafeInteger(syncBasePage) && syncBasePage >= 1
          ? Math.min(syncBasePage, pdfDoc.numPages)
          : 1;
      const resp = await chrome.runtime.sendMessage({
        type: "PDF_PAGE_CHANGED",
        filePage,
        printedPage,
        totalPages: pdfDoc ? pdfDoc.numPages : null,
        autoContinue: autoContinueToggle.checked,
        continuePrompt: SA.resolveContinuePrompt(savedContinuePrompt),
        mode,
        offset: safeOffset,
        scrollOffsetPx: getScrollOffsetValue(),
        syncBasePage: safeSyncBasePage,
        userInitiated,
        force,
        fileKey: currentStorageKey,
        fileName: String(fileNameEl.textContent || "").slice(0, 240),
      });

      if (!resp || !resp.ok) {
        lastMatchOutcome = null;
        if (resp?.reason === "pinned_tab_closed") {
          setSyncStatus(
            "disconnected",
            "تب انتخاب‌شده بسته شد. تب جدیدی انتخاب کنید یا به «خودکار» برگردید.",
          );
          refreshAiTabsState();
        } else if (resp?.reason === "no_ai_tab") {
          setSyncStatus("disconnected", "هیچ تب هوش مصنوعی باز نیست");
        } else {
          const targetLabel = resp?.targetSummary?.label || "تب هوش مصنوعی";
          setSyncStatus(
            "disconnected",
            `عدم پاسخ از ${targetLabel} — لطفاً تب چت را Refresh کنید`,
          );
        }
        return;
      }

      if (typeof resp.targetTabId === "number") {
        currentResolvedTargetId = resp.targetTabId;
        renderTargetTabOptions();
      }

      const targetLabel =
        resp.targetSummary?.label ||
        getTabSummaryById(resp.targetTabId)?.label ||
        "تب هوش مصنوعی";

      if (resp.autoContinueRunning) {
        setSyncStatus("auto_continue", `${targetLabel} • در حال Auto-continue`);
        return;
      }

      if (
        resp.probeResult?.attachmentNameMatch === true &&
        resp.syncResult &&
        resp.syncResult.found === false
      ) {
        lastMatchOutcome = null;
        updateMatchNavigator(0, 0);
        setSyncStatus(
          "connected_found",
          `${targetLabel} • فایل PDF شناسایی شد؛ تیتر این اسلاید هنوز در پاسخ وجود ندارد`,
        );
        return;
      }

      if (resp.syncResult && typeof resp.syncResult.found === "boolean") {
        const matchCount = Number.isSafeInteger(resp.syncResult.matchCount)
          ? resp.syncResult.matchCount
          : resp.syncResult.found
            ? 1
            : 0;
        const matchIndex = Number.isSafeInteger(resp.syncResult.matchIndex)
          ? resp.syncResult.matchIndex
          : 0;
        lastMatchOutcome = {
          targetTabId: resp.targetTabId,
          found: resp.syncResult.found,
          label: resp.syncResult.label || "",
          matchCount,
          matchIndex,
          filePage,
          fileKey: currentStorageKey,
        };
        updateMatchNavigator(matchCount, matchIndex);
        const duplicateNote =
          matchCount > 1 ? ` • ${matchCount} مورد پیدا شد` : "";
        setSyncStatus(
          resp.syncResult.found ? "connected_found" : "connected_not_found",
          `${targetLabel}${resp.syncResult.label ? ` • ${resp.syncResult.label}` : ""}${duplicateNote}`,
        );
      }
    } catch {
      setSyncStatus("disconnected", "خطا در ارسال پیام همگام‌سازی");
    }
  }, 120);
}

// --- Text Extraction, TextLayer, and Full-Document Search (Ctrl+F) ---

function extractSpanDescriptors(textContent) {
  const spans = [];
  if (!textContent || !Array.isArray(textContent.items)) return spans;
  for (const item of textContent.items) {
    if (item && typeof item.str === "string") {
      spans.push({ str: item.str, hasEOL: Boolean(item.hasEOL) });
    }
  }
  return spans;
}

function extractPrintedSlideNumberFromContent(
  textContent,
  baseViewport,
  pageNum,
) {
  try {
    const mappedItems = [];
    for (const item of textContent.items) {
      if (
        !item ||
        typeof item.str !== "string" ||
        !Array.isArray(item.transform)
      ) {
        continue;
      }
      const str = item.str.trim();
      if (!str || str.length > 40) continue;

      const [vx, vy] = baseViewport.convertToViewportPoint(
        item.transform[4],
        item.transform[5],
      );
      mappedItems.push({ str, vx, vy });
    }

    return P.extractPrintedSlideNumberFromItems(
      mappedItems,
      baseViewport.width,
      baseViewport.height,
      pageNum,
    );
  } catch {
    return null;
  }
}

function clearTextLayerHighlights() {
  const divs = activeTextLayer?.textDivs;
  if (!Array.isArray(divs)) return;
  for (const span of divs) {
    if (span && span.dataset.origText !== undefined) {
      span.textContent = span.dataset.origText;
      delete span.dataset.origText;
    }
  }
}

function applySearchHighlightsToCurrentPage({ scrollToActive = false } = {}) {
  clearTextLayerHighlights();

  if (!searchQuery || !activeTextLayer) return;
  const pageMatches = matchesByPage.get(currentPage);
  if (!pageMatches || pageMatches.length === 0) return;

  const activeGlobal =
    activeGlobalMatchIndex >= 0
      ? globalSearchMatches[activeGlobalMatchIndex]
      : null;
  const activeIdxOnPage =
    activeGlobal && activeGlobal.pageNum === currentPage
      ? activeGlobal.matchIndexOnPage
      : -1;

  const bySpan = S.groupHighlightSegmentsBySpan(pageMatches, activeIdxOnPage);
  const textDivs = activeTextLayer.textDivs;
  let activeMarkEl = null;

  for (const [spanIndex, segs] of bySpan.entries()) {
    const span = textDivs[spanIndex];
    if (!span || !span.isConnected) continue;

    const origText = span.textContent || "";
    span.dataset.origText = origText;

    const fragment = document.createDocumentFragment();
    let cursor = 0;

    for (const seg of segs) {
      const start = Math.max(cursor, Math.min(seg.start, origText.length));
      const end = Math.max(start, Math.min(seg.end, origText.length));
      if (start > cursor) {
        fragment.appendChild(
          document.createTextNode(origText.slice(cursor, start)),
        );
      }
      if (end > start) {
        const mark = document.createElement("mark");
        mark.className = seg.isActive
          ? "pdf-search-match active"
          : "pdf-search-match";
        mark.textContent = origText.slice(start, end);
        fragment.appendChild(mark);
        if (seg.isActive && !activeMarkEl) {
          activeMarkEl = mark;
        }
      }
      cursor = end;
    }

    if (cursor < origText.length) {
      fragment.appendChild(document.createTextNode(origText.slice(cursor)));
    }

    // Trusted Types safe DOM update (zero innerHTML)
    span.replaceChildren(fragment);
  }

  if (scrollToActive && activeMarkEl) {
    activeMarkEl.scrollIntoView({
      behavior: "smooth",
      block: "center",
      inline: "nearest",
    });
  }
}

function updateSearchCounterUI(searching = false) {
  if (searching) {
    searchCount.textContent = "…";
    searchCount.classList.remove("no-results");
    return;
  }

  const total = globalSearchMatches.length;
  if (!searchQuery) {
    searchCount.textContent = "0 / 0";
    searchCount.classList.remove("no-results");
    return;
  }

  if (total === 0) {
    searchCount.textContent = "0 / 0";
    searchCount.classList.add("no-results");
    return;
  }

  searchCount.textContent = `${activeGlobalMatchIndex + 1} / ${total}`;
  searchCount.classList.remove("no-results");
}

function resetSearchState({ clearInput = false } = {}) {
  searchSeq += 1;
  clearTimeout(searchDebounceTimer);
  globalSearchMatches = [];
  matchesByPage = new Map();
  activeGlobalMatchIndex = -1;
  pendingScrollToActiveMatch = false;
  if (clearInput) {
    searchQuery = "";
    searchInput.value = "";
  }
  clearTextLayerHighlights();
  updateSearchCounterUI(false);
}

function openSearchBar() {
  searchBar.hidden = false;
  searchToggleBtn.classList.add("active");
  searchInput.focus();
  searchInput.select();
}

function closeSearchBar() {
  searchBar.hidden = true;
  searchToggleBtn.classList.remove("active");
  resetSearchState({ clearInput: true });
}

function goToPage(num, { userInitiated = true, force = false } = {}) {
  if (!pdfDoc) return;
  if (userInitiated) {
    suppressSyncUntil = 0;
  }
  const clamped = Math.min(Math.max(1, Math.trunc(num)), pdfDoc.numPages);
  if (userInitiated && clamped === 1) {
    syncBasePage = 1;
  }
  currentPage = clamped;
  renderPage(clamped, { notify: true, updateMeta: true, userInitiated, force });
}

function navigateToGlobalMatch(index) {
  if (globalSearchMatches.length === 0) return;
  activeGlobalMatchIndex = index;
  updateSearchCounterUI(false);

  const match = globalSearchMatches[index];
  if (!match) return;

  if (match.pageNum !== currentPage) {
    pendingScrollToActiveMatch = true;
    goToPage(match.pageNum, { userInitiated: true });
  } else {
    applySearchHighlightsToCurrentPage({ scrollToActive: true });
  }
}

function stepSearch(delta) {
  if (globalSearchMatches.length === 0) {
    if (searchInput.value.trim()) {
      runGlobalSearch(searchInput.value);
    }
    return;
  }
  const nextIdx = S.stepMatchIndex(
    activeGlobalMatchIndex,
    globalSearchMatches.length,
    delta,
  );
  if (nextIdx >= 0) {
    navigateToGlobalMatch(nextIdx);
  }
}

async function getOrCachePageSearchIndex(doc, pageNum) {
  let index = pageIndexCache.get(pageNum);
  if (index) {
    return { spans: pageSpansCache.get(pageNum), index };
  }

  let spans = pageSpansCache.get(pageNum);
  if (!spans) {
    const page = await doc.getPage(pageNum);
    const tc = await page.getTextContent();
    spans = extractSpanDescriptors(tc);
    pageSpansCache.set(pageNum, spans);
  }

  index = S.buildPageSearchIndex(spans);
  pageIndexCache.set(pageNum, index);
  return { spans, index };
}

async function runGlobalSearch(rawQuery) {
  const seq = ++searchSeq;
  const activeDoc = pdfDoc;
  searchQuery = S.normalizeSearchQuery(rawQuery);
  globalSearchMatches = [];
  matchesByPage = new Map();
  activeGlobalMatchIndex = -1;

  if (!activeDoc || !searchQuery) {
    clearTextLayerHighlights();
    updateSearchCounterUI(false);
    return;
  }

  updateSearchCounterUI(true);

  const nextGlobal = [];
  const nextByPage = new Map();

  for (let p = 1; p <= activeDoc.numPages; p++) {
    if (seq !== searchSeq || activeDoc !== pdfDoc) return;

    try {
      const { spans, index } = await getOrCachePageSearchIndex(activeDoc, p);
      if (seq !== searchSeq || activeDoc !== pdfDoc) return;

      const pageMatches = S.findMatchesInPageSpans(spans, searchQuery, index);
      if (pageMatches.length > 0) {
        nextByPage.set(p, pageMatches);
        for (const m of pageMatches) {
          nextGlobal.push({
            pageNum: p,
            matchIndexOnPage: m.matchIndexOnPage,
            segments: m.segments,
          });
        }
      }
    } catch {
      // Skip unreadable page without breaking search
    }
  }

  if (seq !== searchSeq || activeDoc !== pdfDoc) return;

  globalSearchMatches = nextGlobal;
  matchesByPage = nextByPage;

  if (globalSearchMatches.length === 0) {
    clearTextLayerHighlights();
    updateSearchCounterUI(false);
    return;
  }

  const initialIdx = S.pickInitialMatchIndex(globalSearchMatches, currentPage);
  navigateToGlobalMatch(initialIdx);
}

searchToggleBtn.addEventListener("click", () => {
  if (searchBar.hidden) {
    openSearchBar();
  } else {
    closeSearchBar();
  }
});

searchCloseBtn.addEventListener("click", closeSearchBar);
searchNextBtn.addEventListener("click", () => stepSearch(1));
searchPrevBtn.addEventListener("click", () => stepSearch(-1));

searchInput.addEventListener("input", () => {
  clearTimeout(searchDebounceTimer);
  const val = searchInput.value;
  searchDebounceTimer = setTimeout(() => {
    runGlobalSearch(val);
  }, 140);
});

searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    stepSearch(e.shiftKey ? -1 : 1);
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeSearchBar();
  }
});

// --- Render & Document Lifecycle ---

async function cancelActiveRender() {
  if (!activeRenderTask) return;
  const task = activeRenderTask;
  activeRenderTask = null;
  try {
    task.cancel();
    await task.promise;
  } catch {
    // Expected RenderingCancelledException
  }
}

function cancelActiveTextLayer() {
  if (activeTextLayer) {
    try {
      activeTextLayer.cancel();
    } catch {
      // Ignore abort errors
    }
    activeTextLayer = null;
  }
  textLayerEl.replaceChildren();
  textLayerEl.removeAttribute("data-main-rotation");
}

async function closeCurrentDocument() {
  clearTimeout(syncTimer);
  resetSearchState({ clearInput: false });
  pageSpansCache.clear();
  pageIndexCache.clear();
  printedToFileMap.clear();
  fileToPrintedMap.clear();
  syncBasePage = 1;

  await cancelActiveRender();
  cancelActiveTextLayer();
  try {
    pdfjsLib.TextLayer.cleanup();
  } catch {
    // Ignore cleanup errors
  }

  if (currentLoadingTask) {
    const task = currentLoadingTask;
    currentLoadingTask = null;
    try {
      await task.destroy();
    } catch {
      // Ignore cleanup errors
    }
  }

  if (pdfDoc) {
    const oldDoc = pdfDoc;
    pdfDoc = null;
    try {
      await oldDoc.destroy();
    } catch {
      // Ignore cleanup errors
    }
  }
}

async function renderPage(
  num,
  {
    notify = true,
    updateMeta = notify,
    userInitiated = true,
    force = false,
  } = {},
) {
  if (!pdfDoc) return;

  const seq = ++renderSeq;
  const activeDoc = pdfDoc;

  await cancelActiveRender();
  cancelActiveTextLayer();
  if (seq !== renderSeq || activeDoc !== pdfDoc) return;

  let page;
  try {
    page = await activeDoc.getPage(num);
  } catch {
    return;
  }
  if (seq !== renderSeq || activeDoc !== pdfDoc) return;

  const baseViewport = page.getViewport({ scale: 1 });
  let scale = currentScale;
  if (fitWidthMode) {
    const availableWidth = Math.max(container.clientWidth - 40, 300);
    scale = Math.min(Math.max(availableWidth / baseViewport.width, 0.25), 4);
    currentScale = scale;
  }

  const viewport = page.getViewport({ scale });
  let outputScale = Math.max(window.devicePixelRatio || 1, 2);

  // Cap canvas pixel area so extreme zoom on HiDPI displays never crashes/blanks the tab
  const rawPixels =
    viewport.width * outputScale * viewport.height * outputScale;
  if (rawPixels > MAX_CANVAS_PIXELS) {
    const reduction = Math.sqrt(MAX_CANVAS_PIXELS / rawPixels);
    outputScale = Math.max(0.5, outputScale * reduction);
  }

  const cssWidth = Math.max(1, Math.floor(viewport.width));
  const cssHeight = Math.max(1, Math.floor(viewport.height));

  pageWrapper.style.width = `${cssWidth}px`;
  pageWrapper.style.height = `${cssHeight}px`;
  pageWrapper.style.setProperty("--total-scale-factor", String(viewport.scale));

  canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
  canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.direction = "ltr";

  const transform =
    outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null;
  const renderTask = page.render({
    canvasContext: ctx,
    viewport,
    transform,
  });
  activeRenderTask = renderTask;

  pageInput.value = num;
  zoomLabel.textContent = `${Math.round(scale * 100)}%`;
  document.title = `(${num}/${activeDoc.numPages}) ${fileNameEl.textContent}`;

  // Fetch textContent once to power Printed Number, Search Cache, and TextLayer
  let textContent = null;
  try {
    textContent = await page.getTextContent();
  } catch {
    textContent = null;
  }
  if (seq !== renderSeq || activeDoc !== pdfDoc) return;

  if (textContent && !pageSpansCache.has(num)) {
    pageSpansCache.set(num, extractSpanDescriptors(textContent));
  }

  if (updateMeta) {
    const printedPage = textContent
      ? extractPrintedSlideNumberFromContent(textContent, baseViewport, num)
      : null;
    recordPrintedMapping(num, printedPage);
    lastPrintedPage = printedPage;
    printedBadge.textContent = printedPage
      ? `Slide: ${printedPage}`
      : "Slide: -";

    saveState();
    if (notify) {
      notifyAI(num, printedPage, { userInitiated, force });
    }
  }

  // Render pixel-aligned PDF.js 6.5 TextLayer
  let textLayerPromise = Promise.resolve();
  if (textContent) {
    textLayerEl.replaceChildren();
    const textLayer = new pdfjsLib.TextLayer({
      textContentSource: textContent,
      container: textLayerEl,
      viewport,
    });
    activeTextLayer = textLayer;
    textLayerPromise = textLayer.render().catch((err) => {
      if (err?.name !== "AbortException") {
        console.error("[AI Slide Sync] TextLayer render error:", err);
      }
    });
  }

  try {
    await Promise.all([renderTask.promise, textLayerPromise]);
  } catch (err) {
    if (
      err?.name !== "RenderingCancelledException" &&
      err?.name !== "AbortException"
    ) {
      console.error("[AI Slide Sync] PDF render error:", err);
    }
  } finally {
    if (activeRenderTask === renderTask) {
      activeRenderTask = null;
    }
  }

  if (seq !== renderSeq || activeDoc !== pdfDoc) return;

  if (searchQuery) {
    const shouldScroll = pendingScrollToActiveMatch;
    pendingScrollToActiveMatch = false;
    applySearchHighlightsToCurrentPage({ scrollToActive: shouldScroll });
  }
}

function showLoadError(message, showFileAccessHint = false) {
  pageWrapper.style.display = "none";
  dropHint.style.display = "block";
  dropHint.replaceChildren();

  const line1 = document.createElement("div");
  line1.textContent = message;
  dropHint.append(line1);

  if (showFileAccessHint) {
    const line2 = document.createElement("small");
    line2.textContent =
      `اگر دسترسی به فایل‌های محلی فعال نیست: chrome://extensions/?id=${chrome.runtime.id} ` +
      `← گزینه «Allow access to file URLs» را روشن کنید و صفحه را رفرش کنید.`;
    dropHint.append(document.createElement("br"), line2);
  }
}

async function openPdfData(buffer, name, size, hashPage = null) {
  if (!V.hasPdfMagicBytes(buffer)) {
    throw Object.assign(new Error("INVALID_PDF_HEADER"), {
      code: "INVALID_PDF_HEADER",
    });
  }

  const gen = ++loadGeneration;
  await closeCurrentDocument();
  if (gen !== loadGeneration) return;

  const loadingTask = pdfjsLib.getDocument({
    data: buffer,
    cMapUrl: chrome.runtime.getURL("lib/cmaps/"),
    cMapPacked: true,
    standardFontDataUrl: chrome.runtime.getURL("lib/standard_fonts/"),
    wasmUrl: chrome.runtime.getURL("lib/wasm/"),
    useWasm: false,
  });
  currentLoadingTask = loadingTask;

  let loadedDoc;
  try {
    loadedDoc = await loadingTask.promise;
  } catch (err) {
    if (currentLoadingTask === loadingTask) {
      currentLoadingTask = null;
    }
    throw err;
  }

  if (gen !== loadGeneration) {
    loadedDoc.destroy().catch(() => {});
    return;
  }

  currentLoadingTask = null;
  pdfDoc = loadedDoc;
  lastPrintedPage = null;

  fileNameEl.textContent = name;
  fileNameEl.title = name;
  pageCount.textContent = `/ ${pdfDoc.numPages}`;
  pageInput.max = pdfDoc.numPages;

  dropHint.style.display = "none";
  pageWrapper.style.display = "block";

  const v3Key = await computeStorageKey(name, size);
  const legacyKey = `pdfStateV2_${name}_${size}`;
  if (gen !== loadGeneration || pdfDoc !== loadedDoc) return;

  currentStorageKey = v3Key;
  const saved = await loadSavedFileState(v3Key, legacyKey);
  if (gen !== loadGeneration || pdfDoc !== loadedDoc) return;

  let startPage = 1;
  if (saved && typeof saved === "object") {
    if (
      Number.isInteger(saved.lastPage) &&
      saved.lastPage >= 1 &&
      saved.lastPage <= pdfDoc.numPages
    ) {
      startPage = saved.lastPage;
    }
    offsetInput.value = V.isSafeIntInRange(
      saved.offset,
      V.MIN_OFFSET,
      V.MAX_OFFSET,
    )
      ? saved.offset
      : 0;
    syncModeEl.value = V.ALLOWED_SYNC_MODES.has(saved.mode)
      ? saved.mode
      : "slide_prefix";
  } else {
    offsetInput.value = 0;
    syncModeEl.value = "slide_prefix";
  }

  if (hashPage && hashPage >= 1 && hashPage <= pdfDoc.numPages) {
    startPage = hashPage;
  }

  syncBasePage = startPage;
  goToPage(startPage, { userInitiated: false, force: true });

  if (!searchBar.hidden && searchInput.value.trim()) {
    runGlobalSearch(searchInput.value);
  }
}

function formatPdfError(name, err) {
  if (err?.name === "PasswordException") {
    return `فایل «${name}» دارای رمز عبور است و فعلاً پشتیبانی نمی‌شود.`;
  }
  if (
    err?.code === "INVALID_PDF_HEADER" ||
    err?.name === "InvalidPDFException"
  ) {
    return `فایل «${name}» یک سند PDF معتبر نیست.`;
  }
  return `باز کردن «${name}» ممکن نشد.`;
}

async function loadPdfFile(file) {
  if (!file) return;
  if (!V.isValidPdfFileObject(file)) {
    showLoadError("لطفاً فقط فایل با فرمت PDF انتخاب کنید.", false);
    return;
  }

  history.replaceState(null, "", location.pathname);

  try {
    const buffer = await file.arrayBuffer();
    await openPdfData(buffer, file.name, file.size);
  } catch (err) {
    console.error("[AI Slide Sync] manual load error:", err);
    showLoadError(formatPdfError(file.name, err), false);
  }
}

function readFileUrl(url) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url);
    xhr.responseType = "arraybuffer";
    xhr.onload = () => {
      if (xhr.response && xhr.response.byteLength > 0) {
        resolve(xhr.response);
      } else {
        reject(new Error(`خواندن فایل ناموفق بود (status ${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error("خطای دسترسی به فایل"));
    xhr.send();
  });
}

async function loadPdfFromUrl(rawUrl) {
  const parsed = V.parseLocalPdfFileParam(rawUrl);
  if (!parsed.ok) {
    showLoadError(
      "آدرس فایل نامعتبر است. فقط فایل‌های محلی با پسوند PDF (file:///) مجاز هستند.",
      false,
    );
    return;
  }

  try {
    const buffer = await readFileUrl(parsed.fetchUrl);
    const size = buffer.byteLength;
    await openPdfData(buffer, parsed.fileName, size, parsed.hashPage);
  } catch (err) {
    console.error("[AI Slide Sync] load error:", err);
    const needsAccessHint =
      err?.code !== "INVALID_PDF_HEADER" && err?.name !== "PasswordException";
    showLoadError(formatPdfError(parsed.fileName, err), needsAccessHint);
  }
}

// --- File Picker, Drag & Drop, Navigation, Zoom, Shortcuts ---

fileInput.addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (file) loadPdfFile(file);
});

document.addEventListener("dragenter", (e) => {
  e.preventDefault();
  dragDepth += 1;
  document.body.classList.add("dragging");
});
document.addEventListener("dragover", (e) => {
  e.preventDefault();
});
document.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    document.body.classList.remove("dragging");
  }
});
document.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("dragging");
  const file = e.dataTransfer?.files?.[0];
  if (file) loadPdfFile(file);
});

document.getElementById("prevBtn").addEventListener("click", () => {
  goToPage(currentPage - 1, { userInitiated: true });
});
document.getElementById("nextBtn").addEventListener("click", () => {
  goToPage(currentPage + 1, { userInitiated: true });
});

pageInput.addEventListener("change", () => {
  const val = Number.parseInt(pageInput.value, 10);
  if (!Number.isNaN(val)) {
    goToPage(val, { userInitiated: true, force: true });
  } else if (pdfDoc) {
    pageInput.value = currentPage;
  }
});

offsetInput.addEventListener("change", () => {
  const val = Number.parseInt(offsetInput.value, 10);
  if (!V.isSafeIntInRange(val, V.MIN_OFFSET, V.MAX_OFFSET)) {
    offsetInput.value = 0;
  }
  saveState();
  if (pdfDoc)
    notifyAI(currentPage, lastPrintedPage, {
      userInitiated: true,
      force: true,
    });
});

syncModeEl.addEventListener("change", () => {
  saveState();
  if (pdfDoc)
    notifyAI(currentPage, lastPrintedPage, {
      userInitiated: true,
      force: true,
    });
});

scrollOffsetInput.addEventListener("change", () => {
  const value = Number.parseInt(scrollOffsetInput.value, 10);
  const safeValue = Number.isSafeInteger(value)
    ? Math.min(Math.max(value, V.MIN_SCROLL_OFFSET_PX), V.MAX_SCROLL_OFFSET_PX)
    : 0;
  scrollOffsetInput.value = String(safeValue);
  chrome.storage.local.set({ syncScrollOffsetPx: safeValue }).catch(() => {});
  if (pdfDoc)
    notifyAI(currentPage, lastPrintedPage, {
      userInitiated: false,
      force: true,
    });
});

syncToggle.addEventListener("change", () => {
  chrome.storage.local.set({ syncEnabled: syncToggle.checked }).catch(() => {});
  if (!syncToggle.checked) {
    setSyncStatus(
      "disconnected",
      "همگام‌سازی خاموش است (از منوی تنظیمات فعال کنید)",
    );
  } else if (pdfDoc) {
    notifyAI(currentPage, lastPrintedPage, {
      userInitiated: true,
      force: true,
    });
  } else {
    refreshAiTabsState();
  }
});

document.getElementById("zoomInBtn").addEventListener("click", () => {
  fitWidthMode = false;
  currentScale = Math.min(currentScale + 0.15, 4);
  if (pdfDoc) renderPage(currentPage, { notify: false, updateMeta: false });
});

document.getElementById("zoomOutBtn").addEventListener("click", () => {
  fitWidthMode = false;
  currentScale = Math.max(currentScale - 0.15, 0.4);
  if (pdfDoc) renderPage(currentPage, { notify: false, updateMeta: false });
});

document.getElementById("fitWidthBtn").addEventListener("click", () => {
  fitWidthMode = true;
  if (pdfDoc) renderPage(currentPage, { notify: false, updateMeta: false });
});

window.addEventListener("resize", () => {
  if (!pdfDoc || !fitWidthMode) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (pdfDoc && fitWidthMode) {
      renderPage(currentPage, { notify: false, updateMeta: false });
    }
  }, 150);
});

// Keyboard shortcuts: Ctrl+F search, Escape closes popovers/search, Arrows turn pages
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
    e.preventDefault();
    setSettingsPopoverOpen(false);
    setSendMenuOpen(false);
    openSearchBar();
    return;
  }

  if (e.key === "Escape") {
    if (!settingsPopover.hidden) {
      setSettingsPopoverOpen(false);
      return;
    }
    if (!sendMenuPopover.hidden) {
      setSendMenuOpen(false);
      return;
    }
    if (!searchBar.hidden) {
      closeSearchBar();
      return;
    }
  }

  if (!pdfDoc) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  const active = document.activeElement;
  if (
    active &&
    (active.tagName === "INPUT" ||
      active.tagName === "TEXTAREA" ||
      active.tagName === "SELECT" ||
      active.isContentEditable)
  ) {
    return;
  }

  if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "PageDown") {
    e.preventDefault();
    goToPage(currentPage + 1, { userInitiated: true });
  } else if (
    e.key === "ArrowLeft" ||
    e.key === "ArrowUp" ||
    e.key === "PageUp"
  ) {
    e.preventDefault();
    goToPage(currentPage - 1, { userInitiated: true });
  }
});

// Wheel pagination (does not interfere with Ctrl+Wheel / Pinch-Zoom)
container.addEventListener(
  "wheel",
  (e) => {
    if (!pdfDoc || wheelLock) return;
    if (e.ctrlKey || e.metaKey) return;
    if (Math.abs(e.deltaY) < 4) return;

    const atBottom =
      container.scrollTop + container.clientHeight >=
      container.scrollHeight - 2;
    const atTop = container.scrollTop <= 2;

    if (e.deltaY > 0 && atBottom && currentPage < pdfDoc.numPages) {
      e.preventDefault();
      wheelLock = true;
      goToPage(currentPage + 1, { userInitiated: true });
      container.scrollTop = 0;
      setTimeout(() => {
        wheelLock = false;
      }, 250);
    } else if (e.deltaY < 0 && atTop && currentPage > 1) {
      e.preventDefault();
      wheelLock = true;
      goToPage(currentPage - 1, { userInitiated: true });
      container.scrollTop = 0;
      setTimeout(() => {
        wheelLock = false;
      }, 250);
    }
  },
  { passive: false },
);

autoOpenToggle.addEventListener("change", () => {
  chrome.storage.local
    .set({ autoOpen: autoOpenToggle.checked })
    .catch(() => {});
});

autoContinueToggle.addEventListener("change", () => {
  chrome.storage.local
    .set({ autoContinue: autoContinueToggle.checked })
    .catch(() => {});
  // Send both ON and OFF transitions so the content script can cancel retries.
  if (pdfDoc) {
    notifyAI(currentPage, lastPrintedPage, {
      userInitiated: false,
      force: true,
    });
  }
});

// Hydrate preferences & AI tab state before opening initial PDF
async function init() {
  try {
    const prefs = await chrome.storage.local.get([
      "autoOpen",
      "autoContinue",
      "syncEnabled",
      "continuePrompt",
      "quickSendAutoSend",
      "syncScrollOffsetPx",
      SLIDE_PROMPTS_STORAGE_KEY,
    ]);
    autoOpenToggle.checked = prefs.autoOpen !== false;
    autoContinueToggle.checked = prefs.autoContinue !== false;
    syncToggle.checked = prefs.syncEnabled !== false;
    quickSendAutoToggle.checked = prefs.quickSendAutoSend === true;
    const savedScrollOffset = Number.isSafeInteger(prefs.syncScrollOffsetPx)
      ? Math.min(
          Math.max(prefs.syncScrollOffsetPx, V.MIN_SCROLL_OFFSET_PX),
          V.MAX_SCROLL_OFFSET_PX,
        )
      : 0;
    scrollOffsetInput.value = String(savedScrollOffset);
    savedContinuePrompt = SA.resolveContinuePrompt(prefs.continuePrompt);
    continuePromptInput.value = savedContinuePrompt;
    slidePrompts = SA.normalizeSlidePrompts(prefs[SLIDE_PROMPTS_STORAGE_KEY]);
    renderSlidePromptButtons();
    updateMatchNavigator(0, 0);
    updateSendModeHint();
    chrome.storage.local
      .set({ [SLIDE_PROMPTS_STORAGE_KEY]: slidePrompts })
      .catch(() => {});
  } catch {
    // Keep HTML defaults on storage error
  }

  await refreshAiTabsState();

  const initialFile = new URLSearchParams(location.search).get("file");
  if (initialFile) {
    await loadPdfFromUrl(initialFile);
  }
}

const SEND_MENU_MAX_WIDTH = 320;
const SEND_MENU_MAX_HEIGHT = 680;
const SEND_MENU_VIEWPORT_MARGIN = 8;
const SEND_MENU_ANCHOR_GAP = 8;
let sendMenuListenersAttached = false;

function computeSendMenuLayout({
  anchorRect,
  viewportWidth,
  viewportHeight,
  contentHeight = 0,
  maxWidth = SEND_MENU_MAX_WIDTH,
  maxHeight = SEND_MENU_MAX_HEIGHT,
  margin = SEND_MENU_VIEWPORT_MARGIN,
  gap = SEND_MENU_ANCHOR_GAP,
}) {
  const safeVw = Math.max(
    0,
    Number.isFinite(viewportWidth) ? viewportWidth : 0,
  );
  const safeVh = Math.max(
    0,
    Number.isFinite(viewportHeight) ? viewportHeight : 0,
  );
  const usableWidth = Math.max(0, safeVw - margin * 2);
  const usableHeight = Math.max(0, safeVh - margin * 2);

  const width = Math.floor(Math.min(maxWidth, usableWidth));
  const maxAllowedHeight = Math.floor(Math.min(maxHeight, usableHeight));
  const desiredHeight =
    Number.isFinite(contentHeight) && contentHeight > 0
      ? Math.min(Math.ceil(contentHeight), maxAllowedHeight)
      : maxAllowedHeight;

  // Prefer right-aligning with #sendMenuBtn (matches fullscreen layout),
  // then clamp strictly inside [margin, viewportWidth - margin - width].
  const preferredLeft = anchorRect.right - width;
  const maxLeft = Math.max(margin, Math.floor(safeVw - margin - width));
  const left = Math.min(Math.max(Math.round(preferredLeft), margin), maxLeft);

  const spaceBelow = safeVh - anchorRect.bottom - gap - margin;
  const spaceAbove = anchorRect.top - gap - margin;

  let placement = "below";
  let appliedMaxHeight = maxAllowedHeight;
  let top = margin;

  if (spaceBelow >= desiredHeight) {
    placement = "below";
    appliedMaxHeight = Math.floor(
      Math.min(maxAllowedHeight, Math.max(0, spaceBelow)),
    );
    top = anchorRect.bottom + gap;
  } else if (spaceAbove >= desiredHeight) {
    placement = "above";
    appliedMaxHeight = Math.floor(
      Math.min(maxAllowedHeight, Math.max(0, spaceAbove)),
    );
    top = anchorRect.top - gap - desiredHeight;
  } else if (spaceAbove > spaceBelow && spaceAbove > 0) {
    placement = "above";
    appliedMaxHeight = Math.floor(Math.min(maxAllowedHeight, spaceAbove));
    const renderedHeight = Math.min(desiredHeight, appliedMaxHeight);
    top = anchorRect.top - gap - renderedHeight;
  } else if (spaceBelow > 0) {
    placement = "below";
    appliedMaxHeight = Math.floor(Math.min(maxAllowedHeight, spaceBelow));
    top = anchorRect.bottom + gap;
  } else {
    // Neither side has positive room; stay inside viewport with internal scroll.
    placement = "clamped";
    appliedMaxHeight = maxAllowedHeight;
    top = margin;
  }

  const effectiveHeight = Math.min(desiredHeight, appliedMaxHeight);
  const maxTop = Math.max(
    margin,
    Math.floor(safeVh - margin - effectiveHeight),
  );
  top = Math.min(Math.max(Math.round(top), margin), maxTop);

  return {
    left,
    top,
    width,
    maxHeight: Math.max(0, appliedMaxHeight),
    placement,
  };
}

function positionSendMenuPopover() {
  if (!sendMenuPopover || sendMenuPopover.hidden || !sendMenuBtn) return;

  const viewportWidth =
    window.innerWidth || document.documentElement?.clientWidth || 0;
  const viewportHeight =
    window.innerHeight || document.documentElement?.clientHeight || 0;
  const anchorRect = sendMenuBtn.getBoundingClientRect();

  const usableWidth = Math.max(
    0,
    viewportWidth - SEND_MENU_VIEWPORT_MARGIN * 2,
  );
  const measureWidth = Math.floor(Math.min(SEND_MENU_MAX_WIDTH, usableWidth));

  // Measure natural content height at the final constrained width so line wraps match.
  sendMenuPopover.style.width = `${measureWidth}px`;
  sendMenuPopover.style.maxHeight = "none";
  const contentHeight = sendMenuPopover.scrollHeight || 0;

  const layout = computeSendMenuLayout({
    anchorRect,
    viewportWidth,
    viewportHeight,
    contentHeight,
  });

  sendMenuPopover.style.width = `${layout.width}px`;
  sendMenuPopover.style.maxHeight = `${layout.maxHeight}px`;
  sendMenuPopover.style.left = `${layout.left}px`;
  sendMenuPopover.style.top = `${layout.top}px`;
  sendMenuPopover.dataset.placement = layout.placement;
}

function handleSendMenuViewportChange(event) {
  if (sendMenuPopover.hidden) {
    detachSendMenuRepositionListeners();
    return;
  }
  if (
    event &&
    event.type === "scroll" &&
    event.target &&
    (event.target === sendMenuPopover ||
      sendMenuPopover.contains?.(event.target))
  ) {
    return;
  }
  positionSendMenuPopover();
}

function attachSendMenuRepositionListeners() {
  if (sendMenuListenersAttached) return;
  window.addEventListener("resize", handleSendMenuViewportChange);
  window.addEventListener("scroll", handleSendMenuViewportChange, true);
  sendMenuListenersAttached = true;
}

function detachSendMenuRepositionListeners() {
  if (!sendMenuListenersAttached) return;
  window.removeEventListener("resize", handleSendMenuViewportChange);
  window.removeEventListener("scroll", handleSendMenuViewportChange, true);
  sendMenuListenersAttached = false;
}

function setSettingsPopoverOpen(open) {
  if (open) setSendMenuOpen(false);
  settingsPopover.hidden = !open;
  settingsBtn.setAttribute("aria-expanded", String(open));
  settingsBtn.classList.toggle("active", open);
}

function setSendMenuOpen(open) {
  if (open) {
    setSettingsPopoverOpen(false);
    sendMenuPopover.hidden = false;
    sendMenuBtn.setAttribute("aria-expanded", "true");
    sendMenuBtn.classList.add("active");
    updateSendModeHint();
    positionSendMenuPopover();
    attachSendMenuRepositionListeners();
    return;
  }
  detachSendMenuRepositionListeners();
  closePromptManager({ reposition: false });
  sendMenuPopover.hidden = true;
  sendMenuBtn.setAttribute("aria-expanded", "false");
  sendMenuBtn.classList.remove("active");
  updateSendModeHint();
}

function clearPromptEditor() {
  editingSlidePromptId = null;
  promptEditorName.value = "";
  promptEditorText.value = "";
  promptEditorError.textContent = "";
  promptSaveBtn.textContent = "افزودن پرامپت";
  promptDeleteBtn.hidden = true;
  if (!sendMenuPopover.hidden) positionSendMenuPopover();
}

function loadPromptIntoEditor(prompt) {
  editingSlidePromptId = prompt.id;
  promptEditorName.value = prompt.label;
  promptEditorText.value = prompt.prompt;
  promptEditorError.textContent = "";
  promptSaveBtn.textContent = "ذخیره تغییرات";
  promptDeleteBtn.hidden = Boolean(prompt.builtIn);
  if (!sendMenuPopover.hidden) positionSendMenuPopover();
}

function openPromptManager() {
  sendMenuMain.hidden = true;
  promptManagerPanel.hidden = false;
  renderPromptManagerItems();
  clearPromptEditor();
}

function closePromptManager({ reposition = true } = {}) {
  promptManagerPanel.hidden = true;
  sendMenuMain.hidden = false;
  if (reposition && !sendMenuPopover.hidden) {
    positionSendMenuPopover();
  }
}

async function persistSlidePrompts() {
  slidePrompts = SA.normalizeSlidePrompts(slidePrompts);
  await chrome.storage.local.set({ [SLIDE_PROMPTS_STORAGE_KEY]: slidePrompts });
  renderSlidePromptButtons();
  renderPromptManagerItems();
  if (!sendMenuPopover.hidden) positionSendMenuPopover();
}

// در listener دکمه بازگشت از مدیریت پرامپت:
// promptManagerCloseBtn.addEventListener("click", () => closePromptManager());

// در pagehide:
window.addEventListener("pagehide", () => {
  detachSendMenuRepositionListeners();
  closeCurrentDocument().catch(() => {});
});

init();
