(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.AISlideSyncMatcher = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const MIN_SLIDE_NUM = 1;
  const MAX_SLIDE_NUM = 100000;
  const MAX_RANGE_SPAN = 25;

  function toSafeSlideNum(num) {
    if (
      typeof num !== "number" ||
      !Number.isSafeInteger(num) ||
      num < MIN_SLIDE_NUM ||
      num > MAX_SLIDE_NUM
    ) {
      return null;
    }
    return num;
  }

  function normalizeText(str) {
    return String(str || "")
      // Convert Persian digits (۰-۹) to ASCII
      .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
      // Convert Arabic-Indic digits (٠-٩) to ASCII
      .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
      // Normalize Arabic Yeh / Alef Maksura -> Persian Yeh
      .replace(/[\u064A\u0649]/g, "\u06CC")
      // Normalize Arabic Kaf -> Persian Kaf
      .replace(/\u0643/g, "\u06A9")
      // Strip Arabic diacritics and Tatweel (Kashida)
      .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
      // Strip zero-width & BiDi directional control characters (except ZWNJ handled next)
      .replace(/[\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "")
      // Replace ZWNJ with a regular space so "اسلاید‌۵" tokenizes cleanly
      .replace(/\u200C/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  // Leading prefix allowed before slide keyword: symbols/emojis/bullets plus optional list numbering ("1.", "1)", "1-")
  const LEADING_DECOR = "^[^\\w\\d\\u0600-\\u06FF]*(?:\\d{1,4}\\s*[.)\\-–—]\\s*)?";
  const SLIDE_KEYWORD = "(?:اسلاید(?:های)?|صفحه(?:های)?|slides?)";
  const NUMBER_SEP = "\\s*(?:شماره\\s*)?[:：#\\-–—]?\\s*";
  const NUM_BOUNDARY = "(?![\\d]|\\.\\d)";

  function makeSlidePrefixRegex(num) {
    const safe = toSafeSlideNum(num);
    if (safe === null) return null;
    return new RegExp(
      `${LEADING_DECOR}${SLIDE_KEYWORD}${NUMBER_SEP}${safe}${NUM_BOUNDARY}`,
      "i"
    );
  }

  function makeInFileRegex(num) {
    const safe = toSafeSlideNum(num);
    if (safe === null) return null;
    return new RegExp(
      `(?:شماره\\s*)?(?:اسلاید|صفحه)\\s*در\\s*فایل\\s*[:：\\-–—]?\\s*${safe}${NUM_BOUNDARY}`,
      "i"
    );
  }

  const LEADING_RANGE_REGEX = new RegExp(
    `${LEADING_DECOR}${SLIDE_KEYWORD}${NUMBER_SEP}(\\d{1,5})\\s*(?:تا|الی|to|[\\-–—])\\s*(\\d{1,5})${NUM_BOUNDARY}`,
    "i"
  );

  const LEADING_SINGLE_REGEX = new RegExp(
    `${LEADING_DECOR}${SLIDE_KEYWORD}${NUMBER_SEP}(\\d{1,5})${NUM_BOUNDARY}`,
    "i"
  );

  const IN_FILE_EXTRACT_REGEX =
    /(?:شماره\s*)?(?:اسلاید|صفحه)\s*در\s*فایل\s*[:：\-–—]?\s*(\d{1,5})(?![\d]|\.\d)/i;

  function extractLeadingSlideRange(rawText) {
    const sample = normalizeText(rawText).slice(0, 160);
    if (!sample) return null;

    const rangeMatch = sample.match(LEADING_RANGE_REGEX);
    if (rangeMatch) {
      const start = Number.parseInt(rangeMatch[1], 10);
      const end = Number.parseInt(rangeMatch[2], 10);
      if (
        toSafeSlideNum(start) !== null &&
        toSafeSlideNum(end) !== null &&
        end >= start &&
        end - start <= MAX_RANGE_SPAN
      ) {
        return { start, end, isRange: end > start };
      }
    }

    const singleMatch = sample.match(LEADING_SINGLE_REGEX);
    if (singleMatch) {
      const num = Number.parseInt(singleMatch[1], 10);
      if (toSafeSlideNum(num) !== null) {
        return { start: num, end: num, isRange: false };
      }
    }

    return null;
  }

  function extractLeadingSlideNum(rawText) {
    const range = extractLeadingSlideRange(rawText);
    return range ? range.start : null;
  }

  function extractInFileSlideNum(rawText) {
    const text = normalizeText(rawText);
    if (!text || text.length > 350) return null;
    const match = text.match(IN_FILE_EXTRACT_REGEX);
    if (!match) return null;
    const num = Number.parseInt(match[1], 10);
    return toSafeSlideNum(num);
  }

  function extractMaxSlideNumByMode(rawText, mode) {
    if (mode === "in_file") {
      return extractInFileSlideNum(rawText);
    }
    if (mode === "printed") {
      const inFile = extractInFileSlideNum(rawText);
      if (inFile !== null) return inFile;
      const range = extractLeadingSlideRange(rawText);
      return range ? range.end : null;
    }
    const range = extractLeadingSlideRange(rawText);
    return range ? range.end : null;
  }

  function matchSlidePrefix(rawText, targetNum) {
    const safe = toSafeSlideNum(targetNum);
    if (safe === null) return { matched: false, exact: false };

    const sample = normalizeText(rawText).slice(0, 160);
    if (!sample) return { matched: false, exact: false };

    const range = extractLeadingSlideRange(sample);
    if (range) {
      if (!range.isRange && range.start === safe) {
        return { matched: true, exact: true };
      }
      if (range.isRange && safe >= range.start && safe <= range.end) {
        return { matched: true, exact: false };
      }
    }

    const regex = makeSlidePrefixRegex(safe);
    if (regex && regex.test(sample)) {
      return { matched: true, exact: true };
    }

    return { matched: false, exact: false };
  }

  function matchInFileLabel(rawText, targetNum) {
    const safe = toSafeSlideNum(targetNum);
    if (safe === null) return false;
    const text = normalizeText(rawText);
    if (!text || text.length > 350) return false;
    const regex = makeInFileRegex(safe);
    return Boolean(regex && regex.test(text));
  }

  /**
   * Selects the best candidate from an ordered array of match objects:
   * [{ item, text, exact?: boolean }]
   */
  function pickBestCandidate(matches, targetNum, options = {}) {
    if (!Array.isArray(matches) || matches.length === 0) return null;
    if (matches.length === 1) return matches[0].item;

    const { printedPage = null, preferLatest = true } = options;
    const printedRegex =
      printedPage !== null ? makeInFileRegex(printedPage) : null;

    let bestIndex = 0;
    let bestScore = -Infinity;

    for (let i = 0; i < matches.length; i++) {
      const entry = matches[i];
      const normalized = normalizeText(entry.text);
      let score = 0;

      // Exact single-slide heading beats range heading ("اسلاید 5 تا 7")
      if (entry.exact !== false) {
        score += 1000;
      }

      // Bonus if printed page is explicitly corroborated in text
      if (printedRegex && printedRegex.test(normalized)) {
        score += 500;
      }

      // Closeness to targetNum when a leading slide number exists
      if (toSafeSlideNum(targetNum) !== null) {
        const range = extractLeadingSlideRange(normalized);
        if (range) {
          const dist =
            targetNum >= range.start && targetNum <= range.end
              ? 0
              : Math.min(
                  Math.abs(range.start - targetNum),
                  Math.abs(range.end - targetNum)
                );
          score += Math.max(0, 200 - dist * 10);
        }
      }

      // Tie-breaker: prefer later (more recent) messages in chat
      if (preferLatest) {
        score += i * 0.01;
      } else {
        score -= i * 0.01;
      }

      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }

    return matches[bestIndex].item;
  }

  return {
    MIN_SLIDE_NUM,
    MAX_SLIDE_NUM,
    MAX_RANGE_SPAN,
    toSafeSlideNum,
    normalizeText,
    makeSlidePrefixRegex,
    makeInFileRegex,
    extractLeadingSlideRange,
    extractLeadingSlideNum,
    extractInFileSlideNum,
    extractMaxSlideNumByMode,
    matchSlidePrefix,
    matchInFileLabel,
    pickBestCandidate,
  };
});
