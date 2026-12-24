const test = require("node:test");
const assert = require("node:assert/strict");

const V = require("../src/shared/validation.js");

test("isSupportedAiUrl allows only exact HTTPS supported AI origins", () => {
  assert.equal(V.isSupportedAiUrl("https://gemini.google.com/app/abc"), true);
  assert.equal(V.isSupportedAiUrl("https://chatgpt.com/c/123"), true);
  assert.equal(V.isSupportedAiUrl("https://chat.openai.com/"), true);
  assert.equal(V.isSupportedAiUrl("https://claude.ai/chat/xyz"), true);
  assert.equal(V.isSupportedAiUrl("https://chat.deepseek.com/a/chat/s/1"), true);

  // Reject non-HTTPS, spoofed subdomains, arbitrary origins, malformed URLs
  assert.equal(V.isSupportedAiUrl("http://chatgpt.com/"), false);
  assert.equal(V.isSupportedAiUrl("https://evil.chatgpt.com/"), false);
  assert.equal(V.isSupportedAiUrl("https://chatgpt.com.evil.com/"), false);
  assert.equal(V.isSupportedAiUrl("https://example.com/"), false);
  assert.equal(V.isSupportedAiUrl("file:///C:/slides.pdf"), false);
  assert.equal(V.isSupportedAiUrl("javascript:alert(1)"), false);
  assert.equal(V.isSupportedAiUrl(""), false);
  assert.equal(V.isSupportedAiUrl(null), false);
});

test("parseLocalPdfFileParam strictly allows only file:///*.pdf URLs", () => {
  const ok = V.parseLocalPdfFileParam(
    "file:///C:/Users/Test/%D8%AF%D8%B1%D8%B3%201.pdf#page=12"
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.hashPage, 12);
  assert.equal(ok.fileName, "درس 1.pdf");
  assert.equal(ok.fetchUrl.includes("#"), false);

  const upperExt = V.parseLocalPdfFileParam("file:///tmp/Lecture.PDF?v=1#foo=1&page=3");
  assert.equal(upperExt.ok, true);
  assert.equal(upperExt.hashPage, 3);
  assert.equal(upperExt.fileName, "Lecture.PDF");

  // Security rejections: non-file protocols, SSRF, arbitrary local files
  for (const bad of [
    "https://chatgpt.com/api/auth/session",
    "https://example.com/doc.pdf",
    "http://127.0.0.1:8080/secret.pdf",
    "chrome-extension://abcdef/manifest.json",
    "javascript:alert(1)//.pdf",
    "data:application/pdf;base64,JVBERi0=",
    "file:///C:/Users/victim/.ssh/id_rsa",
    "file:///etc/passwd",
    "file:///C:/secrets.txt#.pdf",
    "file:///C:/secrets.txt?.pdf",
    "",
    "not a url",
  ]) {
    const res = V.parseLocalPdfFileParam(bad);
    assert.equal(res.ok, false, `Expected rejection for: ${bad}`);
  }
});

test("hasPdfMagicBytes validates %PDF- signature within first 1024 bytes", () => {
  const valid = new TextEncoder().encode("%PDF-1.7\n1 0 obj");
  assert.equal(V.hasPdfMagicBytes(valid), true);
  assert.equal(V.hasPdfMagicBytes(valid.buffer), true);

  const withLeadingJunk = new TextEncoder().encode("   \n%PDF-2.0\n");
  assert.equal(V.hasPdfMagicBytes(withLeadingJunk), true);

  const htmlFile = new TextEncoder().encode("<!DOCTYPE html><html></html>");
  assert.equal(V.hasPdfMagicBytes(htmlFile), false);

  const privateKey = new TextEncoder().encode("-----BEGIN OPENSSH PRIVATE KEY-----");
  assert.equal(V.hasPdfMagicBytes(privateKey), false);

  const tooShort = new TextEncoder().encode("%PDF");
  assert.equal(V.hasPdfMagicBytes(tooShort), false);
});

test("isValidPdfFileObject supports Windows empty MIME type for .pdf files", () => {
  assert.equal(V.isValidPdfFileObject({ name: "a.pdf", type: "application/pdf" }), true);
  assert.equal(V.isValidPdfFileObject({ name: "a.pdf", type: "application/x-pdf" }), true);
  assert.equal(V.isValidPdfFileObject({ name: "slides.PDF", type: "" }), true);
  assert.equal(
    V.isValidPdfFileObject({ name: "slides.pdf", type: "application/octet-stream" }),
    true
  );

  assert.equal(V.isValidPdfFileObject({ name: "script.exe", type: "" }), false);
  assert.equal(V.isValidPdfFileObject({ name: "fake.pdf", type: "text/html" }), false);
  assert.equal(V.isValidPdfFileObject(null), false);
});

