const test = require("node:test");
const assert = require("node:assert/strict");

const SA = require("../src/shared/slide-actions.js");

test("validateContinuePrompt enforces non-empty and max length with safe default fallback", () => {
  const valid = SA.validateContinuePrompt("  لطفاً ادامه اسلایدها را بگو  ");
  assert.equal(valid.ok, true);
  assert.equal(valid.value, "لطفاً ادامه اسلایدها را بگو");

  const empty = SA.validateContinuePrompt("   \n\t  ");
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, "empty_prompt");
  assert.equal(SA.resolveContinuePrompt("   "), SA.DEFAULT_CONTINUE_PROMPT);

  const tooLong = SA.validateContinuePrompt("الف".repeat(300));
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.reason, "too_long");
  assert.equal(tooLong.value.length, SA.MAX_CONTINUE_PROMPT_LEN);
  assert.equal(SA.resolveContinuePrompt("الف".repeat(300)), SA.DEFAULT_CONTINUE_PROMPT);
});

test("validateAiJumpMessage strictly validates slide numbers and sanitizes preview", () => {
  const ok = SA.validateAiJumpMessage({
    slideNum: 12,
    inFileSlideNum: 14,
    headingPreview: "  اسلاید ۱۲:   معماری   ",
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.data, {
    slideNum: 12,
    inFileSlideNum: 14,
    headingPreview: "اسلاید ۱۲: معماری",
  });

  assert.equal(SA.validateAiJumpMessage({ slideNum: 0 }).ok, false);
  assert.equal(SA.validateAiJumpMessage({ slideNum: -5 }).ok, false);
  assert.equal(SA.validateAiJumpMessage({ slideNum: "12" }).ok, false);
  assert.equal(
    SA.validateAiJumpMessage({ slideNum: 5, inFileSlideNum: -1 }).ok,
    false
  );
});

test("resolvePdfPageFromAiJump reverse-maps slide_prefix with offset and clamping", () => {
  // Forward was filePage(10) + offset(-2) = slide 8 -> reverse: 8 - (-2) = 10
  const r1 = SA.resolvePdfPageFromAiJump({
    slideNum: 8,
    mode: "slide_prefix",
    offset: -2,
    totalPages: 25,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.filePage, 10);
  assert.equal(r1.clamped, false);

  // Clamp below 1
  const low = SA.resolvePdfPageFromAiJump({
    slideNum: 2,
    mode: "slide_prefix",
    offset: 5,
    totalPages: 20,
  });
  assert.equal(low.ok, true);
  assert.equal(low.filePage, 1);
  assert.equal(low.clamped, true);

  // Clamp above totalPages
  const high = SA.resolvePdfPageFromAiJump({
    slideNum: 50,
    mode: "slide_prefix",
    offset: 0,
    totalPages: 20,
  });
  assert.equal(high.ok, true);
  assert.equal(high.filePage, 20);
  assert.equal(high.clamped, true);
});

test("resolvePdfPageFromAiJump maps printed slide numbers via printedToFileMap and falls back cleanly", () => {
  const printedToFileMap = new Map([
    [1, 3],
    [2, 4],
    [10, 12],
  ]);

  const exact = SA.resolvePdfPageFromAiJump({
    slideNum: 10,
    mode: "printed",
    offset: 0,
    totalPages: 30,
    printedToFileMap,
  });
  assert.equal(exact.ok, true);
  assert.equal(exact.filePage, 12);
  assert.equal(exact.matchedBy, "printed_map");

  // Not in printed map, but heading had explicit in-file slide number
  const inFileFallback = SA.resolvePdfPageFromAiJump({
    slideNum: 99,
    inFileSlideNum: 18,
    mode: "printed",
    offset: 0,
    totalPages: 30,
    printedToFileMap,
  });
  assert.equal(inFileFallback.ok, true);
  assert.equal(inFileFallback.filePage, 18);
  assert.equal(inFileFallback.matchedBy, "in_file_fallback");

  // Not in map and no inFileSlideNum -> offset fallback with clamp
  const offsetFallback = SA.resolvePdfPageFromAiJump({
    slideNum: 15,
    mode: "printed",
    offset: -2,
    totalPages: 30,
    printedToFileMap,
  });
  assert.equal(offsetFallback.ok, true);
  assert.equal(offsetFallback.filePage, 17);
  assert.equal(offsetFallback.matchedBy, "offset_fallback");
});

test("formatSlideTextPrompt builds clean preset prompts and handles empty/long text", () => {
  const simple = SA.formatSlideTextPrompt({
    presetId: "explain_simple",
    filePage: 7,
    printedPage: 5,
    slideText: "  TCP Congestion Control\n\n\nSlow Start  ",
  });
  assert.equal(simple.ok, true);
  assert.equal(simple.truncated, false);
  assert.match(simple.text, /اسلاید 5 \(صفحه 7 در فایل PDF\)/);
  assert.match(simple.text, /TCP Congestion Control/);

  const empty = SA.formatSlideTextPrompt({
    presetId: "exam_questions",
    filePage: 1,
    slideText: "   ",
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, "empty_slide_text");

  const huge = SA.formatSlideTextPrompt({
    presetId: "summarize_translate",
    filePage: 3,
    slideText: "a".repeat(SA.MAX_SLIDE_TEXT_LEN + 500),
  });
  assert.equal(huge.ok, true);
  assert.equal(huge.truncated, true);
});

test("getStarterPrompt provides Persian and English standard sync prompts", () => {
  assert.match(SA.getStarterPrompt("fa"), /اسلاید ۱:/);
  assert.match(SA.getStarterPrompt("en"), /Slide 1:/);
});

test("validateSendSlideMessage enforces text/image formats, size caps, and defaults autoSend to false", () => {
  const textOk = SA.validateSendSlideMessage({
    kind: "text",
    text: "این اسلاید را توضیح بده",
  });
  assert.equal(textOk.ok, true);
  assert.equal(textOk.data.autoSend, false);

  const imgOk = SA.validateSendSlideMessage({
    kind: "image",
    dataUrl: "data:image/png;base64,iVBORw0KGgo=",
    fileName: "slide-4.png",
    autoSend: false,
  });
  assert.equal(imgOk.ok, true);
  assert.equal(imgOk.data.fileName, "slide-4.png");

  // Reject SVG / HTML / JS data URLs and oversized payloads
  assert.equal(
    SA.validateSendSlideMessage({
      kind: "image",
      dataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    }).ok,
    false
  );
  assert.equal(
    SA.validateSendSlideMessage({
      kind: "image",
      dataUrl: "data:image/png;base64," + "A".repeat(SA.MAX_IMAGE_DATA_URL_LEN),
    }).ok,
    false
  );
  assert.equal(
    SA.validateSendSlideMessage({ kind: "text", text: "   " }).ok,
    false
  );
  assert.equal(
    SA.validateSendSlideMessage({ kind: "script", text: "x" }).ok,
    false
  );
});

test("normalizeSlidePrompts preserves edits, supplies missing defaults, and keeps personal prompts", () => {
  const defaults = SA.createDefaultSlidePrompts();
  const raw = [
    { ...defaults[0], label: "عنوان ویرایش‌شده", prompt: "دستور جدید {{slide_text}}" },
    { id: "custom-demo", label: "پرامپت شخصی", prompt: "این متن را بررسی کن" },
  ];
  const normalized = SA.normalizeSlidePrompts(raw);

  assert.equal(normalized.length, 4);
  assert.equal(normalized[0].label, "عنوان ویرایش‌شده");
  assert.equal(normalized[0].prompt, "دستور جدید {{slide_text}}");
  assert.equal(normalized[1].id, defaults[1].id);
  assert.equal(normalized[3].id, "custom-demo");
  assert.equal(normalized[3].builtIn, false);
});

test("resetBuiltInSlidePrompts restores built-ins without deleting personal prompts", () => {
  const defaults = SA.createDefaultSlidePrompts();
  const edited = SA.normalizeSlidePrompts([
    { ...defaults[0], label: "تغییر کرده", prompt: "متن تغییر کرده" },
    { id: "custom-keep", label: "شخصی", prompt: "دستور شخصی" },
  ]);
  const restored = SA.resetBuiltInSlidePrompts(edited);

  assert.equal(restored[0].label, defaults[0].label);
  assert.equal(restored[0].prompt, defaults[0].prompt);
  assert.equal(restored.some((item) => item.id === "custom-keep"), true);
});

test("formatSlidePrompt supports placeholders and appends slide text when placeholder is absent", () => {
  const withPlaceholder = SA.formatSlidePrompt({
    prompt: "اسلاید {{page}} را توضیح بده:\\n{{slide_text}}",
    filePage: 4,
    printedPage: 2,
    slideText: "متن آزمایشی",
  });
  assert.equal(withPlaceholder.ok, true);
  assert.match(withPlaceholder.text, /اسلاید ۲ را توضیح بده/);
  assert.match(withPlaceholder.text, /متن آزمایشی/);
  assert.equal((withPlaceholder.text.match(/متن آزمایشی/g) || []).length, 1);

  const withoutPlaceholder = SA.formatSlidePrompt({
    prompt: "این اسلاید را ساده توضیح بده.",
    filePage: 4,
    printedPage: null,
    slideText: "متن دوم",
  });
  assert.equal(withoutPlaceholder.ok, true);
  assert.match(withoutPlaceholder.text, /\[اسلاید ۴\]/);
  assert.match(withoutPlaceholder.text, /متن دوم/);
});

