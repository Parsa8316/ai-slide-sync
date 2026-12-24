const test = require("node:test");
const assert = require("node:assert/strict");
const R = require("../src/shared/ai-tab-ranking.js");

function entry(id, probe, active = false) {
  return { tab: { id, active }, probe: { ok: true, ...probe } };
}

test("PDF filename evidence outranks global active-tab focus", () => {
  const picked = R.pickBestProbeCandidate(
    [
      entry(10, { found: true, isInLastMessage: true, exact: true }, false),
      entry(20, { attachmentNameMatch: true, found: false }, true),
    ],
    { lastActiveAiTabId: 20 }
  );
  assert.equal(picked.tab.id, 20);
  assert.equal(picked.reason, "pdf_name_match");
});

test("latest-response exact slide match wins when no filename evidence exists", () => {
  const picked = R.pickBestProbeCandidate([
    entry(10, { found: true, isInLastMessage: false, exact: true }, true),
    entry(20, { found: true, isInLastMessage: true, exact: true }, false),
  ]);
  assert.equal(picked.tab.id, 20);
  assert.equal(picked.reason, "latest_message_slide_match");
});

test("a same-PDF binding beats coincidental slide matches in other chats", () => {
  const picked = R.pickBestProbeCandidate(
    [
      entry(10, { found: true, isInLastMessage: false, exact: false }, false),
      entry(20, { found: true, isInLastMessage: true, exact: true }, true),
    ],
    { boundTabId: 10, lastActiveAiTabId: 20 }
  );
  assert.equal(picked.tab.id, 10);
});

test("no content or filename evidence means no automatic match", () => {
  const picked = R.pickBestProbeCandidate([
    entry(10, { found: false, attachmentNameMatch: false }, true),
    entry(20, { found: false, attachmentNameMatch: false }, false),
  ]);
  assert.equal(picked, null);
});
