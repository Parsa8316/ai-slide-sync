(function (root, factory) {
  const matcher =
    typeof module === "object" && module.exports
      ? require("./text-matcher.js")
      : root && root.AISlideSyncMatcher;
  const api = factory(matcher);
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.AISlideSyncPrintedNumber = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (matcher) {
  "use strict";

  const normalizeText =
    matcher && typeof matcher.normalizeText === "function"
      ? matcher.normalizeText
      : (str) => String(str || "").trim();

  function isLikelyCalendarYear(num, currentPage) {
    const isGregorianYear = num >= 1980 && num <= 2099;
    const isShamsiYear = num >= 1370 && num <= 1450;
    if (!isGregorianYear && !isShamsiYear) return false;

    // Allow if the document really is around that page number
    if (
      typeof currentPage === "number" &&
      Number.isSafeInteger(currentPage) &&
      Math.abs(num - currentPage) <= 20
    ) {
      return false;
    }
    return true;
  }

  function parseSlideNumberToken(rawStr) {
    const text = normalizeText(rawStr);
    if (!text || text.length > 40) return null;

    // Format 1: "12 / 45", "12/45", "12 of 45", "12 از 45"
    let m = text.match(
      /^(?:(?:slide|page|اسلاید|صفحه)\s*[:：#\-–—]?\s*)?(\d{1,4})\s*(?:\/|of|از)\s*(\d{1,4})$/i
    );
    if (m) {
      const num = Number.parseInt(m[1], 10);
      const denom = Number.parseInt(m[2], 10);
      if (num >= 1 && denom >= num && denom <= 10000) {
        return { num, formatConfidence: 40 };
      }
    }

    // Format 2: Explicit label "Slide 12", "Page 12", "اسلاید ۱۲", "صفحه ۱۲"
    m = text.match(/^(?:slide|page|اسلاید|صفحه)\s*(?:شماره\s*)?[:：#\-–—]?\s*(\d{1,4})$/i);
    if (m) {
      const num = Number.parseInt(m[1], 10);
      if (num >= 1 && num <= 9999) {
        return { num, formatConfidence: 35 };
      }
    }

    // Format 3: Decorated standalone number "- 12 -", "[12]", "(12)"
    m = text.match(/^[\-–—\[\(]?\s*(\d{1,4})\s*[\-–—\]\)]?$/);
    if (m) {
      const num = Number.parseInt(m[1], 10);
      if (num >= 1 && num <= 9999) {
        return { num, formatConfidence: 20 };
      }
    }

    return null;
  }

  /**
   * Pure extractor over viewport-mapped PDF text items:
   * items: Array<{ str: string, vx: number, vy: number }>
   */
  function extractPrintedSlideNumberFromItems(
    items,
    viewportWidth,
    viewportHeight,
    currentPage = null
  ) {
    if (
      !Array.isArray(items) ||
      items.length === 0 ||
      !Number.isFinite(viewportWidth) ||
      !Number.isFinite(viewportHeight) ||
      viewportWidth <= 0 ||
      viewportHeight <= 0
    ) {
      return null;
    }

    const candidates = [];

    for (const item of items) {
      if (!item || typeof item.str !== "string") continue;
      const vx = item.vx;
      const vy = item.vy;
      if (!Number.isFinite(vx) || !Number.isFinite(vy)) continue;

      const inBottomBand = vy >= viewportHeight * 0.8 && vy <= viewportHeight * 1.02;
      const inTopBand = vy >= -viewportHeight * 0.02 && vy <= viewportHeight * 0.14;
      if (!inBottomBand && !inTopBand) continue;

      const parsed = parseSlideNumberToken(item.str);
      if (!parsed) continue;
      if (isLikelyCalendarYear(parsed.num, currentPage)) continue;

      // Normalized horizontal distance from nearest edge (corners score highest)
      const normX = Math.max(0, Math.min(1, vx / viewportWidth));
      const edgeAffinity = Math.abs(normX - 0.5) * 2; // 0 at center, 1 at left/right edge

      let score = parsed.formatConfidence;
      // Prefer bottom band over top band
      score += inBottomBand ? 30 : 12;
      // Prefer corners (both left for RTL and right for LTR) and slightly prefer bottom edges
      score += edgeAffinity * 18;
      if (inBottomBand) {
        score += ((vy - viewportHeight * 0.8) / (viewportHeight * 0.2)) * 10;
      }

      // If currentPage is known, strongly prefer plausible slide numbers near currentPage
      if (typeof currentPage === "number" && Number.isSafeInteger(currentPage) && currentPage >= 1) {
        const dist = Math.abs(parsed.num - currentPage);
        if (dist <= 5) score += 25 - dist * 2;
        else if (dist <= 20) score += 10;
        else if (dist > 200) score -= 20;
      }

      candidates.push({ num: parsed.num, score });
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].num;
  }

  return {
    isLikelyCalendarYear,
    parseSlideNumberToken,
    extractPrintedSlideNumberFromItems,
  };
});
