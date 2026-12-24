(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.AISlideSyncValidation = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const AI_URLS = Object.freeze([
    "https://gemini.google.com/*",
    "https://chatgpt.com/*",
    "https://chat.openai.com/*",
    "https://claude.ai/*",
    "https://chat.deepseek.com/*",
  ]);

  const SUPPORTED_AI_HOSTS = new Set([
    "gemini.google.com",
    "chatgpt.com",
    "chat.openai.com",
    "claude.ai",
    "chat.deepseek.com",
  ]);

  const ALLOWED_SYNC_MODES = new Set(["slide_prefix", "in_file", "printed"]);

  const MIN_PAGE = 1;
  const MAX_PAGE = 100000;
  const MIN_OFFSET = -10000;
  const MAX_OFFSET = 10000;
  // Extra pixels added to the existing 52px top alignment; negative values are valid.
  const MIN_SCROLL_OFFSET_PX = -500;
  const MAX_SCROLL_OFFSET_PX = 500;

  function isSafeIntInRange(value, min, max) {
    return (
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= min &&
      value <= max
    );
  }

  function isSupportedAiUrl(rawUrl) {
    if (typeof rawUrl !== "string" || rawUrl.length === 0) return false;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "https:") return false;
      return SUPPORTED_AI_HOSTS.has(parsed.hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  function getPlatformFromUrl(rawUrl) {
    if (!isSupportedAiUrl(rawUrl)) return "unknown";
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host === "gemini.google.com") return "gemini";
    if (host === "chatgpt.com" || host === "chat.openai.com") return "chatgpt";
    if (host === "claude.ai") return "claude";
    if (host === "chat.deepseek.com") return "deepseek";
    return "unknown";
  }

  function stripHashAndQuery(rawUrl) {
    if (typeof rawUrl !== "string") return "";
    return rawUrl.split("#")[0].split("?")[0];
  }

  function isLocalPdfUrl(rawUrl) {
    if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return false;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "file:") return false;
      const pathname = parsed.pathname || "";
      return /\.pdf$/i.test(pathname);
    } catch {
      return false;
    }
  }

  function parseLocalPdfFileParam(rawUrl) {
    if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
      return { ok: false, reason: "empty_url" };
    }

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, reason: "invalid_url" };
    }

    if (parsed.protocol !== "file:") {
      return { ok: false, reason: "unsupported_protocol" };
    }

    if (!/\.pdf$/i.test(parsed.pathname || "")) {
      return { ok: false, reason: "not_pdf_extension" };
    }

    let hashPage = null;
    if (parsed.hash && parsed.hash.length > 1) {
      const hashBody = parsed.hash.slice(1);
      const match = hashBody.match(/(?:^|&)page=(\d{1,6})(?:&|$)/i);
      if (match) {
        const parsedPage = Number.parseInt(match[1], 10);
        if (isSafeIntInRange(parsedPage, MIN_PAGE, MAX_PAGE)) {
          hashPage = parsedPage;
        }
      }
    }

    parsed.hash = "";
    const fetchUrl = parsed.href;
    const rawSegment =
      (parsed.pathname || "").split("/").pop() || "document.pdf";
    let fileName = rawSegment;
    try {
      fileName = decodeURIComponent(rawSegment);
    } catch {
      fileName = rawSegment;
    }

    return {
      ok: true,
      fetchUrl,
      hashPage,
      fileName: fileName || "document.pdf",
    };
  }

  function hasPdfMagicBytes(input) {
    if (!input) return false;
    let bytes;
    if (input instanceof Uint8Array) {
      bytes = input;
    } else if (input instanceof ArrayBuffer) {
      bytes = new Uint8Array(input);
    } else if (ArrayBuffer.isView(input)) {
      bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    } else {
      return false;
    }

    // Per PDF spec (ISO 32000-1), %PDF- header must appear within the first 1024 bytes.
    const scanLimit = Math.min(bytes.length, 1024);
    if (scanLimit < 5) return false;

    // ASCII bytes for "%PDF-" = [0x25, 0x50, 0x44, 0x46, 0x2D]
    for (let i = 0; i <= scanLimit - 5; i++) {
      if (
        bytes[i] === 0x25 &&
        bytes[i + 1] === 0x50 &&
        bytes[i + 2] === 0x44 &&
        bytes[i + 3] === 0x46 &&
        bytes[i + 4] === 0x2d
      ) {
        return true;
      }
    }
    return false;
  }

  function isValidPdfFileObject(file) {
    if (!file || typeof file !== "object") return false;
    const mime =
      typeof file.type === "string" ? file.type.trim().toLowerCase() : "";
    const name = typeof file.name === "string" ? file.name.trim() : "";

    if (mime === "application/pdf" || mime === "application/x-pdf") {
      return true;
    }

    // On Windows/Linux, browsers may leave file.type empty or set application/octet-stream for local PDFs.
    if (
      (mime === "" || mime === "application/octet-stream") &&
      /\.pdf$/i.test(name)
    ) {
      return true;
    }

    return false;
  }

  function normalizeFileIdentity(rawUrl) {
    if (!isLocalPdfUrl(rawUrl)) return "";
    try {
      const parsed = new URL(rawUrl);
      parsed.hash = "";
      parsed.search = "";
      return decodeURIComponent(parsed.href).toLowerCase();
    } catch {
      return stripHashAndQuery(rawUrl).toLowerCase();
    }
  }

  function shouldAutoRedirectLocalPdf({
    targetUrl,
    currentTabUrl,
    viewerBaseUrl,
    autoOpenEnabled,
  }) {
    if (!autoOpenEnabled) return false;
    if (!isLocalPdfUrl(targetUrl)) return false;

    // Prevent Back-button trap: if this tab is already showing viewer.html for the exact
    // same local PDF file, navigating to the raw file:// URL means the user pressed Back
    // (or intentionally exited the viewer for this file). Do not force-redirect them back.
    if (
      typeof currentTabUrl === "string" &&
      typeof viewerBaseUrl === "string" &&
      viewerBaseUrl.length > 0 &&
      currentTabUrl.startsWith(viewerBaseUrl)
    ) {
      try {
        const viewerParsed = new URL(currentTabUrl);
        const currentFileParam = viewerParsed.searchParams.get("file");
        if (
          currentFileParam &&
          normalizeFileIdentity(currentFileParam) ===
            normalizeFileIdentity(targetUrl)
        ) {
          return false;
        }
      } catch {
        // Ignore malformed currentTabUrl and allow normal redirect.
      }
    }

    return true;
  }

  function isTrustedViewerSender(sender, extensionId, viewerBaseUrl) {
    if (!sender || typeof sender !== "object") return false;
    if (!extensionId || sender.id !== extensionId) return false;
    if (typeof sender.url !== "string" || typeof viewerBaseUrl !== "string") {
      return false;
    }
    return sender.url.startsWith(viewerBaseUrl);
  }

  function validatePageChangedMessage(msg) {
    if (!msg || typeof msg !== "object") {
      return { ok: false, reason: "invalid_payload" };
    }

    if (!isSafeIntInRange(msg.filePage, MIN_PAGE, MAX_PAGE)) {
      return { ok: false, reason: "invalid_file_page" };
    }

    let printedPage = null;
    if (msg.printedPage !== null && msg.printedPage !== undefined) {
      if (!isSafeIntInRange(msg.printedPage, MIN_PAGE, MAX_PAGE)) {
        return { ok: false, reason: "invalid_printed_page" };
      }
      printedPage = msg.printedPage;
    }

    let totalPages = null;
    if (msg.totalPages !== null && msg.totalPages !== undefined) {
      if (!isSafeIntInRange(msg.totalPages, MIN_PAGE, MAX_PAGE)) {
        return { ok: false, reason: "invalid_total_pages" };
      }
      totalPages = msg.totalPages;
    }

    const rawOffset =
      msg.offset === undefined || msg.offset === null ? 0 : msg.offset;
    if (!isSafeIntInRange(rawOffset, MIN_OFFSET, MAX_OFFSET)) {
      return { ok: false, reason: "invalid_offset" };
    }

    const rawScrollOffsetPx =
      msg.scrollOffsetPx === undefined || msg.scrollOffsetPx === null
        ? 0
        : msg.scrollOffsetPx;
    if (
      !isSafeIntInRange(
        rawScrollOffsetPx,
        MIN_SCROLL_OFFSET_PX,
        MAX_SCROLL_OFFSET_PX,
      )
    ) {
      return { ok: false, reason: "invalid_scroll_offset" };
    }
    
    const rawSyncBasePage =
      msg.syncBasePage === undefined || msg.syncBasePage === null
        ? MIN_PAGE
        : msg.syncBasePage;
    if (!isSafeIntInRange(rawSyncBasePage, MIN_PAGE, MAX_PAGE)) {
      return { ok: false, reason: "invalid_sync_base_page" };
    }
    if (totalPages !== null && rawSyncBasePage > totalPages) {
      return { ok: false, reason: "invalid_sync_base_page" };
    }

    const mode =
      msg.mode === undefined || msg.mode === null ? "slide_prefix" : msg.mode;
    if (typeof mode !== "string" || !ALLOWED_SYNC_MODES.has(mode)) {
      return { ok: false, reason: "invalid_mode" };
    }

    let targetTabId = null;
    if (msg.targetTabId !== null && msg.targetTabId !== undefined) {
      if (!isSafeIntInRange(msg.targetTabId, 1, Number.MAX_SAFE_INTEGER)) {
        return { ok: false, reason: "invalid_target_tab_id" };
      }
      targetTabId = msg.targetTabId;
    }

    const fileKey =
      typeof msg.fileKey === "string" ? msg.fileKey.slice(0, 128) : null;
    const fileName =
      typeof msg.fileName === "string"
        ? msg.fileName
            .replace(/[\u0000-\u001F\u007F]/g, "")
            .trim()
            .slice(0, 240)
        : "";

    let continuePrompt = "ادامه بده";
    if (typeof msg.continuePrompt === "string") {
      const cleanedPrompt = msg.continuePrompt
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (cleanedPrompt.length > 0 && cleanedPrompt.length <= 240) {
        continuePrompt = cleanedPrompt;
      }
    }

    return {
      ok: true,
      data: {
        filePage: msg.filePage,
        printedPage,
        totalPages,
        autoContinue: Boolean(msg.autoContinue),
        continuePrompt,
        mode,
        offset: rawOffset,
        scrollOffsetPx: rawScrollOffsetPx,
        syncBasePage: rawSyncBasePage,
        userInitiated: msg.userInitiated !== false,
        force: Boolean(msg.force),
        targetTabId,
        fileKey,
        fileName,
      },
    };
  }

  function buildSyncSignature(payload) {
    return JSON.stringify({
      // A sync from PDF A must never be deduplicated against PDF B merely
      // because both happen to be on the same numbered page.
      fileKey: payload.fileKey ?? null,
      fileName: payload.fileName ?? "",
      filePage: payload.filePage ?? null,
      printedPage: payload.printedPage ?? null,
      totalPages: payload.totalPages ?? null,
      mode: payload.mode ?? "slide_prefix",
      offset: payload.offset ?? 0,
      scrollOffsetPx: payload.scrollOffsetPx ?? 0,
      syncBasePage: payload.syncBasePage ?? 1,
      autoContinue: Boolean(payload.autoContinue),
    });
  }

  function selectTargetAiTab({
    aiTabs,
    requestedTabId = null,
    lastActiveAiTabId = null,
    boundAiTabId = null,
  }) {
    if (!Array.isArray(aiTabs) || aiTabs.length === 0) return null;

    if (requestedTabId !== null) {
      const explicit = aiTabs.find((t) => t && t.id === requestedTabId);
      if (explicit) return explicit;
    }

    // A viewer's previously resolved tab is more stable than whichever AI tab
    // the user happened to focus most recently.
    if (boundAiTabId !== null) {
      const bound = aiTabs.find((t) => t && t.id === boundAiTabId);
      if (bound) return bound;
    }

    if (lastActiveAiTabId !== null) {
      const recent = aiTabs.find((t) => t && t.id === lastActiveAiTabId);
      if (recent) return recent;
    }

    return aiTabs.find((t) => t && t.active) || aiTabs[0];
  }

  return {
    AI_URLS,
    SUPPORTED_AI_HOSTS,
    ALLOWED_SYNC_MODES,
    MIN_PAGE,
    MAX_PAGE,
    MIN_OFFSET,
    MAX_OFFSET,
    MIN_SCROLL_OFFSET_PX,
    MAX_SCROLL_OFFSET_PX,
    isSafeIntInRange,
    isSupportedAiUrl,
    getPlatformFromUrl,
    stripHashAndQuery,
    isLocalPdfUrl,
    parseLocalPdfFileParam,
    hasPdfMagicBytes,
    isValidPdfFileObject,
    normalizeFileIdentity,
    shouldAutoRedirectLocalPdf,
    isTrustedViewerSender,
    validatePageChangedMessage,
    buildSyncSignature,
    selectTargetAiTab,
  };
});