test("shouldAutoRedirectLocalPdf prevents Back-button trap while keeping normal auto-open", () => {
  const viewerBaseUrl = "chrome-extension://test-ext-id/viewer.html";
  const pdfUrl = "file:///C:/Lectures/Week%201.pdf";
  const otherPdfUrl = "file:///C:/Lectures/Week%202.pdf";
  const viewerUrlForPdf = `${viewerBaseUrl}?file=${encodeURIComponent(pdfUrl)}`;
  const viewerUrlWithHash = `${viewerBaseUrl}?file=${encodeURIComponent(pdfUrl + "#page=4")}`;

  // Fresh open from blank/other tab -> redirect
  assert.equal(
    V.shouldAutoRedirectLocalPdf({
      targetUrl: pdfUrl,
      currentTabUrl: "",
      viewerBaseUrl,
      autoOpenEnabled: true,
    }),
    true
  );

  // Back button from viewer.html?file=<same pdf> -> DO NOT trap!
  assert.equal(
    V.shouldAutoRedirectLocalPdf({
      targetUrl: pdfUrl,
      currentTabUrl: viewerUrlForPdf,
      viewerBaseUrl,
      autoOpenEnabled: true,
    }),
    false
  );

  // Back button even when hash differed (#page=4) -> DO NOT trap!
  assert.equal(
    V.shouldAutoRedirectLocalPdf({
      targetUrl: pdfUrl,
      currentTabUrl: viewerUrlWithHash,
      viewerBaseUrl,
      autoOpenEnabled: true,
    }),
    false
  );

  // Navigating from viewer showing Week 1 to a DIFFERENT PDF (Week 2) -> redirect!
  assert.equal(
    V.shouldAutoRedirectLocalPdf({
      targetUrl: otherPdfUrl,
      currentTabUrl: viewerUrlForPdf,
      viewerBaseUrl,
      autoOpenEnabled: true,
    }),
    true
  );

  // Disabled autoOpen -> never redirect
  assert.equal(
    V.shouldAutoRedirectLocalPdf({
      targetUrl: pdfUrl,
      currentTabUrl: "",
      viewerBaseUrl,
      autoOpenEnabled: false,
    }),
    false
  );
});

test("isTrustedViewerSender accepts only viewer.html from own extension id", () => {
  const extId = "abcdefghijklmnop";
  const viewerBase = `chrome-extension://${extId}/viewer.html`;

  assert.equal(
    V.isTrustedViewerSender(
      { id: extId, url: `${viewerBase}?file=file%3A%2F%2F%2Fa.pdf` },
      extId,
      viewerBase
    ),
    true
  );

  // Reject content script sender from AI tab
  assert.equal(
    V.isTrustedViewerSender(
      { id: extId, url: "https://chatgpt.com/c/123" },
      extId,
      viewerBase
    ),
    false
  );

  // Reject different extension id
  assert.equal(
    V.isTrustedViewerSender(
      { id: "other-ext", url: viewerBase },
      extId,
      viewerBase
    ),
    false
  );
});

