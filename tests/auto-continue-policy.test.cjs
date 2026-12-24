const test = require("node:test");
const assert = require("node:assert/strict");

const AC = require("../src/shared/auto-continue-policy.js");

function baseInput(overrides = {}) {
  return {
    autoContinue: true,
    isGenerating: false,
    usedFallback: false,
    targetNum: 9,
    maxSlideInLastMsg: 10,
    totalPages: 30,
    offset: 0,
    mode: "slide_prefix",
    hasMatchedEl: true,
    isInLastMessage: true,
    ...overrides,
  };
}

test("evaluateAutoContinue blocks when usedFallback is true", () => {
  const state = AC.createPolicyState("https://chatgpt.com/c/1");
  const decision = AC.evaluateAutoContinue(
    state,
    baseInput({ usedFallback: true }),
    { now: 100000 }
  );
  assert.equal(decision.allow, false);
  assert.equal(decision.reason, "fallback_container_unsafe");
});

test("evaluateAutoContinue enforces max 2 consecutive runs without manual page turn and resets on manual turn", () => {
  const state = AC.createPolicyState("https://chatgpt.com/c/1");
  const cooldown = 15000;

  // Run 1: maxSlide = 10 -> progresses to 13
  assert.equal(
    AC.evaluateAutoContinue(state, baseInput({ targetNum: 9, maxSlideInLastMsg: 10 }), {
      now: 100000,
      cooldownMs: cooldown,
    }).allow,
    true
  );
  AC.markTriggerStarted(state, 10, 100000);
  const res1 = AC.markTriggerCompleted(state, 10, 13, 105000);
  assert.equal(res1.madeProgress, true);
  assert.equal(state.consecutiveAutoCount, 1);

  // During cooldown -> blocked
  const duringCooldown = AC.evaluateAutoContinue(
    state,
    baseInput({ targetNum: 12, maxSlideInLastMsg: 13 }),
    { now: 110000, cooldownMs: cooldown }
  );
  assert.equal(duringCooldown.allow, false);
  assert.equal(duringCooldown.reason, "cooldown_active");

  // Run 2 after cooldown: maxSlide = 13 -> progresses to 16
  assert.equal(
    AC.evaluateAutoContinue(state, baseInput({ targetNum: 12, maxSlideInLastMsg: 13 }), {
      now: 125000,
      cooldownMs: cooldown,
    }).allow,
    true
  );
  AC.markTriggerStarted(state, 13, 125000);
  AC.markTriggerCompleted(state, 13, 16, 130000);
  assert.equal(state.consecutiveAutoCount, 2);

  // Run 3 without manual page turn -> BLOCKED by max consecutive cap (2)
  const run3 = AC.evaluateAutoContinue(
    state,
    baseInput({ targetNum: 15, maxSlideInLastMsg: 16 }),
    { now: 200000, cooldownMs: cooldown }
  );
  assert.equal(run3.allow, false);
  assert.equal(run3.reason, "max_consecutive_reached");

  // User manually turns to page 15 -> counter resets, allowed again!
  AC.recordManualPageTurn(state, 15);
  assert.equal(state.consecutiveAutoCount, 0);
  assert.equal(
    AC.evaluateAutoContinue(state, baseInput({ targetNum: 15, maxSlideInLastMsg: 16 }), {
      now: 200000,
      cooldownMs: cooldown,
    }).allow,
    true
  );
});

test("evaluateAutoContinue blocks further triggers if maxSlide did not actually increase", () => {
  const state = AC.createPolicyState("https://claude.ai/chat/1");

  AC.markTriggerStarted(state, 10, 100000);
  const res = AC.markTriggerCompleted(state, 10, 10, 105000);
  assert.equal(res.madeProgress, false);

  // Even after cooldown and manual page turn, still stalled at 10 -> blocked
  AC.recordManualPageTurn(state, 10);
  const blocked = AC.evaluateAutoContinue(
    state,
    baseInput({ targetNum: 10, maxSlideInLastMsg: 10 }),
    { now: 200000 }
  );
  assert.equal(blocked.allow, false);
  assert.equal(blocked.reason, "no_progress_since_last_continue");

  // Once AI actually advances to 14 -> unblocked
  const unblocked = AC.evaluateAutoContinue(
    state,
    baseInput({ targetNum: 13, maxSlideInLastMsg: 14 }),
    { now: 200000 }
  );
  assert.equal(unblocked.allow, true);
});

test("syncConversationKey resets policy state on SPA conversation change", () => {
  const state = AC.createPolicyState("https://gemini.google.com/app/chat-a");
  AC.markTriggerStarted(state, 15, 100000);
  AC.markTriggerCompleted(state, 15, 15, 105000);

  const changed = AC.syncConversationKey(state, "https://gemini.google.com/app/chat-b");
  assert.equal(changed, true);
  assert.equal(state.lastTriggeredMaxSlide, null);
  assert.equal(state.stalledAtMaxSlide, null);
  assert.equal(state.consecutiveAutoCount, 0);
});

test("markTriggerAborted restores prior completed trigger state cleanly", () => {
  const state = AC.createPolicyState("https://chatgpt.com/c/1");
  AC.markTriggerStarted(state, 10, 100000);
  AC.markTriggerCompleted(state, 10, 15, 105000);

  const snap = AC.markTriggerStarted(state, 15, 130000);
  AC.markTriggerAborted(state, snap);
  assert.equal(state.inFlight, false);
  assert.equal(state.lastTriggeredMaxSlide, 10);
  assert.equal(state.lastTriggeredAt, 105000);
});
