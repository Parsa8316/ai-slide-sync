const AI_URLS = [
  "https://gemini.google.com/*",
  "https://chatgpt.com/*",
  "https://claude.ai/*"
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