test("validatePageChangedMessage strictly enforces schema and rejects RegExp injection", () => {
  const valid = V.validatePageChangedMessage({
    type: "PDF_PAGE_CHANGED",
    filePage: 7,
    printedPage: 5,
    totalPages: 42,
    autoContinue: true,
    continuePrompt: "  بقیه اسلایدها را ادامه بده  ",
    mode: "printed",
    offset: -2,
    userInitiated: true,
    targetTabId: 99,
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.data, {
    filePage: 7,
    printedPage: 5,
    totalPages: 42,
    autoContinue: true,
    continuePrompt: "بقیه اسلایدها را ادامه بده",
    mode: "printed",
    offset: -2,
    userInitiated: true,
    force: false,
    targetTabId: 99,
    fileKey: null,
  });

  // Empty or overly long continuePrompt falls back safely to default
  const fallbackPrompt = V.validatePageChangedMessage({
    filePage: 1,
    continuePrompt: "   ",
  });
  assert.equal(fallbackPrompt.ok, true);
  assert.equal(fallbackPrompt.data.continuePrompt, "ادامه بده");

  // Reject non-integer / string / ReDoS payloads
  assert.equal(
    V.validatePageChangedMessage({ filePage: "(a+)+$" }).ok,
    false
  );
  assert.equal(
    V.validatePageChangedMessage({ filePage: 1, printedPage: "1|.*$" }).ok,
    false
  );
  assert.equal(
    V.validatePageChangedMessage({ filePage: 0 }).ok,
    false
  );
  assert.equal(
    V.validatePageChangedMessage({ filePage: -3 }).ok,
    false
  );
  assert.equal(
    V.validatePageChangedMessage({ filePage: 1.5 }).ok,
    false
  );
  assert.equal(
    V.validatePageChangedMessage({ filePage: 1, mode: "evil_mode" }).ok,
    false
  );
  assert.equal(
    V.validatePageChangedMessage({ filePage: 1, offset: 999999 }).ok,
    false
  );
  assert.equal(
    V.validatePageChangedMessage({ filePage: 1, targetTabId: -1 }).ok,
    false
  );
});

test("buildSyncSignature reflects actual filePage/printedPage fields", () => {
  const sig1 = V.buildSyncSignature({
    filePage: 1,
    printedPage: null,
    totalPages: 20,
    mode: "slide_prefix",
    offset: 0,
    autoContinue: true,
  });
  const sig2 = V.buildSyncSignature({
    filePage: 2,
    printedPage: null,
    totalPages: 20,
    mode: "slide_prefix",
    offset: 0,
    autoContinue: true,
  });
  assert.notEqual(sig1, sig2);
});

test("selectTargetAiTab targets exactly one tab with deterministic priority", () => {
  const tabs = [
    { id: 10, active: false, url: "https://gemini.google.com/app" },
    { id: 20, active: true, url: "https://chatgpt.com/c/1" },
    { id: 30, active: false, url: "https://claude.ai/chat/2" },
  ];

  // Explicit requestedTabId wins
  assert.equal(
    V.selectTargetAiTab({
      aiTabs: tabs,
      requestedTabId: 30,
      lastActiveAiTabId: 10,
      boundAiTabId: 20,
    }).id,
    30
  );

  // Otherwise lastActiveAiTabId wins over bound/active
  assert.equal(
    V.selectTargetAiTab({
      aiTabs: tabs,
      requestedTabId: 999,
      lastActiveAiTabId: 10,
      boundAiTabId: 30,
    }).id,
    10
  );

  // Otherwise boundAiTabId wins over active
  assert.equal(
    V.selectTargetAiTab({
      aiTabs: tabs,
      lastActiveAiTabId: 999,
      boundAiTabId: 30,
    }).id,
    30
  );

  // Otherwise active tab wins
  assert.equal(V.selectTargetAiTab({ aiTabs: tabs }).id, 20);

  // Empty array returns null
  assert.equal(V.selectTargetAiTab({ aiTabs: [] }), null);
});

test("validatePageChangedMessage accepts positive and negative scrollOffsetPx", () => {
  const positive = V.validatePageChangedMessage({ filePage: 1, scrollOffsetPx: 5 });
  const negative = V.validatePageChangedMessage({ filePage: 1, scrollOffsetPx: -12 });
  const defaulted = V.validatePageChangedMessage({ filePage: 1 });

  assert.equal(positive.ok, true);
  assert.equal(positive.data.scrollOffsetPx, 5);
  assert.equal(negative.ok, true);
  assert.equal(negative.data.scrollOffsetPx, -12);
  assert.equal(defaulted.ok, true);
  assert.equal(defaulted.data.scrollOffsetPx, 0);

  const baseSignature = V.buildSyncSignature({ filePage: 1, scrollOffsetPx: 0 });
  const adjustedSignature = V.buildSyncSignature({ filePage: 1, scrollOffsetPx: 5 });
  assert.notEqual(baseSignature, adjustedSignature);
});

test("validatePageChangedMessage rejects unsafe scrollOffsetPx values", () => {
  assert.equal(V.validatePageChangedMessage({ filePage: 1, scrollOffsetPx: 501 }).reason, "invalid_scroll_offset");
  assert.equal(V.validatePageChangedMessage({ filePage: 1, scrollOffsetPx: -501 }).reason, "invalid_scroll_offset");
  assert.equal(V.validatePageChangedMessage({ filePage: 1, scrollOffsetPx: "5" }).reason, "invalid_scroll_offset");
});

test("validatePageChangedMessage validates syncBasePage and buildSyncSignature reflects it", () => {
  const defaulted = V.validatePageChangedMessage({ filePage: 5, totalPages: 21 });
  assert.equal(defaulted.ok, true);
  assert.equal(defaulted.data.syncBasePage, 1);

  const valid = V.validatePageChangedMessage({
    filePage: 20,
    totalPages: 21,
    syncBasePage: 19,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.data.syncBasePage, 19);

  for (const bad of [0, -1, 1.5, "19", 22]) {
    const res = V.validatePageChangedMessage({
      filePage: 5,
      totalPages: 21,
      syncBasePage: bad,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "invalid_sync_base_page");
  }

  const sig1 = V.buildSyncSignature({ filePage: 19, totalPages: 21, syncBasePage: 1 });
  const sig2 = V.buildSyncSignature({ filePage: 19, totalPages: 21, syncBasePage: 19 });
  assert.notEqual(sig1, sig2);
});