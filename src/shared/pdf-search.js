(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.AISlideSyncPdfSearch = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DIACRITIC_OR_INVISIBLE_RE =
    /^[\u064B-\u065F\u0670\u0640\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]$/;

  function normalizeSingleChar(ch) {
    const code = ch.charCodeAt(0);
    // Persian digits ۰-۹ -> 0-9
    if (code >= 0x06f0 && code <= 0x06f9) {
      return String(code - 0x06f0);
    }
    // Arabic-Indic digits ٠-٩ -> 0-9
    if (code >= 0x0660 && code <= 0x0669) {
      return String(code - 0x0660);
    }
    // Arabic Yeh / Alef Maksura -> Persian Yeh
    if (code === 0x064a || code === 0x0649) {
      return "\u06cc";
    }
    // Arabic Kaf -> Persian Kaf
    if (code === 0x0643) {
      return "\u06a9";
    }
    // ZWNJ or any whitespace -> single space
    if (code === 0x200c || /\s/.test(ch)) {
      return " ";
    }
    // Drop diacritics, tatweel, and zero-width BiDi marks
    if (DIACRITIC_OR_INVISIBLE_RE.test(ch)) {
      return "";
    }
    return ch.toLowerCase();
  }

  function normalizeSearchQuery(query) {
    const raw = String(query || "");
    let out = "";
    let prevWasSpace = true;

    for (let i = 0; i < raw.length; i++) {
      const norm = normalizeSingleChar(raw[i]);
      if (!norm) continue;
      if (norm === " ") {
        if (!prevWasSpace) {
          out += " ";
          prevWasSpace = true;
        }
        continue;
      }
      out += norm;
      prevWasSpace = false;
    }

    return out.trim();
  }

  /**
   * Builds a normalized string over an array of span descriptors ({ str, hasEOL? })
   * along with an exact parallel map back to { spanIndex, charOffset } for every normalized char.
   */
  function buildPageSearchIndex(spans) {
    if (!Array.isArray(spans) || spans.length === 0) {
      return { normText: "", charMap: [] };
    }

    let normText = "";
    const charMap = [];
    let prevWasSpace = true;

    for (let spanIndex = 0; spanIndex < spans.length; spanIndex++) {
      const item = spans[spanIndex];
      const str = typeof item === "string" ? item : String(item?.str || "");
      const hasEOL = typeof item === "object" && Boolean(item?.hasEOL);

      for (let i = 0; i < str.length; i++) {
        const norm = normalizeSingleChar(str[i]);
        if (!norm) continue;

        if (norm === " ") {
          if (!prevWasSpace) {
            normText += " ";
            charMap.push({ spanIndex, charOffset: i, virtual: false });
            prevWasSpace = true;
          }
          continue;
        }

        for (let k = 0; k < norm.length; k++) {
          normText += norm[k];
          charMap.push({ spanIndex, charOffset: i, virtual: false });
        }
        prevWasSpace = false;
      }

      // Insert a virtual space at explicit EOL boundaries so separate lines don't fuse words
      if (hasEOL && !prevWasSpace) {
        normText += " ";
        charMap.push({ spanIndex, charOffset: str.length, virtual: true });
        prevWasSpace = true;
      }
    }

    return { normText, charMap };
  }

  /**
   * Finds all non-overlapping matches of `query` in a page's spans.
   * Each match contains exact per-span character segments:
   *   { matchIndexOnPage, segments: [{ spanIndex, start, end }] }
   */
  function findMatchesInPageSpans(spans, query, prebuiltIndex = null) {
    const normQuery = normalizeSearchQuery(query);
    if (!normQuery) return [];

    const index = prebuiltIndex || buildPageSearchIndex(spans);
    const { normText, charMap } = index;
    if (!normText || normQuery.length > normText.length) return [];

    const matches = [];
    let searchFrom = 0;

    while (searchFrom <= normText.length - normQuery.length) {
      const hitStart = normText.indexOf(normQuery, searchFrom);
      if (hitStart === -1) break;

      const hitEnd = hitStart + normQuery.length;
      const segMap = new Map();

      for (let pos = hitStart; pos < hitEnd; pos++) {
        const entry = charMap[pos];
        if (!entry || entry.virtual) continue;

        const existing = segMap.get(entry.spanIndex);
        if (!existing) {
          segMap.set(entry.spanIndex, {
            spanIndex: entry.spanIndex,
            start: entry.charOffset,
            end: entry.charOffset + 1,
          });
        } else {
          if (entry.charOffset < existing.start) {
            existing.start = entry.charOffset;
          }
          if (entry.charOffset + 1 > existing.end) {
            existing.end = entry.charOffset + 1;
          }
        }
      }

      const segments = Array.from(segMap.values()).sort(
        (a, b) => a.spanIndex - b.spanIndex
      );

      if (segments.length > 0) {
        matches.push({
          matchIndexOnPage: matches.length,
          segments,
        });
      }

      searchFrom = hitEnd;
    }

    return matches;
  }

  /**
   * Groups page matches by spanIndex so the DOM renderer can slice each span cleanly once.
   * Returns Map<spanIndex, Array<{ start, end, matchIndexOnPage, isActive }>>
   */
  function groupHighlightSegmentsBySpan(pageMatches, activeMatchIndexOnPage = -1) {
    const bySpan = new Map();
    if (!Array.isArray(pageMatches)) return bySpan;

    for (const match of pageMatches) {
      const isActive = match.matchIndexOnPage === activeMatchIndexOnPage;
      for (const seg of match.segments) {
        let list = bySpan.get(seg.spanIndex);
        if (!list) {
          list = [];
          bySpan.set(seg.spanIndex, list);
        }
        list.push({
          start: seg.start,
          end: seg.end,
          matchIndexOnPage: match.matchIndexOnPage,
          isActive,
        });
      }
    }

    for (const list of bySpan.values()) {
      list.sort((a, b) => a.start - b.start);
    }

    return bySpan;
  }

  /**
   * Picks the initial global match index when a search completes:
   * prefers the first match on or after currentPage, wrapping to index 0.
   */
  function pickInitialMatchIndex(globalMatches, currentPage) {
    if (!Array.isArray(globalMatches) || globalMatches.length === 0) return -1;
    const idx = globalMatches.findIndex((m) => m.pageNum >= currentPage);
    return idx >= 0 ? idx : 0;
  }

  function stepMatchIndex(currentIndex, totalMatches, delta) {
    if (!Number.isSafeInteger(totalMatches) || totalMatches <= 0) return -1;
    if (currentIndex < 0 || currentIndex >= totalMatches) {
      return delta >= 0 ? 0 : totalMatches - 1;
    }
    return (currentIndex + delta + totalMatches) % totalMatches;
  }

  return {
    normalizeSearchQuery,
    buildPageSearchIndex,
    findMatchesInPageSpans,
    groupHighlightSegmentsBySpan,
    pickInitialMatchIndex,
    stepMatchIndex,
  };
});
