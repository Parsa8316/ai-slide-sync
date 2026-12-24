(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.AISlideSyncAutoContinue = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DEFAULT_REMAINING_THRESHOLD = 2;
  const DEFAULT_MAX_CONSECUTIVE = 2;
  const DEFAULT_COOLDOWN_MS = 15000;
  const MAX_PAST_SLIDES_GAP = 3;

  function createPolicyState(conversationKey = "") {
    return {
      conversationKey: String(conversationKey || ""),
      inFlight: false,
      consecutiveAutoCount: 0,
      lastTriggeredMaxSlide: null,
      lastTriggeredAt: 0,
      stalledAtMaxSlide: null,
      lastManualPage: null,
    };
  }

  function resetPolicyState(state, conversationKey = "") {
    state.conversationKey = String(conversationKey || "");
    state.inFlight = false;
    state.consecutiveAutoCount = 0;
    state.lastTriggeredMaxSlide = null;
    state.lastTriggeredAt = 0;
    state.stalledAtMaxSlide = null;
    state.lastManualPage = null;
    return state;
  }

  function syncConversationKey(state, conversationKey) {
    const nextKey = String(conversationKey || "");
    if (state.conversationKey && state.conversationKey !== nextKey) {
      resetPolicyState(state, nextKey);
      return true;
    }
    state.conversationKey = nextKey;
    return false;
  }

  function recordManualPageTurn(state, filePage) {
    if (
      typeof filePage === "number" &&
      Number.isSafeInteger(filePage) &&
      filePage >= 1 &&
      state.lastManualPage !== filePage
    ) {
      state.lastManualPage = filePage;
      state.consecutiveAutoCount = 0;
    }
  }

  function evaluateAutoContinue(state, input, options = {}) {
    const remainingThreshold =
      options.remainingThreshold ?? DEFAULT_REMAINING_THRESHOLD;
    const maxConsecutive = options.maxConsecutive ?? DEFAULT_MAX_CONSECUTIVE;
    const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    const now = options.now ?? Date.now();

    if (!input || !input.autoContinue) {
      return { allow: false, reason: "disabled" };
    }
    if (state.inFlight) {
      return { allow: false, reason: "in_flight" };
    }
    if (input.isGenerating) {
      return { allow: false, reason: "ai_generating" };
    }
    if (input.usedFallback) {
      return { allow: false, reason: "fallback_container_unsafe" };
    }
    if (
      typeof input.targetNum !== "number" ||
      !Number.isSafeInteger(input.targetNum) ||
      input.targetNum < 1
    ) {
      return { allow: false, reason: "invalid_target" };
    }
    if (
      typeof input.maxSlideInLastMsg !== "number" ||
      !Number.isSafeInteger(input.maxSlideInLastMsg) ||
      input.maxSlideInLastMsg < 1
    ) {
      return { allow: false, reason: "no_slides_in_last_message" };
    }

    // If PDF has already been fully covered by the AI, do not send continue.
    if (
      input.mode !== "printed" &&
      typeof input.totalPages === "number" &&
      Number.isSafeInteger(input.totalPages) &&
      input.totalPages >= 1 &&
      input.maxSlideInLastMsg >= input.totalPages + (Number(input.offset) || 0)
    ) {
      return { allow: false, reason: "pdf_complete" };
    }

    // Must be on the last message OR just 1..3 slides past it.
    const isJustPastLastSlide =
      !input.hasMatchedEl &&
      input.targetNum > input.maxSlideInLastMsg &&
      input.targetNum - input.maxSlideInLastMsg <= MAX_PAST_SLIDES_GAP;

    if (!input.isInLastMessage && !isJustPastLastSlide) {
      return { allow: false, reason: "not_in_last_message" };
    }

    const remaining = input.maxSlideInLastMsg - input.targetNum;
    if (remaining > remainingThreshold) {
      return { allow: false, reason: "not_near_end" };
    }

    // Block if previous continue did not produce any slide number increase
    if (
      state.stalledAtMaxSlide !== null &&
      input.maxSlideInLastMsg <= state.stalledAtMaxSlide
    ) {
      return { allow: false, reason: "no_progress_since_last_continue" };
    }

    // Prevent duplicate trigger for the exact same maxSlideInLastMsg
    if (
      state.lastTriggeredMaxSlide !== null &&
      input.maxSlideInLastMsg <= state.lastTriggeredMaxSlide
    ) {
      return { allow: false, reason: "already_triggered_for_max_slide" };
    }

    // Loop cap: max N consecutive auto-continues without a manual page turn
    if (state.consecutiveAutoCount >= maxConsecutive) {
      return { allow: false, reason: "max_consecutive_reached" };
    }

    // Cooldown between consecutive triggers
    if (state.lastTriggeredAt > 0 && now - state.lastTriggeredAt < cooldownMs) {
      return {
        allow: false,
        reason: "cooldown_active",
        retryAfterMs: cooldownMs - (now - state.lastTriggeredAt),
      };
    }

    return { allow: true, reason: "ok" };
  }

  function markTriggerStarted(state, maxSlide, now = Date.now()) {
    const snapshot = {
      prevLastTriggeredMaxSlide: state.lastTriggeredMaxSlide,
      prevLastTriggeredAt: state.lastTriggeredAt,
    };
    state.inFlight = true;
    state.lastTriggeredMaxSlide = maxSlide;
    state.lastTriggeredAt = now;
    return snapshot;
  }

  function markTriggerAborted(state, snapshot = null) {
    state.inFlight = false;
    if (snapshot && typeof snapshot === "object") {
      state.lastTriggeredMaxSlide = snapshot.prevLastTriggeredMaxSlide ?? null;
      state.lastTriggeredAt = snapshot.prevLastTriggeredAt ?? 0;
    } else {
      state.lastTriggeredMaxSlide = null;
      state.lastTriggeredAt = 0;
    }
  }

  function markTriggerCompleted(state, maxSlideBefore, maxSlideAfter, now = Date.now()) {
    state.inFlight = false;
    state.consecutiveAutoCount += 1;
    state.lastTriggeredAt = now;

    const madeProgress =
      typeof maxSlideAfter === "number" &&
      Number.isSafeInteger(maxSlideAfter) &&
      maxSlideAfter > maxSlideBefore;

    if (madeProgress) {
      state.stalledAtMaxSlide = null;
    } else {
      state.stalledAtMaxSlide = maxSlideBefore;
    }

    return { madeProgress };
  }

  return {
    DEFAULT_REMAINING_THRESHOLD,
    DEFAULT_MAX_CONSECUTIVE,
    DEFAULT_COOLDOWN_MS,
    MAX_PAST_SLIDES_GAP,
    createPolicyState,
    resetPolicyState,
    syncConversationKey,
    recordManualPageTurn,
    evaluateAutoContinue,
    markTriggerStarted,
    markTriggerAborted,
    markTriggerCompleted,
  };
});
