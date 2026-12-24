const test = require("node:test");
const assert = require("node:assert/strict");

const M = require("../src/shared/text-matcher.js");

test("normalizeText handles Persian/Arabic digits, Arabic Yeh/Kaf, diacritics, ZWNJ, and BiDi controls", () => {
  assert.equal(M.normalizeText("اسلايد ۱۲: معرفي كلاس"), "اسلاید 12: معرفی کلاس");
  assert.equal(M.normalizeText("صفحه\u200C١٥ — نِکات\u0640مهم"), "صفحه 15 — نکاتمهم");
  assert.equal(M.normalizeText("\u200Fاسلاید\u200B ۳\u200E"), "اسلاید 3");
  assert.equal(M.normalizeText("فايل در دسترس"), "فایل در دسترس");
});

test("matchSlidePrefix matches Persian, Arabic-variant, English, numbered-list, and range headings", () => {
  // Standard Persian & Arabic-variant Yeh
  assert.deepEqual(M.matchSlidePrefix("اسلاید ۱۲: مقدمه", 12), {
    matched: true,
    exact: true,
  });
  assert.deepEqual(M.matchSlidePrefix("اسلايد ۵ - معماری سیستم", 5), {
    matched: true,
    exact: true,
  });
  assert.deepEqual(M.matchSlidePrefix("📌 صفحه شماره 7: جمع‌بندی", 7), {
    matched: true,
    exact: true,
  });
  assert.deepEqual(M.matchSlidePrefix("Slide #4: Architecture", 4), {
    matched: true,
    exact: true,
  });

  // Numbered list prefix before heading
  assert.deepEqual(M.matchSlidePrefix("۱. اسلاید 1: عنوان", 1), {
    matched: true,
    exact: true,
  });
  assert.deepEqual(M.matchSlidePrefix("2) Slide 8: Overview", 8), {
    matched: true,
    exact: true,
  });

  // Trailing dot followed by space is allowed (not a decimal)
  assert.deepEqual(M.matchSlidePrefix("اسلاید 5. عنوان فصل", 5), {
    matched: true,
    exact: true,
  });

  // Decimal/subsection MUST NOT falsely match integer slide number
  assert.deepEqual(M.matchSlidePrefix("اسلاید 5.2: زیربخش", 5), {
    matched: false,
    exact: false,
  });
  assert.deepEqual(M.matchSlidePrefix("اسلاید 50: بخش آخر", 5), {
    matched: false,
    exact: false,
  });

  // Range headings
  assert.deepEqual(M.matchSlidePrefix("اسلاید ۵ تا ۷: جمع‌بندی", 6), {
    matched: true,
    exact: false,
  });
  assert.deepEqual(M.matchSlidePrefix("اسلایدهای 10-12: تمرین", 12), {
    matched: true,
    exact: false,
  });
  assert.deepEqual(M.matchSlidePrefix("Slides 3–5: Summary", 4), {
    matched: true,
    exact: false,
  });
  assert.deepEqual(M.matchSlidePrefix("اسلاید ۵ تا ۷: جمع‌بندی", 8), {
    matched: false,
    exact: false,
  });

  // Year after dash should NOT be treated as a giant slide range
  assert.deepEqual(M.matchSlidePrefix("Slide 5 - 2025 Annual Report", 500), {
    matched: false,
    exact: false,
  });
  assert.deepEqual(M.matchSlidePrefix("Slide 5 - 2025 Annual Report", 5), {
    matched: true,
    exact: true,
  });
});

test("makeSlidePrefixRegex and makeInFileRegex safely reject non-integer/injection inputs", () => {
  assert.equal(M.makeSlidePrefixRegex("5.*"), null);
  assert.equal(M.makeSlidePrefixRegex(-1), null);
  assert.equal(M.makeSlidePrefixRegex(0), null);
  assert.equal(M.makeInFileRegex("(a+)+$"), null);
});

test("matchInFileLabel and extractInFileSlideNum handle Persian and Arabic Yeh variants", () => {
  assert.equal(M.matchInFileLabel("اسلاید ۱۰ (صفحه در فایل: ۱۲)", 12), true);
  assert.equal(M.matchInFileLabel("اسلايد ۱۰ (صفحه در فايل: ۱۲)", 12), true);
  assert.equal(M.matchInFileLabel("شماره اسلاید در فایل — 8", 8), true);
  assert.equal(M.matchInFileLabel("شماره اسلاید در فایل: 80", 8), false);
  assert.equal(M.extractInFileSlideNum("صفحه در فايل: ۱۴"), 14);
});

test("extractMaxSlideNumByMode returns upper bound of range headings", () => {
  assert.equal(M.extractMaxSlideNumByMode("اسلاید ۸ تا ۱۰: نکات", "slide_prefix"), 10);
  assert.equal(M.extractMaxSlideNumByMode("اسلايد ۴: شروع", "slide_prefix"), 4);
  assert.equal(M.extractMaxSlideNumByMode("اسلاید ۵ (صفحه در فایل: ۹)", "in_file"), 9);
  assert.equal(M.extractMaxSlideNumByMode("اسلاید ۵ (صفحه در فایل: ۹)", "printed"), 9);
});

test("pickBestCandidate prefers exact over range, printed match, and latest message on ties", () => {
  const best1 = M.pickBestCandidate(
    [
      { item: "range", text: "اسلاید 5 تا 7", exact: false },
      { item: "exact", text: "اسلاید 6: جزئیات", exact: true },
    ],
    6
  );
  assert.equal(best1, "exact");

  // Prefer latest regenerated response over earlier TOC/old message
  const best2 = M.pickBestCandidate(
    [
      { item: "old", text: "اسلاید 4: توضیح قدیمی", exact: true },
      { item: "new", text: "اسلاید 4: توضیح جدید", exact: true },
    ],
    4,
    { preferLatest: true }
  );
  assert.equal(best2, "new");

  // Printed page corroboration wins
  const best3 = M.pickBestCandidate(
    [
      { item: "first", text: "اسلاید 4 (صفحه در فایل: 3)", exact: true },
      { item: "second", text: "اسلاید 4 (صفحه در فایل: 6)", exact: true },
    ],
    4,
    { printedPage: 3 }
  );
  assert.equal(best3, "first");
});
