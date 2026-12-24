(function (root, factory) {
  const validation =
    typeof module === "object" && module.exports
      ? require("./validation.js")
      : root && root.AISlideSyncValidation;
  const api = factory(validation);
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.AISlideSyncTabBinding = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (V) {
  "use strict";

  const PLATFORM_LABELS = Object.freeze({
    gemini: "Gemini",
    chatgpt: "ChatGPT",
    claude: "Claude",
    deepseek: "DeepSeek",
    unknown: "AI",
  });

  const ALLOWED_AUTO_CONTINUE_PHASES = new Set(["running", "idle"]);

  function createDefaultBinding() {
    return {
      mode: "auto",
      targetAiTabId: null,
      disconnected: false,
      disconnectedReason: null,
      lastResolvedAiTabId: null,
      lastResolvedFileKey: null,
    };
  }

  function normalizeBinding(raw) {
    if (!raw || typeof raw !== "object") {
      return createDefaultBinding();
    }
    const mode = raw.mode === "pinned" ? "pinned" : "auto";
    const targetAiTabId =
      typeof raw.targetAiTabId === "number" && Number.isSafeInteger(raw.targetAiTabId)
        ? raw.targetAiTabId
        : null;
    const lastResolvedAiTabId =
      typeof raw.lastResolvedAiTabId === "number" &&
      Number.isSafeInteger(raw.lastResolvedAiTabId)
        ? raw.lastResolvedAiTabId
        : null;
    const lastResolvedFileKey =
      typeof raw.lastResolvedFileKey === "string"
        ? raw.lastResolvedFileKey.slice(0, 128)
        : null;

    return {
      mode,
      targetAiTabId: mode === "pinned" ? targetAiTabId : null,
      disconnected: Boolean(raw.disconnected && mode === "pinned"),
      disconnectedReason:
        raw.disconnected && mode === "pinned" && typeof raw.disconnectedReason === "string"
          ? raw.disconnectedReason
          : null,
      lastResolvedAiTabId,
      lastResolvedFileKey,
    };
  }

  function setViewerTargetMode(mode, targetAiTabId = null) {
    if (mode === "pinned") {
      if (
        typeof targetAiTabId !== "number" ||
        !Number.isSafeInteger(targetAiTabId) ||
        targetAiTabId < 1
      ) {
        return { ok: false, reason: "invalid_target_tab_id" };
      }
      return {
        ok: true,
        binding: {
          mode: "pinned",
          targetAiTabId,
          disconnected: false,
          disconnectedReason: null,
          lastResolvedAiTabId: targetAiTabId,
          lastResolvedFileKey: null,
        },
      };
    }

    return {
      ok: true,
      binding: createDefaultBinding(),
    };
  }

  /**
   * Resolves the target AI tab for a specific viewer tab.
   * CRITICAL INVARIANT: When a viewer is pinned to a specific AI tab and that tab is closed
   * or missing, this MUST return disconnected (ok: false) and NEVER fail over to another tab.
   */
  function resolveTargetForViewer({
    binding,
    aiTabs,
    lastActiveAiTabId = null,
    requestedTabId = null,
  }) {
    const normalized = normalizeBinding(binding);
    const openTabs = Array.isArray(aiTabs) ? aiTabs : [];

    // Explicit per-request override (if present and valid)
    if (
      typeof requestedTabId === "number" &&
      Number.isSafeInteger(requestedTabId) &&
      requestedTabId >= 1
    ) {
      const explicit = openTabs.find((t) => t && t.id === requestedTabId);
      if (explicit) {
        return { ok: true, target: explicit, mode: "pinned" };
      }
      return { ok: false, target: null, reason: "pinned_tab_closed", mode: "pinned" };
    }

    if (normalized.mode === "pinned") {
      if (normalized.disconnected || normalized.targetAiTabId === null) {
        return {
          ok: false,
          target: null,
          reason: normalized.disconnectedReason || "pinned_tab_closed",
          mode: "pinned",
        };
      }
      const pinned = openTabs.find((t) => t && t.id === normalized.targetAiTabId);
      if (!pinned) {
        return {
          ok: false,
          target: null,
          reason: "pinned_tab_closed",
          mode: "pinned",
        };
      }
      return { ok: true, target: pinned, mode: "pinned" };
    }

    // Auto mode: pick most recent active AI tab -> viewer's own lastResolved -> active -> first
    if (openTabs.length === 0) {
      return { ok: false, target: null, reason: "no_ai_tab", mode: "auto" };
    }

    const picked = V.selectTargetAiTab({
      aiTabs: openTabs,
      requestedTabId: null,
      lastActiveAiTabId,
      boundAiTabId: normalized.lastResolvedAiTabId,
    });

    if (!picked) {
      return { ok: false, target: null, reason: "no_ai_tab", mode: "auto" };
    }

    return { ok: true, target: picked, mode: "auto" };
  }

  /**
   * Handles closure of any tabId in bindingsByViewerTab.
   * Returns list of viewerTabIds that transitioned to disconnected due to their pinned tab closing.
   */
  function applyTabRemovedToBindings(bindingsByViewerTab, closedTabId) {
    const affectedPinnedViewers = [];
    const key = String(closedTabId);

    // If the closed tab itself was a viewer tab, delete its binding entry.
    if (Object.prototype.hasOwnProperty.call(bindingsByViewerTab, key)) {
      delete bindingsByViewerTab[key];
    }

    for (const [viewerIdStr, rawBinding] of Object.entries(bindingsByViewerTab)) {
      const binding = normalizeBinding(rawBinding);
      let changed = false;

      if (binding.mode === "pinned" && binding.targetAiTabId === closedTabId) {
        binding.disconnected = true;
        binding.disconnectedReason = "pinned_tab_closed";
        affectedPinnedViewers.push(Number(viewerIdStr));
        changed = true;
      }

      if (binding.lastResolvedAiTabId === closedTabId) {
        binding.lastResolvedAiTabId = null;
        binding.lastResolvedFileKey = null;
        changed = true;
      }

      if (changed) {
        bindingsByViewerTab[viewerIdStr] = binding;
      }
    }

    return affectedPinnedViewers;
  }

  function findViewerTabsLinkedToAiTab(bindingsByViewerTab, aiTabId) {
    const matched = [];
    for (const [viewerIdStr, rawBinding] of Object.entries(bindingsByViewerTab || {})) {
      const binding = normalizeBinding(rawBinding);
      const viewerId = Number(viewerIdStr);
      if (!Number.isSafeInteger(viewerId) || viewerId < 1) continue;

      if (binding.mode === "pinned") {
        if (!binding.disconnected && binding.targetAiTabId === aiTabId) {
          matched.push(viewerId);
        }
      } else if (binding.lastResolvedAiTabId === aiTabId) {
        matched.push(viewerId);
      }
    }
    return matched;
  }

  function cleanTabTitle(rawTitle, platform) {
    let title = String(rawTitle || "").trim();
    if (!title) return "گفت‌وگوی جدید";

    // Strip redundant site suffixes so short option labels stay informative
    const suffixes = [
      /\s*[-|–—·]\s*Google Gemini$/i,
      /\s*[-|–—·]\s*Gemini$/i,
      /\s*[-|–—·]\s*ChatGPT$/i,
      /\s*[-|–—·]\s*Claude$/i,
      /\s*[-|–—·]\s*DeepSeek(?:\s*Chat)?$/i,
    ];
    for (const rx of suffixes) {
      title = title.replace(rx, "").trim();
    }

    if (!title || title.toLowerCase() === String(platform || "").toLowerCase()) {
      return "گفت‌وگوی فعال";
    }

    const MAX_LEN = 30;
    if (title.length > MAX_LEN) {
      return `${title.slice(0, MAX_LEN - 1).trimEnd()}…`;
    }
    return title;
  }

  function formatAiTabSummary(tab) {
    const platform = V.getPlatformFromUrl(tab?.url || "");
    const platformLabel = PLATFORM_LABELS[platform] || PLATFORM_LABELS.unknown;
    const shortTitle = cleanTabTitle(tab?.title, platform);
    return {
      id: tab.id,
      platform,
      platformLabel,
      shortTitle,
      label: `${platformLabel} — ${shortTitle}`,
      active: Boolean(tab.active),
    };
  }

  function validateAutoContinueStatusMessage(msg) {
    if (!msg || typeof msg !== "object") {
      return { ok: false, reason: "invalid_payload" };
    }
    if (!ALLOWED_AUTO_CONTINUE_PHASES.has(msg.phase)) {
      return { ok: false, reason: "invalid_phase" };
    }
    const maxSlide =
      typeof msg.maxSlide === "number" &&
      Number.isSafeInteger(msg.maxSlide) &&
      msg.maxSlide >= 1 &&
      msg.maxSlide <= V.MAX_PAGE
        ? msg.maxSlide
        : null;

    return {
      ok: true,
      data: {
        phase: msg.phase,
        maxSlide,
        found: typeof msg.found === "boolean" ? msg.found : null,
        madeProgress:
          typeof msg.madeProgress === "boolean" ? msg.madeProgress : null,
        label: typeof msg.label === "string" ? msg.label.slice(0, 120) : "",
        matchCount:
          typeof msg.matchCount === "number" && Number.isSafeInteger(msg.matchCount)
            ? Math.min(Math.max(msg.matchCount, 0), 1000)
            : null,
        matchIndex:
          typeof msg.matchIndex === "number" && Number.isSafeInteger(msg.matchIndex)
            ? Math.min(Math.max(msg.matchIndex, 0), 999)
            : 0,
        filePage:
          typeof msg.filePage === "number" && V.isSafeIntInRange(msg.filePage, V.MIN_PAGE, V.MAX_PAGE)
            ? msg.filePage
            : null,
        fileKey: typeof msg.fileKey === "string" ? msg.fileKey.slice(0, 128) : null,
      },
    };
  }

  return {
    PLATFORM_LABELS,
    ALLOWED_AUTO_CONTINUE_PHASES,
    createDefaultBinding,
    normalizeBinding,
    setViewerTargetMode,
    resolveTargetForViewer,
    applyTabRemovedToBindings,
    findViewerTabsLinkedToAiTab,
    cleanTabTitle,
    formatAiTabSummary,
    validateAutoContinueStatusMessage,
  };
});
