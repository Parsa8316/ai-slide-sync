(() => {
  "use strict";

  if (globalThis.__aiSlideSyncContentLoaded) return;
  globalThis.__aiSlideSyncContentLoaded = true;

  const V = globalThis.AISlideSyncValidation;
  const M = globalThis.AISlideSyncMatcher;
  const AC = globalThis.AISlideSyncAutoContinue;
  const SA = globalThis.AISlideSyncSlideActions;
  if (!V || !M || !AC || !SA) return;

  const DEBUG = false;
  const SCROLL_TOP_OFFSET = 52; // فاصله تیتر تا لبه بالای صفحه (پیکسل)
  const AUTO_CONTINUE_REMAINING = 2;
  const AUTO_CONTINUE_MAX_CONSECUTIVE = 2;
  const AUTO_CONTINUE_COOLDOWN_MS = 15000;
  const GENERATION_START_TIMEOUT_MS = 12000;
  const GENERATION_MAX_WAIT_MS = 180000;
  const GENERATION_QUIET_MS = 2000;
  const BADGE_DEBOUNCE_MS = 450;
  const JUMP_BTN_CLASS = "ai-slide-sync-jump-btn";

  const USER_MESSAGE_SELECTOR = [
    "user-query",
    "[data-message-author-role='user']",
    "[data-conversation-role='user']",
    "[data-testid='user-message']",
    "[data-user-message-bubble='true']",
    ".ds-user-message",
    ".font-user-message",
  ].join(", ");

  const THINKING_SELECTOR = [
    ".ds-think-content",
    "[class*='ds-think']",
    "[data-testid*='thinking' i]",
    "[data-testid*='reasoning' i]",
    "[data-thinking='true']",
    "[data-role='thinking']",
    "model-thoughts",
    ".thoughts-container",
    "[class*='thought-content']",
  ].join(", ");

  const EXCLUDED_SELECTOR = [
    "pre",
    "code",
    ".md-code-block",
    ".code-block",
    "nav",
    "header",
    "footer",
    "button",
    "textarea",
    "input",
    "select",
    "[hidden]",
    "[aria-hidden='true']",
    "[role='menu']",
    "[role='dialog']",
    ".sr-only",
    ".ai-slide-sync-jump-btn",
    THINKING_SELECTOR,
  ].join(", ");

  const SEMANTIC_CANDIDATE_SELECTOR = [
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "[role='heading']",
    "p",
    "li",
    "strong",
    "b",
  ].join(", ");

  const FALLBACK_CANDIDATE_SELECTOR = "div, span";

  // const BLOCK_TARGET_SELECTOR =
  //   "h1, h2, h3, h4, h5, h6, p, li, [role='heading']";

  // let latestSyncMsg = null;
  // const latestSyncByFileKey = new Map();
  let activeScrollOffsetPx = 0;
  let autoContinueRetryTimer = null;
  let autoContinueRetryKey = "";
  let autoContinueRetryDeadline = 0;
  let autoContinueRetryNoticeShown = false;
  let conversationEpoch = 0;
  const MAX_CACHED_SYNC_FILES = 20;
  const MAX_FALLBACK_BLOCK_TEXT_LEN = 260;

  const HEADING_TARGET_SELECTOR = "h1, h2, h3, h4, h5, h6, [role='heading']";
  const TEXT_BLOCK_TARGET_SELECTOR = "p, li";
  const BLOCK_TARGET_SELECTOR = `${HEADING_TARGET_SELECTOR}, ${TEXT_BLOCK_TARGET_SELECTOR}`;
  const INLINE_MATCH_TAGS = new Set([
    "SPAN",
    "STRONG",
    "B",
    "EM",
    "I",
    "MARK",
    "SMALL",
    "ABBR",
    "CODE",
  ]);
  const FALLBACK_BLOCK_TAGS = new Set([
    "DIV",
    "SECTION",
    "ARTICLE",
    "DT",
    "DD",
    "FIGCAPTION",
    "SUMMARY",
    "CAPTION",
    "TD",
    "TH",
  ]);
  const SECTION_OR_BLOCK_CHILD_SELECTOR = [
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "[role='heading']",
    "p",
    "li",
    "ul",
    "ol",
    "table",
    "section",
    "article",
    "blockquote",
    "pre",
  ].join(", ");

  let latestSyncMsg = null;
  let latestSyncSnapshot = null;
  const syncCacheByFileKey = new Map();
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (
      areaName === "local" &&
      (changes.autoContinue?.newValue === false ||
        changes.syncEnabled?.newValue === false)
    ) {
      clearAutoContinueRetry();
    }
  });
  const policyState = AC.createPolicyState(getConversationKey());
  const highlightStateMap = new WeakMap();
  const badgedHeadings = new WeakSet();
  let toastTimer = null;
  let badgeAnnotateTimer = null;

  function getCleanTextContent(el) {
    if (!el) return "";
    if (!el.querySelector || !el.querySelector(`.${JUMP_BTN_CLASS}`)) {
      return (el.textContent || "").trim();
    }
    let out = "";
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        out += node.nodeValue || "";
        return;
      }
      if (node.nodeType === 1) {
        if (
          node.classList?.contains(JUMP_BTN_CLASS) ||
          node.dataset?.aiSlideSyncUi === "1"
        ) {
          return;
        }
        for (const child of node.childNodes) {
          walk(child);
        }
      }
    };
    walk(el);
    return out.trim();
  }

  function debugLog(...args) {
    if (DEBUG) {
      console.info("[AI Slide Sync]", ...args);
    }
  }

  function getConversationKey() {
    return `${location.origin}${location.pathname}`;
  }

  function ensureConversationFresh() {
    const changed = AC.syncConversationKey(policyState, getConversationKey());
    if (changed) {
      clearAutoContinueRetry();
      cancelPendingScrollAlignment();
      conversationEpoch += 1;
      latestSyncMsg = null;
      latestSyncSnapshot = null;
      syncCacheByFileKey.clear();
      syncMappingByFileKey.clear();
      debugLog(
        "Conversation changed; reset Auto-continue policy and match caches.",
      );
    }
    return changed;
  }

  window.addEventListener("popstate", () => {
    ensureConversationFresh();
  });

  function getPlatform() {
    return V.getPlatformFromUrl(location.href);
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.classList?.contains("sr-only")) return false;

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;

    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse" ||
      style.opacity === "0"
    ) {
      return false;
    }

    // Reject visually hidden / sr-only 1x1 clipped boxes
    if (
      rect.width <= 1 &&
      rect.height <= 1 &&
      (style.overflow === "hidden" ||
        style.clip === "rect(0px, 0px, 0px, 0px)" ||
        style.clipPath === "inset(50%)")
    ) {
      return false;
    }

    return true;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getAiMessageContainers() {
    const platform = getPlatform();

    if (platform === "chatgpt") {
      const exactSelector =
        "[data-chatgpt-assistant-response][data-final-response]";
      const exactMatches = Array.from(
        document.querySelectorAll(exactSelector),
      ).filter((el) => {
        if (!isVisible(el)) return false;
        if (el.closest(USER_MESSAGE_SELECTOR)) return false;
        if (el.closest(THINKING_SELECTOR)) return false;
        return (el.textContent || "").trim().length > 0;
      });

      if (exactMatches.length > 0) {
        return exactMatches;
      }

      const fallbackSelectors = [
        '[data-final-response][data-content-search-unit-key$=":assistant"]',
        '[data-final-response][data-chatgpt-search-unit-key$=":assistant"]',
        "div[data-message-author-role='assistant']",
        ".agent-turn",
        ".markdown.prose",
      ];

      for (const selector of fallbackSelectors) {
        let elements = [];
        try {
          elements = Array.from(document.querySelectorAll(selector));
        } catch {
          continue;
        }

        const valid = elements.filter((el) => {
          if (!isVisible(el)) return false;
          if (el.closest(USER_MESSAGE_SELECTOR)) return false;
          if (el.closest(THINKING_SELECTOR)) return false;
          if (el.matches("h1, h2, h3, h4, h5, h6")) return false;
          return (el.textContent || "").trim().length > 0;
        });

        if (valid.length > 0) {
          return valid;
        }
      }

      return [];
    }

    let selectors = [];
    if (platform === "gemini") {
      selectors = ["model-response", "message-content"];
    } else if (platform === "claude") {
      selectors = [
        "[data-testid='assistant-message']",
        "[data-is-streaming]",
        ".font-claude-response",
        ".font-claude-message",
      ];
    } else if (platform === "deepseek") {
      selectors = [
        ".ds-markdown.ds-assistant-message-main-content",
        ".ds-assistant-message-main-content",
        "[data-message-author-role='assistant']",
        ".ds-markdown",
      ];
    }

    for (const selector of selectors) {
      let elements = [];
      try {
        elements = Array.from(document.querySelectorAll(selector));
      } catch {
        continue;
      }

      const valid = elements.filter((el) => {
        if (!isVisible(el)) return false;
        if (el.closest(USER_MESSAGE_SELECTOR)) return false;
        if (el.closest(THINKING_SELECTOR)) return false;
        return (el.textContent || "").trim().length > 0;
      });

      if (valid.length > 0) {
        return valid;
      }
    }

    return [];
  }

  function collectCandidates(scanRoots, selector) {
    const candidates = new Set();
    for (const scanRoot of scanRoots) {
      if (!scanRoot) continue;
      if (scanRoot.nodeType === 1 && scanRoot.matches(selector)) {
        candidates.add(scanRoot);
      }
      scanRoot.querySelectorAll(selector).forEach((el) => {
        candidates.add(el);
      });
    }
    return candidates;
  }

  function getMessageScopeInfo(el, messageContainers) {
    if (
      !el ||
      !Array.isArray(messageContainers) ||
      messageContainers.length === 0
    ) {
      return {
        messageIndex: -1,
        messageTextSig: "",
        messageEl: null,
      };
    }

    for (let i = 0; i < messageContainers.length; i++) {
      const message = messageContainers[i];

      if (message && (message === el || message.contains(el))) {
        const normalizedText = M.normalizeText(getCleanTextContent(message));

        return {
          messageIndex: i,
          messageTextSig: [
            normalizedText.slice(0, 120),
            normalizedText.slice(-120),
            normalizedText.length,
          ].join("|"),

          // مرجع مستقیم پیام اصلی Gemini
          messageEl: message,
        };
      }
    }

    return {
      messageIndex: -1,
      messageTextSig: "",
      messageEl: null,
    };
  }

  function countLeadingSlideHeadings(text) {
    const lines = String(text || "").split(/\n+/);
    let count = 0;
    for (const line of lines) {
      const trimmed = M.normalizeText(line);
      if (!trimmed) continue;
      if (M.extractLeadingSlideRange(trimmed)) {
        count += 1;
        if (count >= 2) return count;
      }
    }
    return count;
  }

  function elementMatchesText(el, matcherFn, checkPrefixOnly) {
    const rawText = getCleanTextContent(el);
    if (!rawText) return null;
    const fullText = M.normalizeText(rawText);
    if (!fullText) return null;
    if (!checkPrefixOnly && fullText.length > 350) return null;
    const sample = checkPrefixOnly ? fullText.slice(0, 160) : fullText;
    const matchRes = matcherFn(sample, fullText);
    if (!matchRes || !matchRes.matched) return null;
    return { fullText, exact: matchRes.exact !== false };
  }

  function isCompositeFallbackContainer(
    el,
    matcherFn,
    { checkPrefixOnly = false, scanRoots = [] } = {},
  ) {
    if (!el || el.nodeType !== 1) return true;
    const rawText = getCleanTextContent(el);
    if (!rawText) return true;

    const maxLen = checkPrefixOnly ? MAX_FALLBACK_BLOCK_TEXT_LEN : 350;
    if (rawText.length > maxLen) return true;

    // Never select a wrapper containing semantic headings, paragraphs, lists, or sections.
    if (el.querySelector && el.querySelector(SECTION_OR_BLOCK_CHILD_SELECTOR)) {
      return true;
    }

    if (countLeadingSlideHeadings(rawText) >= 2) {
      return true;
    }

    const childBlocks = Array.from(el.children || []).filter((child) => {
      if (!child || child.nodeType !== 1) return false;
      if (isOwnUiNode(child)) return false;
      if (!FALLBACK_BLOCK_TAGS.has(child.tagName)) return false;
      return getCleanTextContent(child).length > 0;
    });

    let childSlideHeadingCount = 0;
    for (const child of childBlocks) {
      if (elementMatchesText(child, matcherFn, checkPrefixOnly)) {
        return true;
      }
      const childNorm = M.normalizeText(getCleanTextContent(child));
      if (childNorm && M.extractLeadingSlideRange(childNorm)) {
        childSlideHeadingCount += 1;
        if (childSlideHeadingCount >= 2) return true;
      }
    }

    if (scanRoots.includes(el) && childBlocks.length > 0) {
      return true;
    }
    if (
      childBlocks.length === 1 &&
      getCleanTextContent(childBlocks[0]).length > 100
    ) {
      return true;
    }
    if (childBlocks.length >= 2 && rawText.length > 140) {
      return true;
    }

    return false;
  }

  function resolveTargetBlock(
    matchedEl,
    matcherFn,
    { checkPrefixOnly = false, scanRoots = [] } = {},
  ) {
    if (!matchedEl || matchedEl.nodeType !== 1) return null;
    if (matchedEl.id === "ai-slide-sync-toast") return null;
    if (matchedEl.closest(USER_MESSAGE_SELECTOR)) return null;
    if (matchedEl.closest(EXCLUDED_SELECTOR)) return null;

    // Priority 1: semantic heading (h1..h6, [role="heading"])
    const headingEl = matchedEl.closest(HEADING_TARGET_SELECTOR);
    if (
      headingEl &&
      !headingEl.closest(USER_MESSAGE_SELECTOR) &&
      !headingEl.closest(EXCLUDED_SELECTOR)
    ) {
      const headingMatch = elementMatchesText(
        headingEl,
        matcherFn,
        checkPrefixOnly,
      );
      if (headingMatch && isVisible(headingEl)) {
        return {
          item: headingEl,
          text: headingMatch.fullText.slice(0, 350),
          exact: headingMatch.exact,
          priority: 1,
        };
      }
    }

    // Priority 2: semantic text block (p, li) ONLY if its own text matches.
    const textBlockEl = matchedEl.closest(TEXT_BLOCK_TARGET_SELECTOR);
    if (
      textBlockEl &&
      !textBlockEl.closest(USER_MESSAGE_SELECTOR) &&
      !textBlockEl.closest(EXCLUDED_SELECTOR)
    ) {
      const blockMatch = elementMatchesText(
        textBlockEl,
        matcherFn,
        checkPrefixOnly,
      );
      if (blockMatch && isVisible(textBlockEl)) {
        return {
          item: textBlockEl,
          text: blockMatch.fullText.slice(0, 350),
          exact: blockMatch.exact,
          priority: 2,
        };
      }
      // Mid-sentence inline match inside p/li whose own text does not start with slide prefix.
      return null;
    }

    // Priority 3 (fallback): smallest non-composite block ancestor.
    // Inline tags (span, strong, b, ...) must never become final scroll targets.
    let curr = matchedEl;
    while (
      curr &&
      curr !== document.body &&
      curr !== document.documentElement
    ) {
      if (
        curr.closest(USER_MESSAGE_SELECTOR) ||
        curr.closest(EXCLUDED_SELECTOR)
      ) {
        return null;
      }

      if (INLINE_MATCH_TAGS.has(curr.tagName)) {
        curr = curr.parentElement;
        continue;
      }

      if (FALLBACK_BLOCK_TAGS.has(curr.tagName)) {
        if (
          isCompositeFallbackContainer(curr, matcherFn, {
            checkPrefixOnly,
            scanRoots,
          })
        ) {
          return null;
        }
        const fallbackMatch = elementMatchesText(
          curr,
          matcherFn,
          checkPrefixOnly,
        );
        if (fallbackMatch && isVisible(curr)) {
          return {
            item: curr,
            text: fallbackMatch.fullText.slice(0, 350),
            exact: fallbackMatch.exact,
            priority: 3,
          };
        }
      }

      if (scanRoots.includes(curr)) {
        return null;
      }
      curr = curr.parentElement;
    }

    return null;
  }

  function scanCandidatesWithMatcher(
    candidates,
    matcherFn,
    { checkPrefixOnly = false, isFallbackTags = false, scanRoots = [] } = {},
  ) {
    const matchedEntries = [];

    for (const el of candidates) {
      if (el.id === "ai-slide-sync-toast") continue;
      if (el.closest(USER_MESSAGE_SELECTOR)) continue;
      if (el.closest(EXCLUDED_SELECTOR)) continue;

      const rawText = getCleanTextContent(el);
      if (!rawText) continue;

      if (isFallbackTags && rawText.length > MAX_FALLBACK_BLOCK_TEXT_LEN)
        continue;

      const fullText = M.normalizeText(rawText);
      if (!fullText) continue;

      if (!checkPrefixOnly && fullText.length > 350) continue;

      const sample = checkPrefixOnly ? fullText.slice(0, 160) : fullText;
      const matchRes = matcherFn(sample, fullText);
      if (!matchRes || !matchRes.matched) continue;

      if (!isVisible(el)) continue;

      matchedEntries.push({
        el,
        text: fullText.slice(0, 350),
        exact: matchRes.exact !== false,
      });
    }

    if (matchedEntries.length === 0) return [];

    const leafEntries = matchedEntries.filter(
      (entry) =>
        !matchedEntries.some(
          (other) => other.el !== entry.el && entry.el.contains(other.el),
        ),
    );

    const byTarget = new Map();
    for (const entry of leafEntries) {
      const resolved = resolveTargetBlock(entry.el, matcherFn, {
        checkPrefixOnly,
        scanRoots,
      });
      if (!resolved) continue;

      const existing = byTarget.get(resolved.item);
      if (!existing) {
        byTarget.set(resolved.item, resolved);
      } else {
        if (resolved.exact && !existing.exact) existing.exact = true;
        if (resolved.priority < existing.priority)
          existing.priority = resolved.priority;
      }
    }

    return Array.from(byTarget.values());
  }

  function findAllMatches(
    matcherFn,
    { checkPrefixOnly = false, root = document } = {},
  ) {
    const roots = root === document ? getAiMessageContainers() : [root];
    const scanRoots = roots.length > 0 ? roots : [document];

    const semanticCandidates = collectCandidates(
      scanRoots,
      SEMANTIC_CANDIDATE_SELECTOR,
    );
    const semanticResults = scanCandidatesWithMatcher(
      semanticCandidates,
      matcherFn,
      {
        checkPrefixOnly,
        isFallbackTags: false,
        scanRoots,
      },
    );

    const fallbackCandidates = collectCandidates(
      scanRoots,
      FALLBACK_CANDIDATE_SELECTOR,
    );
    const fallbackResults = scanCandidatesWithMatcher(
      fallbackCandidates,
      matcherFn,
      {
        checkPrefixOnly,
        isFallbackTags: true,
        scanRoots,
      },
    );

    const byElement = new Map();
    for (const entry of [...semanticResults, ...fallbackResults]) {
      const existing = byElement.get(entry.item);
      if (!existing) {
        byElement.set(entry.item, { ...entry });
      } else {
        if (entry.exact && !existing.exact) existing.exact = true;
        if (entry.priority < existing.priority)
          existing.priority = entry.priority;
      }
    }

    // Drop any wrapper target that contains another more specific matched target.
    const merged = Array.from(byElement.values());
    const results = merged.filter(
      (entry) =>
        !merged.some(
          (other) =>
            other.item !== entry.item &&
            typeof entry.item.contains === "function" &&
            entry.item.contains(other.item),
        ),
    );

    results.sort((a, b) => {
      if (a.item === b.item || !a.item?.compareDocumentPosition) return 0;
      const position = a.item.compareDocumentPosition(b.item);
      if (position & 4) return -1;
      if (position & 2) return 1;
      return 0;
    });

    const messageContainers = root === document ? roots : [root];
    for (const entry of results) {
      const scope = getMessageScopeInfo(entry.item, messageContainers);

      entry.messageIndex = scope.messageIndex;
      entry.messageTextSig = scope.messageTextSig;
      entry.messageEl = scope.messageEl;
    }

    debugLog("Match search:", {
      roots: scanRoots.length,
      semanticMatches: semanticResults.length,
      fallbackMatches: fallbackResults.length,
      matched: results.length,
    });

    return results;
  }

  function buildResolvedMatch(
    matches,
    label,
    targetNum,
    requestedIndex = 0,
    meta = {},
  ) {
    const ordinalByMessage = new Map();

    const entries = Array.isArray(matches)
      ? matches
          .filter((entry) => entry?.item && entry.item.isConnected)
          .map((entry) => {
            const text =
              typeof entry.text === "string" && entry.text
                ? entry.text
                : M.normalizeText(getCleanTextContent(entry.item)).slice(
                    0,
                    350,
                  );

            const messageIndex = Number.isSafeInteger(entry.messageIndex)
              ? entry.messageIndex
              : -1;

            let messageMatchOrdinal = -1;

            if (messageIndex >= 0) {
              messageMatchOrdinal = ordinalByMessage.get(messageIndex) || 0;

              ordinalByMessage.set(messageIndex, messageMatchOrdinal + 1);
            }

            return {
              el: entry.item,
              text,
              prefixKey: text.slice(0, 80),
              exact: entry.exact !== false,
              messageIndex,
              messageTextSig: entry.messageTextSig || "",
              messageMatchOrdinal,

              // نگهداری مرجع والد اصلی
              messageEl: entry.messageEl || null,
            };
          })
      : [];

    const safeIndex = entries.length
      ? Math.min(
          Math.max(
            Number.isSafeInteger(requestedIndex) ? requestedIndex : 0,
            0,
          ),
          entries.length - 1,
        )
      : 0;

    return {
      el: entries[safeIndex]?.el || null,
      label,
      targetNum,
      matches: entries.map((entry) => entry.el),
      matchEntries: entries,
      matchCount: entries.length,
      matchIndex: safeIndex,
      mappingMode: meta.mappingMode || "absolute",
      syncBasePage:
        Number.isSafeInteger(meta.syncBasePage) && meta.syncBasePage >= 1
          ? meta.syncBasePage
          : 1,
      absoluteTargetNum:
        meta.absoluteTargetNum === undefined
          ? targetNum
          : meta.absoluteTargetNum,
      relativeTargetNum:
        meta.relativeTargetNum === undefined ? null : meta.relativeTargetNum,
    };
  }
  function clampScrollOffsetPx(value) {
    return Number.isSafeInteger(value)
      ? Math.min(
          Math.max(value, V.MIN_SCROLL_OFFSET_PX),
          V.MAX_SCROLL_OFFSET_PX,
        )
      : 0;
  }

  function storeSyncSnapshot(payload, resolved) {
    const snapshot = {
      payload: { ...payload },
      label: resolved.label,
      targetNum: resolved.targetNum,
      scrollOffsetPx: clampScrollOffsetPx(payload.scrollOffsetPx),
      matches: Array.isArray(resolved.matchEntries)
        ? resolved.matchEntries.map((entry) => ({ ...entry }))
        : [],
    };

    latestSyncMsg = snapshot.payload;
    latestSyncSnapshot = snapshot;

    if (payload.fileKey) {
      syncCacheByFileKey.delete(payload.fileKey);
      syncCacheByFileKey.set(payload.fileKey, snapshot);
      while (syncCacheByFileKey.size > MAX_CACHED_SYNC_FILES) {
        const oldestKey = syncCacheByFileKey.keys().next().value;
        syncCacheByFileKey.delete(oldestKey);
      }
    }

    return snapshot;
  }

  function getCachedSnapshot(fileKey) {
    if (fileKey) {
      const snap = syncCacheByFileKey.get(fileKey);
      if (
        !snap ||
        (snap.payload?.fileKey && snap.payload.fileKey !== fileKey)
      ) {
        return null;
      }
      return snap;
    }
    return latestSyncSnapshot;
  }

  function cancelPendingScrollAlignment() {
    if (typeof activeScrollCancel === "function") {
      const cancel = activeScrollCancel;
      activeScrollCancel = null;
      cancel();
    }
  }

  let activeScrollCancel = null;

  function cancelPendingScrollAlignment() {
    if (typeof activeScrollCancel === "function") {
      const cancel = activeScrollCancel;
      activeScrollCancel = null;
      cancel();
    }
  }

  function getParentAcrossShadow(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const root =
      typeof node.getRootNode === "function" ? node.getRootNode() : null;
    return root && root.host ? root.host : null;
  }

  function isAncestorAcrossShadow(ancestor, node) {
    if (!ancestor || !node) return false;
    if (
      ancestor === window ||
      ancestor === document ||
      ancestor === document.documentElement ||
      ancestor === document.body
    ) {
      return true;
    }
    let cur = node;
    while (cur) {
      if (cur === ancestor) return true;
      cur = getParentAcrossShadow(cur);
    }
    return false;
  }

  function findScrollableAncestor(el) {
    const viewportHeight =
      window.innerHeight || document.documentElement?.clientHeight || 0;
    const candidates = [];

    let parent = getParentAcrossShadow(el);
    while (
      parent &&
      parent !== document.body &&
      parent !== document.documentElement
    ) {
      const style = window.getComputedStyle(parent);
      const overflowY = style.overflowY;
      const scrollRange =
        (parent.scrollHeight || 0) - (parent.clientHeight || 0);
      if (
        (overflowY === "auto" ||
          overflowY === "scroll" ||
          overflowY === "overlay") &&
        scrollRange > 10 &&
        (parent.clientHeight || 0) > 150
      ) {
        candidates.push({
          el: parent,
          clientHeight: parent.clientHeight || 0,
          scrollRange,
        });
      }
      parent = getParentAcrossShadow(parent);
    }

    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0].el;

    const mainViewportCandidates =
      viewportHeight > 0
        ? candidates.filter((c) => c.clientHeight >= viewportHeight * 0.45)
        : [];
    const pool =
      mainViewportCandidates.length > 0 ? mainViewportCandidates : candidates;

    pool.sort((a, b) => b.scrollRange - a.scrollRange);
    return pool[0].el;
  }

  function getDesiredViewportTop(container, el, userOffsetPx) {
    const containerRect = container ? container.getBoundingClientRect() : null;
    const containerTop = containerRect ? Math.max(0, containerRect.top) : 0;
    const containerLeft = containerRect ? Math.max(0, containerRect.left) : 0;
    const containerWidth = containerRect
      ? containerRect.width
      : window.innerWidth || document.documentElement?.clientWidth || 0;

    let headerBottom = containerTop;

    if (
      typeof document.elementsFromPoint === "function" &&
      containerWidth > 0
    ) {
      const aiContainers = getAiMessageContainers();
      const isInsideMessage = (node) =>
        Boolean(
          node.closest?.(USER_MESSAGE_SELECTOR) ||
          aiContainers.some((c) => c === node || c.contains(node)),
        );

      const considerHeaderCandidate = (node) => {
        if (!node || node === el || node === container) return;
        if (node === document.body || node === document.documentElement) return;
        if (node.id === "ai-slide-sync-toast") return;
        if (isAncestorAcrossShadow(node, el)) return;
        if (isInsideMessage(node)) return;

        const style = window.getComputedStyle(node);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number.parseFloat(style.opacity || "1") === 0
        ) {
          return;
        }

        const isTopBarTag =
          node.tagName === "HEADER" || node.getAttribute?.("role") === "banner";
        const isFloating =
          style.position === "fixed" || style.position === "sticky";
        if (!isFloating && !isTopBarTag) return;

        const rect = node.getBoundingClientRect();
        // رد کردن دکمه‌های شناور کوچک؛ فقط نوارهای واقعی بالای صفحه
        if (!isTopBarTag && rect.width < containerWidth * 0.4) return;
        if (
          rect.height >= 24 &&
          rect.height <= 120 &&
          rect.top <= containerTop + 20 &&
          rect.bottom > headerBottom
        ) {
          headerBottom = rect.bottom;
        }
      };

      try {
        document
          .querySelectorAll('header, [role="banner"]')
          .forEach(considerHeaderCandidate);
      } catch {
        // ignore
      }

      const probeXs = [
        containerLeft + Math.min(32, containerWidth * 0.15),
        containerLeft + containerWidth * 0.5,
        containerLeft + Math.max(containerWidth - 32, containerWidth * 0.85),
      ];
      const probeYs = [containerTop + 8, containerTop + 28];

      for (const py of probeYs) {
        for (const px of probeXs) {
          let stack = [];
          try {
            stack = document.elementsFromPoint(px, py) || [];
          } catch {
            continue;
          }
          for (const node of stack) {
            considerHeaderCandidate(node);
          }
        }
      }
    }

    const visibleTop = Math.max(containerTop, headerBottom);
    const baseViewportTop =
      visibleTop > 0 ? visibleTop + 16 : SCROLL_TOP_OFFSET;

    return Math.max(containerTop, baseViewportTop + userOffsetPx);
  }

  function getScrollPaddingTop(container) {
    try {
      const target = container || document.documentElement;
      if (!target) return 0;
      const parsed = Number.parseFloat(
        window.getComputedStyle(target).scrollPaddingTop || "0",
      );
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    } catch {
      return 0;
    }
  }

  function scrollToWithOffset(el, explicitOffsetPx = null) {
    if (!el || !el.isConnected) return;

    cancelPendingScrollAlignment();

    const userOffsetPx = Number.isFinite(explicitOffsetPx)
      ? explicitOffsetPx - SCROLL_TOP_OFFSET
      : activeScrollOffsetPx;

    // مسیر fallback برای محیط تست (Node) که scrollIntoView ندارد
    if (typeof el.scrollIntoView !== "function") {
      const offsetPx = SCROLL_TOP_OFFSET + userOffsetPx;
      const targetTop =
        el.getBoundingClientRect().top + (window.scrollY || 0) - offsetPx;
      window.scrollTo({
        top: Math.max(0, targetTop),
        behavior: "smooth",
      });
      return;
    }

    const clampMargin = (val) => Math.min(Math.max(Math.round(val), -500), 600);

    const container = findScrollableAncestor(el);
    const containerTop = container
      ? Math.max(0, container.getBoundingClientRect().top)
      : 0;
    const scrollPaddingTop = getScrollPaddingTop(container);
    const initialDesiredTop = getDesiredViewportTop(
      container,
      el,
      userOffsetPx,
    );

    const prevScrollMarginTop = el.style.scrollMarginTop;
    let currentMargin = clampMargin(
      initialDesiredTop - containerTop - scrollPaddingTop,
    );
    el.style.scrollMarginTop = `${currentMargin}px`;

    // مرحله ۱: پرش نرم بومی مرورگر (بدون تکیه بر مختصات تخمینی قبل از اسکرول)
    el.scrollIntoView({
      behavior: "smooth",
      block: "start",
      inline: "nearest",
    });

    let cancelled = false;
    let settled = false;
    let idleTimer = null;
    let maxWaitTimer = null;
    const followUpTimers = [];

    const removeListeners = () => {
      document.removeEventListener?.("scroll", onScrollActivity, true);
      document.removeEventListener?.("scrollend", onScrollEnd, true);
      window.removeEventListener?.("wheel", onUserInteract, true);
      window.removeEventListener?.("touchstart", onUserInteract, true);
      window.removeEventListener?.("pointerdown", onUserInteract, true);
    };

    const cleanup = () => {
      if (cancelled) return;
      cancelled = true;
      clearTimeout(idleTimer);
      clearTimeout(maxWaitTimer);
      for (const id of followUpTimers) clearTimeout(id);
      followUpTimers.length = 0;
      removeListeners();
      if (el.isConnected) {
        el.style.scrollMarginTop = prevScrollMarginTop;
      }
      if (activeScrollCancel === cleanup) {
        activeScrollCancel = null;
      }
    };

    activeScrollCancel = cleanup;

    const onUserInteract = () => {
      cleanup();
    };

    // مرحله ۲: کالیبراسیون بسته‌حلقه با scrollIntoView فوری (بدون container.scrollTo)
    const calibrateInstant = () => {
      if (cancelled || !el.isConnected) return;

      const liveContainer =
        container && container.isConnected
          ? container
          : findScrollableAncestor(el);
      const desiredTop = getDesiredViewportTop(liveContainer, el, userOffsetPx);

      let beforeTop = el.getBoundingClientRect().top;
      let delta = beforeTop - desiredTop;
      if (Math.abs(delta) <= 3) return;

      // اگر در حین اسکرول نرم به‌خاطر content-visibility هنوز از صفحه دور است، اول روی خود المان بپر
      if (Math.abs(delta) > 250) {
        el.scrollIntoView({
          behavior: "instant",
          block: "start",
          inline: "nearest",
        });
        beforeTop = el.getBoundingClientRect().top;
        delta = beforeTop - desiredTop;
        if (Math.abs(delta) <= 3) return;
      }

      // تنظیم دقیق فاصله با اصلاح scroll-margin-top به اندازه خطای باقی‌مانده
      const nextMargin = clampMargin(currentMargin - delta);
      if (nextMargin === currentMargin) return;

      el.style.scrollMarginTop = `${nextMargin}px`;
      el.scrollIntoView({
        behavior: "instant",
        block: "start",
        inline: "nearest",
      });

      const afterTop = el.getBoundingClientRect().top;
      if (Math.abs(afterTop - beforeTop) >= 1) {
        currentMargin = nextMargin;
      } else {
        // به سقف یا کف اسکرول رسیده‌ایم؛ مارجین را دستکاری نکن
        el.style.scrollMarginTop = `${currentMargin}px`;
      }
    };

    const onScrollSettled = () => {
      if (cancelled || settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(maxWaitTimer);
      document.removeEventListener?.("scroll", onScrollActivity, true);
      document.removeEventListener?.("scrollend", onScrollEnd, true);

      calibrateInstant();
      followUpTimers.push(setTimeout(calibrateInstant, 160));
      followUpTimers.push(
        setTimeout(() => {
          calibrateInstant();
          cleanup();
        }, 420),
      );
    };

    const onScrollActivity = (event) => {
      if (cancelled || settled) return;
      if (!isAncestorAcrossShadow(event.target, el)) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(onScrollSettled, 160);
    };

    const onScrollEnd = (event) => {
      if (cancelled || settled) return;
      if (!isAncestorAcrossShadow(event.target, el)) return;
      onScrollSettled();
    };

    window.addEventListener("wheel", onUserInteract, {
      passive: true,
      capture: true,
    });
    window.addEventListener("touchstart", onUserInteract, {
      passive: true,
      capture: true,
    });
    window.addEventListener("pointerdown", onUserInteract, {
      passive: true,
      capture: true,
    });
    document.addEventListener("scroll", onScrollActivity, {
      passive: true,
      capture: true,
    });
    document.addEventListener("scrollend", onScrollEnd, {
      passive: true,
      capture: true,
    });

    idleTimer = setTimeout(onScrollSettled, 240);
    maxWaitTimer = setTimeout(onScrollSettled, 1500);
  }

  function focusMatchEntry(
    el,
    { label, matchCount, matchIndex, scrollOffsetPx, toastPrefix = "" },
  ) {
    activeScrollOffsetPx = clampScrollOffsetPx(scrollOffsetPx);
    scrollToWithOffset(el);
    if (!isAIGenerating()) {
      highlightElement(el);
    }
    const preview = M.normalizeText(getCleanTextContent(el)).slice(0, 44);
    const occurrenceNote =
      matchCount > 1
        ? ` • ${matchCount} مورد پیدا شد؛ مورد ${matchIndex + 1} نمایش داده شد`
        : "";
    showToast(`✓ ${toastPrefix}${label} ← «${preview}»${occurrenceNote}`, true);
  }

  function performSync(msg, toastPrefix = "", requestedMatchIndex = 0) {
    activeScrollOffsetPx = clampScrollOffsetPx(msg.scrollOffsetPx);

    const resolved = resolveMatch({ ...msg, matchIndex: requestedMatchIndex });
    const { el, label, matchCount = 0, matchIndex = 0 } = resolved;
    debugLog("Sync resolved:", {
      filePage: msg.filePage,
      mode: msg.mode,
      label,
      found: Boolean(el),
      matchCount,
      matchIndex,
    });

    if (el) {
      focusMatchEntry(el, {
        label,
        matchCount,
        matchIndex,
        scrollOffsetPx: activeScrollOffsetPx,
        toastPrefix,
      });
    } else {
      showToast(`پیدا نشد: ${label}`, false);
    }

    return resolved;
  }

  function recoverDisconnectedMatch(cachedEntry, snapshot, requestedIndex) {
    if (!cachedEntry || !snapshot?.payload) return null;

    const wantedText = M.normalizeText(cachedEntry.text || "");
    const wantedPrefix = M.normalizeText(
      cachedEntry.prefixKey || wantedText.slice(0, 80),
    );

    const wantedOrdinal = cachedEntry.messageMatchOrdinal;

    const isExact = (candidate) =>
      M.normalizeText(candidate.text || "") === wantedText;

    const isPrefix = (candidate) =>
      M.normalizeText(candidate.text || "").startsWith(wantedPrefix);

    const getUnique = (list) => (list.length === 1 ? list[0] : null);

    // مرحله اول: جست‌وجو فقط در همان پیام قبلی
    const originalMessage = cachedEntry.messageEl;

    if (originalMessage?.isConnected) {
      const localResolved = resolveMatch({
        ...snapshot.payload,
        root: originalMessage,
        matchIndex: 0,
      });

      const localCandidates = Array.isArray(localResolved.matchEntries)
        ? localResolved.matchEntries.filter(
            (candidate) => candidate?.el?.isConnected,
          )
        : [];

      // اولویت اول: متن دقیق + ترتیب قبلی داخل همان پیام
      if (wantedOrdinal >= 0) {
        const ordinalMatches = localCandidates.filter(
          (candidate) =>
            candidate.messageMatchOrdinal === wantedOrdinal &&
            isExact(candidate),
        );

        const recovered = getUnique(ordinalMatches);
        if (recovered) return recovered;
      }

      // اولویت دوم: متن دقیق، در صورت یکتا بودن در همان پیام
      const exactMatches = localCandidates.filter(isExact);
      const exactRecovered = getUnique(exactMatches);

      if (exactRecovered) return exactRecovered;

      // اولویت سوم: پیشوند دقیق و ترتیب قبلی
      if (wantedOrdinal >= 0) {
        const prefixMatches = localCandidates.filter(
          (candidate) =>
            candidate.messageMatchOrdinal === wantedOrdinal &&
            isPrefix(candidate),
        );

        const prefixRecovered = getUnique(prefixMatches);
        if (prefixRecovered) return prefixRecovered;
      }

      // اگر چند گزینه مبهم باقی ماند، حدس نمی‌زنیم.
    }

    // مرحله دوم: اگر والد پیام هم حذف شده بود، جست‌وجوی محدود در کل DOM
    const freshResolved = resolveMatch({
      ...snapshot.payload,
      matchIndex: 0,
    });

    const otherConnectedEls = new Set(
      (snapshot.matches || [])
        .filter(
          (match, index) => index !== requestedIndex && match?.el?.isConnected,
        )
        .map((match) => match.el),
    );

    const candidates = Array.isArray(freshResolved.matchEntries)
      ? freshResolved.matchEntries.filter(
          (candidate) =>
            candidate?.el?.isConnected && !otherConnectedEls.has(candidate.el),
        )
      : [];

    const exactGlobalMatches = candidates.filter(isExact);

    const exactGlobal = getUnique(exactGlobalMatches);
    if (exactGlobal) return exactGlobal;

    const prefixGlobalMatches = candidates.filter(isPrefix);

    const prefixGlobal = getUnique(prefixGlobalMatches);
    if (prefixGlobal) return prefixGlobal;

    // عدم قطعیت = stale، نه انتخاب اشتباه
    return null;
  }

  function selectCachedMatch(fileKey, requestedIndex) {
    ensureConversationFresh();

    if (
      !Number.isSafeInteger(requestedIndex) ||
      requestedIndex < 0 ||
      requestedIndex > 1000
    ) {
      return {
        ok: false,
        found: false,
        stale: true,
        reason: "invalid_or_stale_match_selection",
        message:
          "انتخاب نتیجه نامعتبر یا منقضی شده است؛ لطفاً دوباره همگام‌سازی کنید.",
      };
    }

    const snapshot = getCachedSnapshot(fileKey);
    if (
      !snapshot ||
      !Array.isArray(snapshot.matches) ||
      requestedIndex >= snapshot.matches.length
    ) {
      return {
        ok: false,
        found: false,
        stale: true,
        reason: "invalid_or_stale_match_selection",
        message: "فهرست نتایج منقضی شده است؛ لطفاً دوباره همگام‌سازی کنید.",
      };
    }

    const entry = snapshot.matches[requestedIndex];
    const matchCount = snapshot.matches.length;

    if (entry?.el && entry.el.isConnected) {
      focusMatchEntry(entry.el, {
        label: snapshot.label,
        matchCount,
        matchIndex: requestedIndex,
        scrollOffsetPx: snapshot.scrollOffsetPx,
      });
      return {
        ok: true,
        found: true,
        label: snapshot.label,
        targetNum: snapshot.targetNum,
        matchCount,
        matchIndex: requestedIndex,
      };
    }

    const recovered = recoverDisconnectedMatch(entry, snapshot, requestedIndex);
    if (recovered && recovered.el && recovered.el.isConnected) {
      snapshot.matches[requestedIndex] = { ...recovered };
      focusMatchEntry(recovered.el, {
        label: snapshot.label,
        matchCount,
        matchIndex: requestedIndex,
        scrollOffsetPx: snapshot.scrollOffsetPx,
      });
      return {
        ok: true,
        found: true,
        recovered: true,
        label: snapshot.label,
        targetNum: snapshot.targetNum,
        matchCount,
        matchIndex: requestedIndex,
      };
    }

    // Snapshot را حفظ می‌کنیم تا اگر DOM به‌صورت موقت در حال بازسازی بود،
    // انتخاب بعدی بتواند دوباره برای بازیابی امن تلاش کند.
    // if (fileKey) {
    //   syncCacheByFileKey.delete(fileKey);
    // }
    // if (latestSyncSnapshot === snapshot) {
    //   latestSyncSnapshot = null;
    // }
    const staleMsg =
      "نتیجه قبلی در صفحه تغییر کرده است؛ لطفاً دوباره همگام‌سازی کنید.";
    showToast(staleMsg, false);
    return {
      ok: false,
      found: false,
      stale: true,
      reason: "stale_match_selection",
      message: staleMsg,
    };
  }

  function resolveMatch({
    filePage,
    printedPage,
    mode,
    offset,
    syncBasePage = 1,
    fileKey = null,
    matchIndex = 0,
    root = document,
  }) {
    const safeOffset = Number.isSafeInteger(offset) ? offset : 0;
    const safeSyncBasePage = M.toSafeSlideNum(syncBasePage) ?? 1;
    const rawAbsoluteTarget = filePage + safeOffset;
    const absoluteTargetNum = M.toSafeSlideNum(rawAbsoluteTarget);
    const rawRelativeTarget = filePage - safeSyncBasePage + 1 + safeOffset;
    const relativeTargetNum =
      safeSyncBasePage > 1 && filePage >= safeSyncBasePage
        ? M.toSafeSlideNum(rawRelativeTarget)
        : null;
    const offsetStr = safeOffset
      ? ` (${filePage}${safeOffset > 0 ? "+" : ""}${safeOffset})`
      : "";
    const metaBase = {
      syncBasePage: safeSyncBasePage,
      absoluteTargetNum,
      relativeTargetNum,
    };

    if (mode === "in_file") {
      if (absoluteTargetNum === null) {
        return buildResolvedMatch(
          [],
          `شماره نامعتبر: ${rawAbsoluteTarget}`,
          null,
          0,
          {
            ...metaBase,
            mappingMode: "absolute",
            relativeTargetNum: null,
          },
        );
      }
      const matches = findAllMatches(
        (_sample, fullText) => ({
          matched: M.matchInFileLabel(fullText, absoluteTargetNum),
          exact: true,
        }),
        { checkPrefixOnly: false, root },
      );
      return buildResolvedMatch(
        matches,
        `در فایل: ${absoluteTargetNum}${offsetStr}`,
        absoluteTargetNum,
        matchIndex,
        { ...metaBase, mappingMode: "absolute", relativeTargetNum: null },
      );
    }

    if (mode === "printed") {
      const safePrinted = M.toSafeSlideNum(printedPage);
      if (safePrinted === null) {
        return buildResolvedMatch(
          [],
          `شماره چاپ‌شده روی صفحه ${filePage} پیدا نشد`,
          null,
          0,
          { ...metaBase, mappingMode: "absolute", relativeTargetNum: null },
        );
      }

      let matches = findAllMatches(
        (_sample, fullText) => ({
          matched: M.matchInFileLabel(fullText, safePrinted),
          exact: true,
        }),
        { checkPrefixOnly: false, root },
      );

      if (matches.length === 0) {
        matches = findAllMatches(
          (sample) => M.matchSlidePrefix(sample, safePrinted),
          { checkPrefixOnly: true, root },
        );
      }

      return buildResolvedMatch(
        matches,
        `شماره روی اسلاید: ${safePrinted}`,
        safePrinted,
        matchIndex,
        { ...metaBase, mappingMode: "absolute", relativeTargetNum: null },
      );
    }

    // Default: slide_prefix
    const findPrefixMatches = (target) =>
      target === null
        ? []
        : findAllMatches((sample) => M.matchSlidePrefix(sample, target), {
            checkPrefixOnly: true,
            root,
          });

    const makeRelativeLabel = (target) => {
      const relOffsetStr = safeOffset
        ? ` (مبدأ ${safeSyncBasePage}${safeOffset > 0 ? "+" : ""}${safeOffset})`
        : ` (مبدأ ${safeSyncBasePage})`;
      return `اسلاید ${target}${relOffsetStr}`;
    };

    // Case 1: started from page 1 or navigated before syncBasePage -> absolute only.
    if (safeSyncBasePage === 1 || filePage < safeSyncBasePage) {
      if (absoluteTargetNum === null) {
        return buildResolvedMatch(
          [],
          `شماره نامعتبر: ${rawAbsoluteTarget}`,
          null,
          0,
          {
            ...metaBase,
            mappingMode: "absolute",
            relativeTargetNum: null,
          },
        );
      }
      const absMatches = findPrefixMatches(absoluteTargetNum);
      return buildResolvedMatch(
        absMatches,
        `اسلاید ${absoluteTargetNum}${offsetStr}`,
        absoluteTargetNum,
        matchIndex,
        { ...metaBase, mappingMode: "absolute", relativeTargetNum: null },
      );
    }

    // Case 3: mapping already locked for (fileKey, syncBasePage).
    const lockedMapping = getStoredSyncMapping(fileKey, safeSyncBasePage);
    if (lockedMapping === "relative") {
      if (relativeTargetNum === null) {
        return buildResolvedMatch(
          [],
          `شماره نامعتبر: ${rawRelativeTarget}`,
          null,
          0,
          {
            ...metaBase,
            mappingMode: "relative",
          },
        );
      }
      const relMatches = findPrefixMatches(relativeTargetNum);
      return buildResolvedMatch(
        relMatches,
        makeRelativeLabel(relativeTargetNum),
        relativeTargetNum,
        matchIndex,
        { ...metaBase, mappingMode: "relative" },
      );
    }

    if (lockedMapping === "absolute") {
      if (absoluteTargetNum === null) {
        return buildResolvedMatch(
          [],
          `شماره نامعتبر: ${rawAbsoluteTarget}`,
          null,
          0,
          {
            ...metaBase,
            mappingMode: "absolute",
          },
        );
      }
      const absMatches = findPrefixMatches(absoluteTargetNum);
      return buildResolvedMatch(
        absMatches,
        `اسلاید ${absoluteTargetNum}${offsetStr}`,
        absoluteTargetNum,
        matchIndex,
        { ...metaBase, mappingMode: "absolute" },
      );
    }

    // Case 2: mid-document start and mapping not yet locked.
    // Always try absolute first to preserve existing behavior.
    if (absoluteTargetNum === null && relativeTargetNum === null) {
      return buildResolvedMatch(
        [],
        `شماره نامعتبر: ${rawAbsoluteTarget}`,
        null,
        0,
        {
          ...metaBase,
          mappingMode: "absolute",
        },
      );
    }

    const absMatches = findPrefixMatches(absoluteTargetNum);
    if (absMatches.length > 0) {
      return buildResolvedMatch(
        absMatches,
        `اسلاید ${absoluteTargetNum}${offsetStr}`,
        absoluteTargetNum,
        matchIndex,
        { ...metaBase, mappingMode: "absolute" },
      );
    }

    if (relativeTargetNum !== null) {
      const relMatches = findPrefixMatches(relativeTargetNum);
      if (relMatches.length > 0) {
        return buildResolvedMatch(
          relMatches,
          makeRelativeLabel(relativeTargetNum),
          relativeTargetNum,
          matchIndex,
          { ...metaBase, mappingMode: "relative" },
        );
      }
    }

    return buildResolvedMatch(
      [],
      `اسلاید ${absoluteTargetNum ?? rawAbsoluteTarget}${offsetStr}`,
      absoluteTargetNum,
      0,
      { ...metaBase, mappingMode: "absolute" },
    );
  }

  function highlightElement(el) {
    if (!el || !el.isConnected || isAIGenerating()) return;

    let state = highlightStateMap.get(el);
    if (state) {
      clearTimeout(state.fadeTimer);
      clearTimeout(state.restoreTimer);
    } else {
      state = {
        prevTransition: el.style.transition,
        prevBg: el.style.backgroundColor,
        prevRadius: el.style.borderRadius,
        fadeTimer: null,
        restoreTimer: null,
      };
      highlightStateMap.set(el, state);
    }

    el.style.transition = "background-color 0.35s ease";
    el.style.backgroundColor = "rgba(255, 224, 102, 0.32)";
    el.style.borderRadius = "6px";

    const restoreWhenIdle = () => {
      if (!el.isConnected) {
        highlightStateMap.delete(el);
        return;
      }
      // Do not write to the AI's live response DOM while it is generating.
      if (isAIGenerating()) {
        state.restoreTimer = setTimeout(restoreWhenIdle, 500);
        return;
      }
      el.style.backgroundColor = state.prevBg;
      state.restoreTimer = setTimeout(() => {
        if (isAIGenerating()) {
          state.restoreTimer = setTimeout(restoreWhenIdle, 500);
          return;
        }
        el.style.transition = state.prevTransition;
        el.style.borderRadius = state.prevRadius;
        highlightStateMap.delete(el);
      }, 350);
    };

    state.fadeTimer = setTimeout(restoreWhenIdle, 1500);
  }

  function showToast(text, found, bgOverride = null) {
    let toast = document.getElementById("ai-slide-sync-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "ai-slide-sync-toast";
      Object.assign(toast.style, {
        position: "fixed",
        bottom: "20px",
        left: "20px",
        zIndex: "999999",
        padding: "8px 14px",
        borderRadius: "8px",
        fontSize: "12.5px",
        fontFamily: "Tahoma, sans-serif",
        direction: "rtl",
        color: "#fff",
        maxWidth: "440px",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
        boxShadow: "0 4px 14px rgba(0,0,0,0.35)",
        transition: "opacity 0.25s ease",
        pointerEvents: "none",
      });
      document.body.appendChild(toast);
    }

    toast.textContent = text;
    toast.style.backgroundColor = bgOverride || (found ? "#1b5e20" : "#b26a00");
    toast.style.opacity = "1";

    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.style.opacity = "0";
    }, 2600);
  }

  // --- بخش تشخیص پیام آخر و ارسال خودکار «ادامه بده» ---

  function getLastAiSlideStats(mode) {
    const containers = getAiMessageContainers();
    const lastMsgEl =
      containers.length > 0 ? containers[containers.length - 1] : null;

    if (!lastMsgEl) {
      return {
        lastMsgEl: null,
        maxSlideInLastMsg: null,
        usedFallback: true,
        containerCount: 0,
      };
    }

    const scanNodes = (selector, maxTextLen = Infinity) => {
      let maxSlide = null;
      const nodes = lastMsgEl.querySelectorAll(selector);
      for (const el of nodes) {
        if (el.id === "ai-slide-sync-toast") continue;
        if (el.closest(USER_MESSAGE_SELECTOR)) continue;
        if (el.closest(EXCLUDED_SELECTOR)) continue;

        const rawText = getCleanTextContent(el);
        if (!rawText || rawText.length > maxTextLen) continue;

        const num = M.extractMaxSlideNumByMode(rawText, mode);
        if (num !== null && num > 0 && num < 5000) {
          if (!isVisible(el)) continue;
          if (maxSlide === null || num > maxSlide) {
            maxSlide = num;
          }
        }
      }
      return maxSlide;
    };

    let maxSlide = scanNodes(SEMANTIC_CANDIDATE_SELECTOR);
    if (maxSlide === null) {
      maxSlide = scanNodes(FALLBACK_CANDIDATE_SELECTOR, 400);
    }

    return {
      lastMsgEl,
      maxSlideInLastMsg: maxSlide,
      usedFallback: false,
      containerCount: containers.length,
    };
  }

  function isAIGenerating() {
    const platform = getPlatform();
    let selectors = [];

    if (platform === "gemini") {
      selectors = [
        'button[aria-label*="Stop" i]:not([aria-label*="voice" i]):not([aria-label*="audio" i])',
        'button[aria-label*="توقف"]',
        "button.stop-button",
        'mat-icon[fonticon="stop"]',
        'mat-icon[data-mat-icon-name="stop"]',
      ];
    } else if (platform === "chatgpt") {
      selectors = [
        'button[data-testid="stop-button"]',
        'button[aria-label*="Stop" i]:not([aria-label*="voice" i]):not([aria-label*="audio" i])',
        'button[aria-label*="توقف"]',
        '[data-is-streaming="true"]',
      ];
    } else if (platform === "claude") {
      selectors = [
        '[data-is-streaming="true"]',
        'button[aria-label*="Stop" i]:not([aria-label*="voice" i]):not([aria-label*="audio" i])',
        'button[aria-label*="توقف"]',
      ];
    } else if (platform === "deepseek") {
      selectors = [
        'button[data-testid="stop-button"]',
        '[data-testid="stop-generation-button"]',
        'button[aria-label*="Stop" i]:not([aria-label*="voice" i]):not([aria-label*="audio" i])',
        '[aria-label*="停止" i]',
        '[aria-label*="توقف" i]',
        '[data-is-streaming="true"]',
      ];
    }

    return selectors.some((selector) => {
      try {
        return Array.from(document.querySelectorAll(selector)).some(isVisible);
      } catch {
        return false;
      }
    });
  }

  function findChatInput() {
    const platform = getPlatform();
    let selectors = [];

    if (platform === "gemini") {
      selectors = [
        'div.ql-editor[contenteditable="true"]',
        'rich-textarea [contenteditable="true"]',
        '[role="textbox"][contenteditable="true"]',
      ];
    } else if (platform === "chatgpt") {
      selectors = [
        "textarea#pending-conversation-input",
        'textarea[aria-label="Ask ChatGPT"]',
        'textarea[placeholder="Ask ChatGPT"]',
        "#prompt-textarea",
        "div.ProseMirror[contenteditable='true']",
        'textarea[name="prompt-textarea"]',
        'textarea[data-id="root"]',
        '[contenteditable="true"][role="textbox"]',
      ];
    } else if (platform === "claude") {
      selectors = [
        "div.ProseMirror[contenteditable='true']",
        "fieldset div[contenteditable='true']",
        '[contenteditable="true"][aria-label*="prompt" i]',
        '[role="textbox"][contenteditable="true"]',
      ];
    } else if (platform === "deepseek") {
      selectors = [
        "textarea#chat-input",
        "#chat-input",
        'textarea[placeholder*="DeepSeek" i]',
        'textarea[placeholder*="发送" i]',
        '[role="textbox"][contenteditable="true"]',
      ];
    }

    for (const selector of selectors) {
      let candidates = [];
      try {
        candidates = Array.from(document.querySelectorAll(selector));
      } catch {
        continue;
      }

      const valid = candidates.filter(
        (el) =>
          isVisible(el) &&
          !el.disabled &&
          !el.readOnly &&
          el.getAttribute("aria-disabled") !== "true" &&
          !el.closest('[hidden], [aria-hidden="true"]'),
      );

      if (valid.length > 0) {
        return valid[valid.length - 1];
      }
    }

    return null;
  }

  function getInputText(input) {
    if (!input) return "";
    if (input.tagName === "TEXTAREA" || input.tagName === "INPUT") {
      return input.value || "";
    }
    return (input.textContent || "").replace(/\u200B/g, "");
  }

  function getComposerActionRoot(input) {
    if (!input) return null;

    const form = input.closest("form, fieldset");
    if (form) return form;

    let node = input.parentElement;
    for (let depth = 0; node && node !== document.body && depth < 6; depth++) {
      const hasMessages = node.querySelector(
        "model-response, [data-message-author-role='assistant'], .ds-markdown, .font-claude-message",
      );
      if (hasMessages) break;

      if (node.querySelector("button, [role='button']")) {
        return node;
      }
      node = node.parentElement;
    }

    return input.parentElement;
  }

  function findSendButton(input) {
    const platform = getPlatform();

    // Scoped search inside composer; global fallback strictly limited to unambiguous composer IDs/testids
    const config = {
      gemini: {
        scoped: [
          "button.send-button",
          'button[aria-label*="Send" i]',
          'button[aria-label*="ارسال"]',
        ],
        globalStrict: ["button.send-button"],
      },
      chatgpt: {
        scoped: [
          'button[data-composer-primary-action][aria-label="Send"]',
          'button[aria-label="Send"]',
          "#composer-submit-button",
          'button[data-testid="send-button"]',
          'button[aria-label*="Send" i]',
          'button[aria-label*="ارسال"]',
          'button[type="submit"]',
        ],
        globalStrict: [
          "#composer-submit-button",
          'button[data-composer-primary-action][aria-label="Send"]',
          'button[data-testid="send-button"]',
        ],
      },
      claude: {
        scoped: [
          'button[data-testid="send-button"]',
          'button[aria-label*="Send" i]',
          'button[aria-label*="ارسال"]',
          'button[type="submit"]',
        ],
        globalStrict: ['button[data-testid="send-button"]'],
      },
      deepseek: {
        scoped: [
          'button[data-testid="send-button"]',
          'button[aria-label*="Send" i]',
          'button[aria-label*="发送" i]',
          '[role="button"][aria-label*="Send" i]',
          '[role="button"][aria-label*="发送" i]',
          'button[type="submit"]',
        ],
        globalStrict: ['button[data-testid="send-button"]'],
      },
    };

    const platformConfig = config[platform];
    if (!platformConfig) return null;

    const scope = getComposerActionRoot(input);
    const roots = [];
    if (scope) {
      roots.push({ root: scope, selectors: platformConfig.scoped });
    }
    if (platformConfig.globalStrict.length > 0) {
      roots.push({ root: document, selectors: platformConfig.globalStrict });
    }

    for (const item of roots) {
      for (const selector of item.selectors) {
        let candidates = [];
        try {
          candidates = Array.from(item.root.querySelectorAll(selector));
        } catch {
          continue;
        }

        const valid = candidates.filter((btn) => {
          if (!isVisible(btn)) return false;
          if (btn.disabled) return false;
          if (btn.getAttribute("aria-disabled") === "true") return false;

          const label = (
            (btn.getAttribute("aria-label") || "") +
            " " +
            (btn.getAttribute("title") || "")
          ).toLowerCase();

          if (/stop|cancel|توقف|停止|feedback|share|copy/.test(label)) {
            return false;
          }

          return true;
        });

        if (valid.length > 0) {
          return valid[valid.length - 1];
        }
      }
    }

    return null;
  }

  function insertPromptText(input, text) {
    input.focus();

    if (input.tagName === "TEXTAREA" || input.tagName === "INPUT") {
      const proto =
        input.tagName === "TEXTAREA"
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;

      if (setter) {
        setter.call(input, text);
      } else {
        input.value = text;
      }

      input.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          composed: true,
          inputType: "insertText",
          data: text,
        }),
      );
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    // Standard path for contenteditable editors (Quill / ProseMirror)
    let inserted = false;
    try {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(input);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      inserted = document.execCommand("insertText", false, text);
    } catch {
      inserted = false;
    }

    if (!inserted || !getInputText(input).includes(text)) {
      // Preserve paragraph structure inside ProseMirror/Quill when falling back
      const targetPara = input.querySelector("p");
      if (targetPara) {
        targetPara.textContent = text;
      } else {
        input.textContent = text;
      }
      input.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          composed: true,
          inputType: "insertText",
          data: text,
        }),
      );
    }
  }

  async function triggerSendAction(
    input,
    prevContainerCount,
    maxWaitAttempts = 10,
  ) {
    let sendBtn = null;
    for (let attempt = 0; attempt < maxWaitAttempts; attempt++) {
      await sleep(100);
      sendBtn = findSendButton(input);
      if (sendBtn) break;
    }

    if (sendBtn) {
      sendBtn.click();
    } else {
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        }),
      );
    }

    // Confirm delivery: input cleared, generation started, or a new response container appeared
    for (let check = 0; check < 8; check++) {
      await sleep(100);
      if (isAIGenerating()) return { ok: true };
      if (getInputText(input).trim().length === 0) return { ok: true };
      if (getAiMessageContainers().length > prevContainerCount) {
        return { ok: true };
      }
    }

    return { ok: false, reason: "send_not_confirmed" };
  }

  async function sendContinuePrompt(prevContainerCount, promptText) {
    const input = findChatInput();
    if (!input) return { ok: false, reason: "input_not_found" };

    // Never append Auto-continue to a user's text OR an unsent image/file attachment.
    const composerRoot = getComposerActionRoot(input) || input.parentElement;
    const hasPendingText = getInputText(input).trim().length > 0;
    const hasPendingAttachment = countComposerAttachments(composerRoot) > 0;
    if (hasPendingText || hasPendingAttachment) {
      return { ok: false, reason: "user_typing" };
    }

    const finalPrompt = SA.resolveContinuePrompt(promptText);
    insertPromptText(input, finalPrompt);

    return triggerSendAction(input, prevContainerCount, 10);
  }

  async function waitForGenerationComplete(isAborted) {
    const startedAt = Date.now();
    let started = false;
    let lastMutationAt = Date.now();
    let observedChars = 0;

    const observeTarget = document.querySelector("main") || document.body;
    const observer = new MutationObserver((mutations) => {
      let delta = 0;
      for (const mutation of mutations) {
        if (mutation.type === "characterData") {
          delta += Math.max(1, (mutation.target.nodeValue || "").length);
        } else if (
          mutation.type === "childList" &&
          mutation.addedNodes.length > 0
        ) {
          for (const node of mutation.addedNodes) {
            if (
              node.id === "ai-slide-sync-toast" ||
              node.dataset?.aiSlideSyncUi === "1" ||
              node.classList?.contains(JUMP_BTN_CLASS)
            ) {
              continue;
            }
            delta += (node.textContent || "").length;
          }
        }
      }
      if (delta > 0) {
        observedChars += delta;
        lastMutationAt = Date.now();
      }
    });

    observer.observe(observeTarget, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    try {
      await sleep(700);

      while (Date.now() - startedAt < GENERATION_MAX_WAIT_MS) {
        if (isAborted()) {
          return { aborted: true, started, timedOut: false };
        }

        const generating = isAIGenerating();
        const now = Date.now();

        if (!started) {
          if (generating || observedChars >= 40) {
            started = true;
            lastMutationAt = now;
          } else if (now - startedAt > GENERATION_START_TIMEOUT_MS) {
            break;
          }
        } else if (!generating && now - lastMutationAt >= GENERATION_QUIET_MS) {
          break;
        }

        await sleep(500);
      }

      if (isAborted()) {
        return { aborted: true, started, timedOut: false };
      }

      const timedOut = Date.now() - startedAt >= GENERATION_MAX_WAIT_MS;
      await sleep(300);
      return { aborted: false, started, timedOut };
    } finally {
      observer.disconnect();
    }
  }

  function findPdfFilenameMatch(fileName) {
    const normalizedName = M.normalizeText(fileName).toLowerCase();
    if (!normalizedName || normalizedName.length < 5) return false;

    const baseName = normalizedName.replace(/\.[a-z0-9]{1,8}$/i, "");
    const tokens = [normalizedName];
    if (baseName.length >= 5 && baseName !== normalizedName)
      tokens.push(baseName);

    const selector = [
      USER_MESSAGE_SELECTOR,
      '[data-testid*="attachment" i]',
      '[data-testid*="file" i]',
      '[class*="attachment" i]',
      '[aria-label*=".pdf" i]',
      '[title*=".pdf" i]',
    ].join(", ");

    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll(selector));
    } catch {
      return false;
    }

    for (const node of nodes) {
      if (!isVisible(node)) continue;
      const pieces = [
        getCleanTextContent(node),
        node.getAttribute("aria-label") || "",
        node.getAttribute("title") || "",
        node.getAttribute("data-filename") || "",
        node.getAttribute("data-file-name") || "",
      ];
      try {
        const descendants = node.querySelectorAll(
          "[aria-label], [title], [data-filename], [data-file-name]",
        );
        for (let i = 0; i < Math.min(descendants.length, 40); i++) {
          const child = descendants[i];
          pieces.push(
            child.getAttribute("aria-label") || "",
            child.getAttribute("title") || "",
            child.getAttribute("data-filename") || "",
            child.getAttribute("data-file-name") || "",
          );
        }
      } catch {
        // Ignore inaccessible attachment metadata.
      }
      const haystack = M.normalizeText(pieces.join(" ")).toLowerCase();
      if (tokens.some((token) => haystack.includes(token))) return true;
    }
    return false;
  }

  function probeSyncToPage(payload) {
    const match = resolveMatch(payload);
    const stats = getLastAiSlideStats(payload.mode);
    const trustedMatch = Boolean(match.el && !stats.usedFallback);
    const matchedText = match.el
      ? M.normalizeText(getCleanTextContent(match.el)).slice(0, 160)
      : "";

    let exact = false;
    if (trustedMatch && match.targetNum !== null) {
      if (payload.mode === "in_file") {
        exact = M.matchInFileLabel(matchedText, match.targetNum);
      } else if (payload.mode === "printed") {
        exact =
          M.matchInFileLabel(matchedText, match.targetNum) ||
          M.matchSlidePrefix(matchedText, match.targetNum).exact;
      } else {
        exact = M.matchSlidePrefix(matchedText, match.targetNum).exact;
      }
    }

    return {
      ok: true,
      found: trustedMatch,
      rawFound: Boolean(match.el),
      exact,
      isInLastMessage: Boolean(
        trustedMatch && stats.lastMsgEl && stats.lastMsgEl.contains(match.el),
      ),
      attachmentNameMatch: findPdfFilenameMatch(payload.fileName),
      isGenerating: isAIGenerating(),
      maxSlideInLastMsg: stats.maxSlideInLastMsg,
      matchedText,
      conversationKey: getConversationKey(),
      platform: getPlatform(),
    };
  }

  function performSync(msg, toastPrefix = "", requestedMatchIndex = 0) {
    const scrollOffset = Number.isSafeInteger(msg.scrollOffsetPx)
      ? Math.min(
          Math.max(msg.scrollOffsetPx, V.MIN_SCROLL_OFFSET_PX),
          V.MAX_SCROLL_OFFSET_PX,
        )
      : 0;
    activeScrollOffsetPx = scrollOffset;

    const resolved = resolveMatch({ ...msg, matchIndex: requestedMatchIndex });
    const { el, label, targetNum, matchCount = 0, matchIndex = 0 } = resolved;
    debugLog("Sync resolved:", {
      filePage: msg.filePage,
      mode: msg.mode,
      label,
      found: Boolean(el),
      matchCount,
      matchIndex,
    });

    if (el) {
      scrollToWithOffset(el);
      // Do not touch style/HTML attributes of a live response while the AI is streaming.
      if (!isAIGenerating()) {
        highlightElement(el);
      }
      const preview = M.normalizeText(getCleanTextContent(el)).slice(0, 44);
      const occurrenceNote =
        matchCount > 1
          ? ` • ${matchCount} مورد پیدا شد؛ مورد ${matchIndex + 1} نمایش داده شد`
          : "";
      showToast(
        `✓ ${toastPrefix}${label} ← «${preview}»${occurrenceNote}`,
        true,
      );
    } else {
      showToast(`پیدا نشد: ${label}`, false);
    }

    return {
      el,
      label,
      targetNum,
      matchCount,
      matchIndex,
      matchEntries: resolved.matchEntries,
      mappingMode: resolved.mappingMode,
      syncBasePage: resolved.syncBasePage,
      absoluteTargetNum: resolved.absoluteTargetNum,
      relativeTargetNum: resolved.relativeTargetNum,
    };
  }

  function notifyAutoContinueStatus(payload) {
    chrome.runtime
      .sendMessage({
        type: "AI_AUTO_CONTINUE_STATUS",
        ...payload,
      })
      .catch(() => {});
  }

  function clearAutoContinueRetry() {
    if (autoContinueRetryTimer !== null) {
      clearTimeout(autoContinueRetryTimer);
    }
    autoContinueRetryTimer = null;
    autoContinueRetryKey = "";
    autoContinueRetryDeadline = 0;
    autoContinueRetryNoticeShown = false;
  }

  function scheduleAutoContinueRetry(msg, reason) {
    if (!msg || msg.autoContinue !== true) {
      clearAutoContinueRetry();
      return;
    }

    const conversationKey = getConversationKey();
    const fileKey = String(msg.fileKey || "");
    const retryKey = `${conversationKey}::${fileKey}`;

    if (autoContinueRetryKey !== retryKey) {
      clearAutoContinueRetry();
      autoContinueRetryKey = retryKey;
      autoContinueRetryDeadline = Date.now() + GENERATION_MAX_WAIT_MS;
    }

    if (autoContinueRetryTimer !== null) return;

    if (!autoContinueRetryNoticeShown) {
      const notice =
        reason === "user_typing"
          ? "کادر چت متن یا پیوستِ ارسال‌نشده دارد؛ Auto-continue پس از ارسال یا حذف آن دوباره بررسی می‌شود."
          : "پاسخ هوش مصنوعی هنوز کامل نشده؛ Auto-continue پس از پایان پاسخ دوباره بررسی می‌شود.";
      showToast(notice, false);
      autoContinueRetryNoticeShown = true;
    }

    autoContinueRetryTimer = setTimeout(() => {
      autoContinueRetryTimer = null;

      if (Date.now() >= autoContinueRetryDeadline) {
        clearAutoContinueRetry();
        showToast(
          "Auto-continue به‌دلیل آماده‌نشدن کادر چت یا پاسخ، متوقف شد.",
          false,
        );
        return;
      }

      const current = latestSyncMsg;
      if (
        conversationKey !== getConversationKey() ||
        !current ||
        current.autoContinue !== true ||
        String(current.fileKey || "") !== fileKey
      ) {
        clearAutoContinueRetry();
        return;
      }

      const input = findChatInput();
      const composerRoot = input
        ? getComposerActionRoot(input) || input.parentElement
        : null;
      const hasPendingAttachment =
        Boolean(input) && countComposerAttachments(composerRoot) > 0;
      if (
        isAIGenerating() ||
        !input ||
        getInputText(input).trim().length > 0 ||
        hasPendingAttachment
      ) {
        scheduleAutoContinueRetry(current, reason);
        return;
      }

      const resolved = resolveMatch(current);
      maybeAutoContinue(
        current,
        resolved.el,
        resolved.targetNum,
        resolved.mappingMode,
      ).catch((error) => {
        debugLog("Auto-continue retry failed:", error);
      });
    }, 1000);
  }

  async function maybeAutoContinue(
    msg,
    matchedEl,
    targetNum,
    mappingMode = "absolute",
  ) {
    if (!msg || msg.autoContinue !== true) {
      clearAutoContinueRetry();
      return;
    }

    const epoch = conversationEpoch;
    const isAborted = () =>
      epoch !== conversationEpoch ||
      getConversationKey() !== policyState.conversationKey;

    const stats = getLastAiSlideStats(msg.mode);
    const isInLastMessage = Boolean(
      !stats.usedFallback &&
      matchedEl &&
      stats.lastMsgEl &&
      stats.lastMsgEl.contains(matchedEl),
    );

    const safeSyncBasePage = M.toSafeSlideNum(msg.syncBasePage) ?? 1;
    const isRelative =
      msg.mode === "slide_prefix" && mappingMode === "relative";
    const effectiveTotalPages =
      isRelative && Number.isSafeInteger(msg.totalPages) && msg.totalPages >= 1
        ? Math.max(1, msg.totalPages - safeSyncBasePage + 1)
        : msg.totalPages;

    const decision = AC.evaluateAutoContinue(
      policyState,
      {
        autoContinue: msg.autoContinue,
        isGenerating: isAIGenerating(),
        usedFallback: stats.usedFallback,
        targetNum,
        maxSlideInLastMsg: stats.maxSlideInLastMsg,
        totalPages: effectiveTotalPages,
        offset: msg.offset,
        mode: msg.mode,
        hasMatchedEl: Boolean(matchedEl),
        isInLastMessage,
      },
      {
        remainingThreshold: AUTO_CONTINUE_REMAINING,
        maxConsecutive: AUTO_CONTINUE_MAX_CONSECUTIVE,
        cooldownMs: AUTO_CONTINUE_COOLDOWN_MS,
        now: Date.now(),
      },
    );

    if (!decision.allow) {
      if (decision.reason === "ai_generating") {
        scheduleAutoContinueRetry(msg, "ai_generating");
      } else if (decision.reason !== "in_flight") {
        clearAutoContinueRetry();
      }
      debugLog("Auto-continue skipped:", decision.reason);
      return;
    }

    clearAutoContinueRetry();
    const maxSlideBefore = stats.maxSlideInLastMsg;
    const snapshot = AC.markTriggerStarted(
      policyState,
      maxSlideBefore,
      Date.now(),
    );

    const promptText = SA.resolveContinuePrompt(msg.continuePrompt);
    const shortPromptPreview =
      promptText.length > 32 ? `${promptText.slice(0, 31)}…` : promptText;

    let result;
    try {
      result = await sendContinuePrompt(stats.containerCount, promptText);
    } catch (error) {
      AC.markTriggerAborted(policyState, snapshot);
      debugLog("Auto-continue send threw:", error);
      return;
    }

    if (isAborted()) {
      ensureConversationFresh();
      return;
    }

    if (!result.ok) {
      AC.markTriggerAborted(policyState, snapshot);

      if (result.reason === "user_typing") {
        scheduleAutoContinueRetry(msg, "user_typing");
      } else if (result.reason === "input_not_found") {
        scheduleAutoContinueRetry(msg, "input_not_found");
      } else if (result.reason === "send_not_confirmed") {
        showToast(
          `ارسال «${shortPromptPreview}» تأیید نشد؛ کادر چت را بررسی کنید.`,
          false,
        );
      } else {
        debugLog("Auto-continue failed:", result.reason);
      }
      return;
    }

    clearAutoContinueRetry();
    notifyAutoContinueStatus({
      phase: "running",
      maxSlide: maxSlideBefore,
      filePage: msg.filePage,
      fileKey: msg.fileKey,
    });
    showToast(
      `در حال ارسال «${shortPromptPreview}» (تا اسلاید ${maxSlideBefore} ترجمه شده)...`,
      true,
      "#1565c0",
    );

    setTimeout(() => {
      if (isAborted() || !latestSyncMsg) return;
      const { el } = resolveMatch(latestSyncMsg);
      if (el) scrollToWithOffset(el);
    }, 650);

    let finalSync = null;
    let madeProgress = null;
    let maxSlideAfter = null;

    try {
      const waitRes = await waitForGenerationComplete(isAborted);
      if (waitRes.aborted || isAborted()) {
        ensureConversationFresh();
        return;
      }

      if (!waitRes.started) {
        // The composer may have cleared without the provider actually starting
        // a response. Do not resend automatically: that could duplicate a prompt.
        AC.markTriggerAborted(policyState, snapshot);
        showToast(
          "ارسال ثبت شد، اما شروع پاسخ تشخیص داده نشد؛ برای جلوگیری از ارسال تکراری، تلاش خودکار متوقف شد.",
          false,
        );
        return;
      }

      const afterStats = getLastAiSlideStats(msg.mode);
      maxSlideAfter = afterStats.maxSlideInLastMsg;
      const completed = AC.markTriggerCompleted(
        policyState,
        maxSlideBefore,
        maxSlideAfter,
        Date.now(),
      );
      madeProgress = completed.madeProgress;

      if (!madeProgress) {
        debugLog(
          "Auto-continue completed without slide progress; stalled guard active.",
        );
      }

      if (latestSyncMsg) {
        finalSync = performSync(latestSyncMsg, "ادامه آماده شد • بازگشت به ");

        storeSyncSnapshot(latestSyncMsg, finalSync);
      }
    } catch (error) {
      debugLog("Auto-continue generation wait failed:", error);
      if (!isAborted() && policyState.inFlight) {
        AC.markTriggerAborted(policyState, snapshot);
      }
    } finally {
      if (!isAborted() && policyState.inFlight) {
        AC.markTriggerAborted(policyState, snapshot);
      }
      notifyAutoContinueStatus({
        phase: "idle",
        maxSlide: maxSlideAfter ?? maxSlideBefore,
        madeProgress,
        found: finalSync ? Boolean(finalSync.el) : null,
        label: finalSync?.label || "",
        matchCount: finalSync?.matchCount ?? 0,
        matchIndex: finalSync?.matchIndex ?? 0,
        filePage: latestSyncMsg?.filePage ?? msg.filePage,
        fileKey: latestSyncMsg?.fileKey ?? msg.fileKey,
      });
    }

    //     // در maybeAutoContinue بعد از پایان پاسخ:
    //       if (latestSyncMsg) {
    //         finalSync = performSync(latestSyncMsg, "ادامه آماده شد • بازگشت به ");
    //         storeSyncSnapshot(latestSyncMsg, finalSync);
    //       }

    // // در listener پیام SYNC_TO_PAGE (جایگزین ذخیره در latestSyncByFileKey):
    //       const syncResult = performSync(payload, "", 0);
    //       storeSyncSnapshot(payload, syncResult);
    //       scheduleHeadingAnnotation();
    //       maybeAutoContinue(payload, syncResult.el, syncResult.targetNum).catch(() => {});

    //       sendResponse({
    //         ok: true,
    //         found: Boolean(syncResult.el),
    //         label: syncResult.label,
    //         targetNum: syncResult.targetNum,
    //         matchCount: syncResult.matchCount,
    //         matchIndex: syncResult.matchIndex,
    //         platform: getPlatform(),
    //       });
    //       return false;

    // // در listener پیام SELECT_SYNC_MATCH:
    //     if (msg.type === "SELECT_SYNC_MATCH") {
    //       sendResponse(selectCachedMatch(msg.fileKey || null, msg.matchIndex));
    //       return false;
    //     }
  }

  // --- همگام‌سازی دوطرفه (تزریق دکمه ظریف ↗ PDF کنار تیتر اسلایدها) ---

  function ensureJumpButtonStyles() {
    if (document.getElementById("ai-slide-sync-styles")) return;
    const style = document.createElement("style");
    style.id = "ai-slide-sync-styles";
    style.dataset.aiSlideSyncUi = "1";
    style.textContent = [
      `.${JUMP_BTN_CLASS} {`,
      "  display: inline-flex;",
      "  align-items: center;",
      "  gap: 2px;",
      "  margin-inline-start: 7px;",
      "  padding: 1px 6px;",
      "  font-size: 10.5px;",
      "  line-height: 1.4;",
      "  font-family: Tahoma, system-ui, sans-serif;",
      "  font-weight: 500;",
      "  color: inherit;",
      "  background: rgba(120, 144, 156, 0.16);",
      "  border: 1px solid rgba(120, 144, 156, 0.38);",
      "  border-radius: 999px;",
      "  cursor: pointer;",
      "  opacity: 0.62;",
      "  vertical-align: middle;",
      "  user-select: none;",
      "  -webkit-user-select: none;",
      "  transition: opacity 0.15s ease, background 0.15s ease, border-color 0.15s ease;",
      "}",
      `.${JUMP_BTN_CLASS}:hover {`,
      "  opacity: 1;",
      "  background: rgba(33, 150, 243, 0.22);",
      "  border-color: rgba(66, 165, 245, 0.72);",
      "}",
      `.${JUMP_BTN_CLASS}:focus-visible {`,
      "  outline: 2px solid #42a5f5;",
      "  outline-offset: 1px;",
      "  opacity: 1;",
      "}",
    ].join("\n");
    (document.head || document.documentElement).appendChild(style);
  }

  function extractHeadingSlideInfo(el) {
    const cleanText = getCleanTextContent(el);
    if (!cleanText || cleanText.length > 350) return null;

    const leadingRange = M.extractLeadingSlideRange(cleanText);
    const inFileNum = M.extractInFileSlideNum(cleanText);
    const slideNum = leadingRange ? leadingRange.start : inFileNum;

    if (!slideNum) return null;
    return {
      slideNum,
      inFileSlideNum: inFileNum,
      cleanText,
    };
  }

  function attachJumpBadge(headingEl, initialInfo) {
    if (!headingEl || badgedHeadings.has(headingEl)) return;
    if (headingEl.querySelector(`.${JUMP_BTN_CLASS}`)) {
      badgedHeadings.add(headingEl);
      return;
    }

    ensureJumpButtonStyles();

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = JUMP_BTN_CLASS;
    btn.dataset.aiSlideSyncUi = "1";
    btn.contentEditable = "false";
    btn.textContent = "↗ PDF";
    btn.title = `پرش به اسلاید ${initialInfo.slideNum} در نمایشگر PDF`;
    btn.setAttribute(
      "aria-label",
      `پرش به اسلاید ${initialInfo.slideNum} در نمایشگر PDF`,
    );

    // Prevent stealing text selection when clicking the badge
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    btn.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();

      // Re-read heading text at click time in case digits finished streaming after badge injection
      const freshInfo = extractHeadingSlideInfo(headingEl) || initialInfo;
      if (!freshInfo || !freshInfo.slideNum) return;

      btn.title = `پرش به اسلاید ${freshInfo.slideNum} در نمایشگر PDF`;

      try {
        const res = await chrome.runtime.sendMessage({
          type: "AI_JUMP_TO_SLIDE",
          slideNum: freshInfo.slideNum,
          inFileSlideNum: freshInfo.inFileSlideNum,
          headingPreview: freshInfo.cleanText.slice(0, 80),
        });

        if (res?.ok) {
          showToast(
            `↗ پرش به اسلاید ${freshInfo.slideNum} در نمایشگر PDF`,
            true,
          );
        } else {
          showToast("نمایشگر PDF متصلی برای این تب پیدا نشد", false);
        }
      } catch {
        showToast("ارسال فرمان پرش به نمایشگر PDF ناموفق بود", false);
      }
    });

    headingEl.appendChild(btn);
    badgedHeadings.add(headingEl);
  }

  function annotateSlideHeadings() {
    ensureConversationFresh();
    const containers = getAiMessageContainers();
    if (containers.length === 0) return;

    const matched = [];
    for (const root of containers) {
      const nodes = root.querySelectorAll(SEMANTIC_CANDIDATE_SELECTOR);
      for (const el of nodes) {
        if (el.id === "ai-slide-sync-toast") continue;
        if (el.closest(USER_MESSAGE_SELECTOR)) continue;
        if (el.closest(EXCLUDED_SELECTOR)) continue;
        if (badgedHeadings.has(el)) continue;

        const info = extractHeadingSlideInfo(el);
        if (!info) continue;
        if (!isVisible(el)) continue;

        matched.push({ el, info });
      }
    }

    if (matched.length === 0) return;

    const leafMatches = matched.filter(
      (entry) =>
        !matched.some(
          (other) => other.el !== entry.el && entry.el.contains(other.el),
        ),
    );

    for (const entry of leafMatches) {
      const targetHeading = entry.el.closest(BLOCK_TARGET_SELECTOR) || entry.el;
      if (badgedHeadings.has(targetHeading)) continue;

      const blockInfo = extractHeadingSlideInfo(targetHeading) || entry.info;
      if (blockInfo) {
        attachJumpBadge(targetHeading, blockInfo);
      }
    }
  }

  function scheduleHeadingAnnotation() {
    clearTimeout(badgeAnnotateTimer);
    badgeAnnotateTimer = setTimeout(() => {
      try {
        annotateSlideHeadings();
      } catch {
        // Ignore transient DOM mutation errors
      }
    }, BADGE_DEBOUNCE_MS);
  }

  function isOwnUiNode(node) {
    if (!node || node.nodeType !== 1) return false;
    return Boolean(
      node.id === "ai-slide-sync-toast" ||
      node.id === "ai-slide-sync-styles" ||
      node.dataset?.aiSlideSyncUi === "1" ||
      node.classList?.contains(JUMP_BTN_CLASS),
    );
  }

  function startHeadingBadgeObserver() {
    const target = document.body || document.documentElement;
    if (!target) return;

    const observer = new MutationObserver((mutations) => {
      let relevant = false;
      for (const m of mutations) {
        if (m.type === "childList") {
          for (const node of m.addedNodes) {
            if (!isOwnUiNode(node)) {
              relevant = true;
              break;
            }
          }
        } else if (m.type === "characterData") {
          if (!isOwnUiNode(m.target?.parentElement)) {
            relevant = true;
          }
        }
        if (relevant) break;
      }
      if (relevant) {
        scheduleHeadingAnnotation();
      }
    });

    observer.observe(target, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    scheduleHeadingAnnotation();
  }

  // --- درج سریع متن یا تصویر اسلاید در کادر چت ---

  function dataUrlToFile(dataUrl, fileName) {
    const commaIdx = dataUrl.indexOf(",");
    if (commaIdx < 0) return null;
    const header = dataUrl.slice(0, commaIdx);
    const mimeMatch = header.match(/^data:(image\/(?:png|jpeg|webp));base64$/i);
    if (!mimeMatch) return null;

    const mime = mimeMatch[1].toLowerCase();
    const binaryStr = atob(dataUrl.slice(commaIdx + 1));
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
      bytes[i] = binaryStr.charCodeAt(i);
    }
    return new File([bytes], fileName || "slide.png", { type: mime });
  }

  function countComposerAttachments(root) {
    if (!root) return 0;
    const attachmentSelector = [
      "img[src^='blob:']",
      "img[src^='data:image/']",
      "[data-testid*='attachment' i]",
      "[data-testid*='image' i]",
      "[data-testid*='file' i]",
      "[class*='attachment']",
      "[class*='thumbnail']",
      "[class*='preview']",
      "button[aria-label*='Remove' i]",
      "button[aria-label*='حذف']",
    ].join(", ");
    try {
      return root.querySelectorAll(attachmentSelector).length;
    } catch {
      return 0;
    }
  }

  async function insertSlideContent(payload) {
    const input = findChatInput();
    if (!input) {
      return { ok: false, fallbackNeeded: true, reason: "input_not_found" };
    }

    const prevContainers = getAiMessageContainers().length;

    if (payload.kind === "text") {
      const existing = getInputText(input).trim();
      const textToInsert = existing
        ? `${existing}\n\n${payload.text}`
        : payload.text;

      insertPromptText(input, textToInsert);
      await sleep(120);

      const insertedOk = getInputText(input).trim().length > 0;
      if (!insertedOk) {
        return {
          ok: false,
          fallbackNeeded: true,
          reason: "text_insert_failed",
        };
      }

      if (payload.autoSend) {
        const sendRes = await triggerSendAction(input, prevContainers, 12);
        if (sendRes.ok) {
          showToast("متن اسلاید به چت ارسال شد", true);
          return { ok: true, inserted: true, autoSent: true };
        }
        showToast("متن اسلاید درج شد (ارسال خودکار تأیید نشد)", false);
        return { ok: true, inserted: true, autoSent: false };
      }

      showToast(
        "متن اسلاید درج شد و ارسال نشد؛ تا ارسال یا پاک‌کردن پیش‌نویس، Auto-continue منتظر می‌ماند.",
        true,
      );
      return { ok: true, inserted: true, autoSent: false };
    }

    // kind === "image"
    const file = dataUrlToFile(payload.dataUrl, payload.fileName);
    if (!file) {
      return { ok: false, fallbackNeeded: true, reason: "invalid_image_data" };
    }

    const composerRoot = getComposerActionRoot(input) || document.body;
    const beforeAttachCount = countComposerAttachments(composerRoot);

    input.focus();
    let attached = false;

    // Attempt 1: DataTransfer + ClipboardEvent('paste')
    try {
      const dt = new DataTransfer();
      dt.items.add(file);
      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      input.dispatchEvent(pasteEvent);

      for (let i = 0; i < 6; i++) {
        await sleep(100);
        if (countComposerAttachments(composerRoot) > beforeAttachCount) {
          attached = true;
          break;
        }
      }
    } catch {
      attached = false;
    }

    // Attempt 2: File input fallback inside composer/document
    if (!attached) {
      const fileInputs = Array.from(
        (composerRoot || document).querySelectorAll('input[type="file"]'),
      );
      const targetFileInput =
        fileInputs.find((el) => /image|\*/i.test(el.accept || "")) ||
        fileInputs[0] ||
        document.querySelector('input[type="file"][accept*="image"]');

      if (targetFileInput) {
        try {
          const dt = new DataTransfer();
          dt.items.add(file);
          targetFileInput.files = dt.files;
          targetFileInput.dispatchEvent(new Event("change", { bubbles: true }));

          for (let i = 0; i < 6; i++) {
            await sleep(100);
            if (countComposerAttachments(composerRoot) > beforeAttachCount) {
              attached = true;
              break;
            }
          }
        } catch {
          attached = false;
        }
      }
    }

    if (!attached) {
      return { ok: false, fallbackNeeded: true, reason: "paste_not_supported" };
    }

    if (payload.caption) {
      insertPromptText(input, payload.caption);
    }

    if (payload.autoSend) {
      const sendRes = await triggerSendAction(input, prevContainers, 25);
      if (sendRes.ok) {
        showToast("تصویر اسلاید به چت ارسال شد", true);
        return { ok: true, inserted: true, autoSent: true };
      }
      showToast("تصویر اسلاید درج شد (ارسال خودکار تأیید نشد)", false);
      return { ok: true, inserted: true, autoSent: false };
    }

    showToast(
      "تصویر اسلاید درج شد و ارسال نشد؛ تا ارسال یا پاک‌کردن پیش‌نویس، Auto-continue منتظر می‌ماند.",
      true,
    );
    return { ok: true, inserted: true, autoSent: false };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!sender || sender.id !== chrome.runtime.id) return false;
    if (!msg || typeof msg !== "object") return false;

    if (msg.type === "PROBE_SYNC_TO_PAGE") {
      const parsed = V.validatePageChangedMessage(msg);
      if (!parsed.ok) {
        sendResponse({ ok: false, reason: parsed.reason });
        return false;
      }

      ensureConversationFresh();
      sendResponse(probeSyncToPage(parsed.data));
      return false;
    }

    if (msg.type === "SYNC_TO_PAGE") {
      const parsed = V.validatePageChangedMessage(msg);

      if (!parsed.ok) {
        sendResponse({
          ok: false,
          reason: parsed.reason,
        });
        return false;
      }

      ensureConversationFresh();

      const payload = parsed.data;

      if (payload.userInitiated) {
        AC.recordManualPageTurn(policyState, payload.filePage);
      }

      const syncResult = performSync(payload, "", 0);

      if (payload.fileKey) {
        const safeBase = M.toSafeSlideNum(payload.syncBasePage) ?? 1;
        if (safeBase === 1) {
          clearSyncMappingsForFile(payload.fileKey);
        } else if (
          payload.mode === "slide_prefix" &&
          syncResult.el &&
          payload.filePage >= safeBase
        ) {
          storeSyncMapping(payload.fileKey, safeBase, syncResult.mappingMode);
        }
      }

      storeSyncSnapshot(payload, syncResult);
      scheduleHeadingAnnotation();
      maybeAutoContinue(
        payload,
        syncResult.el,
        syncResult.targetNum,
        syncResult.mappingMode,
      ).catch(() => {});

      sendResponse({
        ok: true,
        found: Boolean(syncResult.el),
        label: syncResult.label,
        targetNum: syncResult.targetNum,
        matchCount: syncResult.matchCount,
        matchIndex: syncResult.matchIndex,
        mappingMode: syncResult.mappingMode,
        syncBasePage: syncResult.syncBasePage,
        absoluteTargetNum: syncResult.absoluteTargetNum,
        relativeTargetNum: syncResult.relativeTargetNum,
        platform: getPlatform(),
      });
    }

    if (msg.type === "SELECT_SYNC_MATCH") {
      // انتخاب نتیجه از cache؛ بدون اجرای مجدد resolveMatch.
      const result = selectCachedMatch(msg.fileKey || null, msg.matchIndex);

      sendResponse(result);
      return false;
    }

    if (msg.type === "INSERT_SLIDE_CONTENT") {
      const parsed = SA.validateSendSlideMessage(msg);
      if (!parsed.ok) {
        sendResponse({
          ok: false,
          fallbackNeeded: false,
          reason: parsed.reason,
        });
        return false;
      }

      insertSlideContent(parsed.data)
        .then((res) => sendResponse(res))
        .catch(() =>
          sendResponse({
            ok: false,
            fallbackNeeded: true,
            reason: "insert_error",
          }),
        );
      return true;
    }

    return false;
  });

  startHeadingBadgeObserver();

  const MAX_SYNC_MAPPINGS = 20;
  const syncMappingByFileKey = new Map(); // `${fileKey}::${syncBasePage}` -> "absolute" | "relative"

  function getSyncMappingKey(fileKey, syncBasePage) {
    const safeFileKey = typeof fileKey === "string" && fileKey ? fileKey : "";
    const safeBase = M.toSafeSlideNum(syncBasePage) ?? 1;
    if (!safeFileKey || safeBase <= 1) return null;
    return `${safeFileKey}::${safeBase}`;
  }

  function getStoredSyncMapping(fileKey, syncBasePage) {
    const key = getSyncMappingKey(fileKey, syncBasePage);
    if (!key) return null;
    const value = syncMappingByFileKey.get(key);
    return value === "absolute" || value === "relative" ? value : null;
  }

  function clearSyncMappingsForFile(fileKey, keepKey = null) {
    const safeFileKey = typeof fileKey === "string" && fileKey ? fileKey : "";
    if (!safeFileKey) return;
    for (const existingKey of Array.from(syncMappingByFileKey.keys())) {
      if (existingKey === keepKey) continue;
      const sep = existingKey.lastIndexOf("::");
      if (sep !== -1 && existingKey.slice(0, sep) === safeFileKey) {
        syncMappingByFileKey.delete(existingKey);
      }
    }
  }

  function storeSyncMapping(fileKey, syncBasePage, mappingMode) {
    const safeFileKey = typeof fileKey === "string" && fileKey ? fileKey : "";
    const safeBase = M.toSafeSlideNum(syncBasePage) ?? 1;
    if (!safeFileKey) return;

    if (safeBase <= 1) {
      clearSyncMappingsForFile(safeFileKey);
      return;
    }
    if (mappingMode !== "absolute" && mappingMode !== "relative") return;

    const key = `${safeFileKey}::${safeBase}`;
    clearSyncMappingsForFile(safeFileKey, key);
    syncMappingByFileKey.delete(key);
    syncMappingByFileKey.set(key, mappingMode);
    while (syncMappingByFileKey.size > MAX_SYNC_MAPPINGS) {
      const oldestKey = syncMappingByFileKey.keys().next().value;
      syncMappingByFileKey.delete(oldestKey);
    }
  }
})();
