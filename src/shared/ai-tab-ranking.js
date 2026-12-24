(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.AISlideSyncAiTabRanking = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function scoreProbeCandidate(candidate, context = {}) {
    const tab = candidate?.tab || {};
    const probe = candidate?.probe || {};
    let score = 0;

    // The strongest signal: this exact PDF filename is visible in a user
    // message or an attachment card in this AI conversation.
    if (probe.attachmentNameMatch === true) score += 10000;

    // A trusted slide heading matching the current PDF page is strong evidence.
    if (probe.found === true) score += 1000;
    if (probe.isInLastMessage === true) score += 500;
    if (probe.exact === true) score += 150;

    // Generation is supporting evidence only; it must never outrank a PDF match.
    if (probe.isGenerating === true) score += 40;

    // Stable tie-breakers. The viewer's prior binding beats global focus.
    if (typeof context.boundTabId === "number" && tab.id === context.boundTabId) {
      score += 2000;
    }
    if (
      typeof context.lastActiveAiTabId === "number" &&
      tab.id === context.lastActiveAiTabId
    ) {
      score += 20;
    }
    if (tab.active === true) score += 10;
    return score;
  }

  function pickBestProbeCandidate(candidates, context = {}) {
    if (!Array.isArray(candidates)) return null;

    const eligible = candidates
      .filter((entry) => {
        const probe = entry?.probe;
        return (
          entry?.tab &&
          probe &&
          probe.ok === true &&
          (probe.attachmentNameMatch === true || probe.found === true)
        );
      })
      .map((entry) => ({
        ...entry,
        score: scoreProbeCandidate(entry, context),
      }));

    if (eligible.length === 0) return null;

    eligible.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return Number(a.tab.id) - Number(b.tab.id);
    });

    const best = eligible[0];
    const probe = best.probe;
    const reason =
      probe.attachmentNameMatch && probe.found
        ? "pdf_name_and_slide_match"
        : probe.attachmentNameMatch
          ? "pdf_name_match"
          : probe.isInLastMessage
            ? "latest_message_slide_match"
            : "slide_match";

    return { ...best, reason };
  }

  return { scoreProbeCandidate, pickBestProbeCandidate };
});
