const AI_URLS = [
  "https://gemini.google.com/*",
  "https://chatgpt.com/*",
  "https://chat.openai.com/*",
  "https://claude.ai/*",
  'https://chat.deepseek.com/*'
];

const VIEWER_URL = chrome.runtime.getURL("viewer.html");

// آیا آدرس، یک فایل PDF محلی (file:///...pdf) است؟
function isLocalPdf(url) {
  if (!url || !/^file:\/\//i.test(url)) return false;
  const path = url.split("#")[0].split("?")[0];
  return /\.pdf$/i.test(path);
}

function buildViewerUrl(pdfUrl) {
  return `${VIEWER_URL}?file=${encodeURIComponent(pdfUrl)}`;
}

async function isAutoOpenEnabled() {
  const { autoOpen } = await chrome.storage.local.get("autoOpen");
  return autoOpen !== false; // پیش‌فرض: فعال
}

// وقتی یک PDF محلی در تب باز می‌شود، خودکار در نمایشگر همگام باز شود
// (بدون نیاز به انتخاب دستی فایل با دکمه Open PDF)
chrome.webNavigation.onBeforeNavigate.addListener(
  async (details) => {
    if (details.frameId !== 0) return;
    if (!isLocalPdf(details.url)) return;
    if (!(await isAutoOpenEnabled())) return;
    chrome.tabs.update(details.tabId, { url: buildViewerUrl(details.url) });
  },
  { url: [{ schemes: ["file"] }] }
);

// کلیک روی آیکن اکستنشن:
// اگر تب فعلی یک PDF محلی است، همان را در نمایشگر همگام باز می‌کند؛ وگرنه نمایشگر خالی
chrome.action.onClicked.addListener((tab) => {
  if (tab && isLocalPdf(tab.url)) {
    chrome.tabs.update(tab.id, { url: buildViewerUrl(tab.url) });
  } else {
    chrome.tabs.create({ url: VIEWER_URL });
  }
});

async function queryUniqueAiTabs() {
  const tabs = await chrome.tabs.query({ url: AI_URLS });
  const byId = new Map();
  for (const tab of tabs) {
    if (typeof tab.id === 'number' && !byId.has(tab.id)) {
      byId.set(tab.id, tab);
    }
  }
  return Array.from(byId.values());
}

const lastDeliveredByTab = new Map();
const DEDUP_STORAGE_KEY = 'aiSlideSyncLastDeliveredByTab';

async function loadDedupMap() {
  if (!chrome.storage?.session) return lastDeliveredByTab;
  const data = await chrome.storage.session.get(DEDUP_STORAGE_KEY);
  const stored = data?.[DEDUP_STORAGE_KEY] || {};
  for (const [tabId, sig] of Object.entries(stored)) {
    lastDeliveredByTab.set(Number(tabId), sig);
  }
  return lastDeliveredByTab;
}

async function saveDedupEntry(tabId, signature) {
  lastDeliveredByTab.set(tabId, signature);
  if (!chrome.storage?.session) return;
  const obj = {};
  for (const [id, sig] of lastDeliveredByTab.entries()) {
    obj[String(id)] = sig;
  }
  await chrome.storage.session.set({ [DEDUP_STORAGE_KEY]: obj });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  lastDeliveredByTab.delete(tabId);
  if (chrome.storage?.session) {
    const obj = {};
    for (const [id, sig] of lastDeliveredByTab.entries()) {
      obj[String(id)] = sig;
    }
    chrome.storage.session.set({ [DEDUP_STORAGE_KEY]: obj }).catch(() => {});
  }
});

// Track the most recently focused AI tab for single-target actions (e.g., auto-continue).
let lastActiveAiTabId = null;
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.url && isSupportedAiUrl(tab.url)) {
      lastActiveAiTabId = tabId;
    }
  } catch {
    // Tab may have closed before get() resolved.
  }
});

function isSupportedAiUrl(url) {
  try {
    const host = new URL(url).hostname;
    return (
      host === 'gemini.google.com' ||
      host === 'chatgpt.com' ||
      host === 'chat.openai.com' ||
      host === 'claude.ai' ||
      host === 'chat.deepseek.com'
    );
  } catch {
    return false;
  }
}

// Use for slide sync broadcasts (deduped per tab so identical state isn't spammed).
async function broadcastSyncMessage(message, { force = false } = {}) {
  await loadDedupMap();
  const tabs = await queryUniqueAiTabs();
  const signature = JSON.stringify({
    type: message.type,
    page: message.page ?? message.slide ?? null,
    mode: message.mode ?? null,
    offset: message.offset ?? 0,
    printed: message.printedNumber ?? message.printed ?? null,
  });

  const results = [];
  for (const tab of tabs) {
    if (!force && lastDeliveredByTab.get(tab.id) === signature) {
      continue;
    }
    try {
      const response = await chrome.tabs.sendMessage(tab.id, message);
      await saveDedupEntry(tab.id, signature);
      results.push({ tabId: tab.id, ok: true, response });
    } catch (err) {
      // Expected if an AI tab was open before extension reload or still loading.
      results.push({ tabId: tab.id, ok: false, error: err?.message || String(err) });
    }
  }
  return results;
}

// Use for one-shot actions (e.g., triggering auto-continue from toolbar/viewer)
// so multiple open AI tabs never fire duplicate continue prompts simultaneously.
async function sendToPrimaryAiTab(message) {
  const tabs = await queryUniqueAiTabs();
  if (tabs.length === 0) return { ok: false, reason: 'no_ai_tab' };

  const target =
    tabs.find((t) => t.id === lastActiveAiTabId) ||
    tabs.find((t) => t.active) ||
    tabs[0];

  try {
    const response = await chrome.tabs.sendMessage(target.id, message);
    return { ok: true, tabId: target.id, response };
  } catch (err) {
    return { ok: false, tabId: target.id, reason: err?.message || String(err) };
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== "PDF_PAGE_CHANGED") return;

  chrome.tabs.query({ url: AI_URLS }, (tabs) => {
    for (const tab of tabs) {
      chrome.tabs
        .sendMessage(tab.id, {
          type: "SYNC_TO_PAGE",
          filePage: msg.filePage,
          printedPage: msg.printedPage,
          totalPages: msg.totalPages,
          autoContinue: msg.autoContinue,
          mode: msg.mode,
          offset: msg.offset
        })
        .catch(() => {});
    }
  });
});
