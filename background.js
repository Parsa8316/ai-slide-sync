const AI_URLS = [
  "https://gemini.google.com/*",
  "https://chatgpt.com/*",
  "https://claude.ai/*"
];

chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL("viewer.html") });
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
          mode: msg.mode,
          offset: msg.offset
        })
        .catch(() => {});
    }
  });
});