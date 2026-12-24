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
    root.AISlideSyncSlideActions = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (V) {
  "use strict";

  const DEFAULT_CONTINUE_PROMPT = "ادامه بده";
  const MAX_CONTINUE_PROMPT_LEN = 240;
  const MAX_SLIDE_TEXT_LEN = 8000;
  const MAX_SEND_TEXT_LEN = 12000;
  const MAX_IMAGE_DATA_URL_LEN = 4 * 1024 * 1024; // ~3MB binary image safety cap

  const ALLOWED_IMAGE_PREFIX_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
  const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]{1,80}\.(png|jpe?g|webp)$/i;

  const SLIDE_TEXT_PRESETS = Object.freeze({
    explain_simple: {
      id: "explain_simple",
      label: "توضیح ساده‌تر",
      instruction:
        "محتوای این اسلاید را به زبان فارسی ساده، روان و همراه با یک مثال ملموس توضیح بده:",
    },
    summarize_translate: {
      id: "summarize_translate",
      label: "خلاصه و ترجمه",
      instruction:
        "محتوای این اسلاید را به فارسی روان ترجمه و در چند نکته کلیدی و کوتاه خلاصه کن:",
    },
    exam_questions: {
      id: "exam_questions",
      label: "طرح سوال امتحانی",
      instruction:
        "بر اساس محتوای این اسلاید، ۳ سوال مفهومی و امتحانی به فارسی همراه با پاسخ کوتاه و دقیق طرح کن:",
    },
  });

  const STARTER_PROMPTS = Object.freeze({
    fa: [
      "این فایل PDF را به‌صورت کامل، اسلاید به اسلاید و به زبان فارسی ترجمه کن و توضیح بده.",
      "",
      "قوانین ضروری:",
      "1. تمام اسلایدها را به ترتیب بررسی کن و هیچ اسلایدی را حذف نکن.",
      "2. ابتدای توضیح هر اسلاید، یک تیتر مستقل با قالب دقیق زیر بنویس:",
      "   اسلاید ۱: عنوان اسلاید",
      "3. شماره تیتر باید با شماره صفحه همان اسلاید در فایل PDF مطابقت داشته باشد.",
      "4. تیتر هر اسلاید را در خطی جداگانه قرار بده و چند اسلاید را زیر یک تیتر ادغام نکن.",
      "5. اگر شماره یا محتوای اسلایدی خوانا نیست، صریحاً اعلام کن و حدس نزن.",
    ].join("\n"),
    en: [
      "Please translate and explain this PDF file completely, slide by slide.",
      "",
      "Essential formatting rules:",
      "1. Cover every slide in order without skipping any slide.",
      "2. Start each slide explanation with a standalone heading in this exact format:",
      "   Slide 1: Slide Title",
      "3. The slide number must match the PDF page number.",
      "4. Keep each heading on its own line and do not merge multiple slides under one heading.",
      "5. If any slide content is unreadable, state it explicitly instead of guessing.",
    ].join("\n"),
  });

  function clampInt(value, min, max) {
    return Math.min(Math.max(Math.trunc(value), min), max);
  }

  function validateContinuePrompt(raw) {
    if (typeof raw !== "string") {
      return {
        ok: false,
        value: DEFAULT_CONTINUE_PROMPT,
        reason: "not_a_string",
      };
    }

    // Remove control characters except standard space/newline, collapse whitespace
    const cleaned = raw
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
      .replace(/\s+/g, " ")
      .trim();

    if (cleaned.length === 0) {
      return {
        ok: false,
        value: DEFAULT_CONTINUE_PROMPT,
        reason: "empty_prompt",
      };
    }

    if (cleaned.length > MAX_CONTINUE_PROMPT_LEN) {
      return {
        ok: false,
        value: cleaned.slice(0, MAX_CONTINUE_PROMPT_LEN).trim(),
        reason: "too_long",
      };
    }

    return { ok: true, value: cleaned, reason: null };
  }

  function resolveContinuePrompt(raw) {
    const res = validateContinuePrompt(raw);
    return res.ok ? res.value : DEFAULT_CONTINUE_PROMPT;
  }

  function validateAiJumpMessage(msg) {
    if (!msg || typeof msg !== "object") {
      return { ok: false, reason: "invalid_payload" };
    }

    if (!V.isSafeIntInRange(msg.slideNum, V.MIN_PAGE, V.MAX_PAGE)) {
      return { ok: false, reason: "invalid_slide_num" };
    }

    let inFileSlideNum = null;
    if (msg.inFileSlideNum !== null && msg.inFileSlideNum !== undefined) {
      if (!V.isSafeIntInRange(msg.inFileSlideNum, V.MIN_PAGE, V.MAX_PAGE)) {
        return { ok: false, reason: "invalid_in_file_slide_num" };
      }
      inFileSlideNum = msg.inFileSlideNum;
    }

    const headingPreview =
      typeof msg.headingPreview === "string"
        ? msg.headingPreview.replace(/\s+/g, " ").trim().slice(0, 120)
        : "";

    return {
      ok: true,
      data: {
        slideNum: msg.slideNum,
        inFileSlideNum,
        headingPreview,
      },
    };
  }

  /**
   * Reverse-maps a slide number clicked inside an AI chat back to a 1-based PDF file page.
   */
  function resolvePdfPageFromAiJump({
    slideNum,
    inFileSlideNum = null,
    mode = "slide_prefix",
    offset = 0,
    totalPages,
    printedToFileMap = null,
  }) {
    if (!V.isSafeIntInRange(totalPages, V.MIN_PAGE, V.MAX_PAGE)) {
      return { ok: false, reason: "invalid_total_pages", filePage: null };
    }

    const safeSlide = V.isSafeIntInRange(slideNum, V.MIN_PAGE, V.MAX_PAGE)
      ? slideNum
      : null;
    const safeInFile = V.isSafeIntInRange(inFileSlideNum, V.MIN_PAGE, V.MAX_PAGE)
      ? inFileSlideNum
      : null;
    const safeOffset = V.isSafeIntInRange(offset, V.MIN_OFFSET, V.MAX_OFFSET)
      ? offset
      : 0;

    if (safeSlide === null && safeInFile === null) {
      return { ok: false, reason: "invalid_slide_num", filePage: null };
    }

    if (mode === "printed") {
      const lookupKey = safeSlide ?? safeInFile;
      let mapped = null;
      if (printedToFileMap instanceof Map) {
        mapped = printedToFileMap.get(lookupKey) ?? null;
      } else if (printedToFileMap && typeof printedToFileMap === "object") {
        mapped = printedToFileMap[lookupKey] ?? printedToFileMap[String(lookupKey)] ?? null;
      }

      if (V.isSafeIntInRange(mapped, 1, totalPages)) {
        return {
          ok: true,
          filePage: mapped,
          clamped: false,
          matchedBy: "printed_map",
        };
      }

      if (safeInFile !== null) {
        const clamped = clampInt(safeInFile, 1, totalPages);
        return {
          ok: true,
          filePage: clamped,
          clamped: clamped !== safeInFile,
          matchedBy: "in_file_fallback",
        };
      }

      const raw = lookupKey - safeOffset;
      const clamped = clampInt(raw, 1, totalPages);
      return {
        ok: true,
        filePage: clamped,
        clamped: clamped !== raw,
        matchedBy: "offset_fallback",
      };
    }

    if (mode === "in_file") {
      const target = safeInFile ?? safeSlide;
      const raw = target - safeOffset;
      const clamped = clampInt(raw, 1, totalPages);
      return {
        ok: true,
        filePage: clamped,
        clamped: clamped !== raw,
        matchedBy: "in_file",
      };
    }

    // Default: slide_prefix (reverse of targetNum = filePage + offset)
    const target = safeSlide ?? safeInFile;
    const raw = target - safeOffset;
    const clamped = clampInt(raw, 1, totalPages);
    return {
      ok: true,
      filePage: clamped,
      clamped: clamped !== raw,
      matchedBy: "slide_prefix",
    };
  }

  function formatSlideTextPrompt({
    presetId = "explain_simple",
    filePage,
    printedPage = null,
    slideText = "",
  }) {
    const preset =
      SLIDE_TEXT_PRESETS[presetId] || SLIDE_TEXT_PRESETS.explain_simple;
    const cleanedText = String(slideText || "")
      .replace(/\r\n/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    if (!cleanedText) {
      return { ok: false, reason: "empty_slide_text", text: "" };
    }

    let body = cleanedText;
    let truncated = false;
    if (body.length > MAX_SLIDE_TEXT_LEN) {
      body = `${body.slice(0, MAX_SLIDE_TEXT_LEN).trimEnd()}\n… [ادامه متن به‌دلیل طول زیاد کوتاه شد]`;
      truncated = true;
    }

    const pageHeader =
      V.isSafeIntInRange(printedPage, V.MIN_PAGE, V.MAX_PAGE) &&
      printedPage !== filePage
        ? `اسلاید ${printedPage} (صفحه ${filePage} در فایل PDF)`
        : `اسلاید ${filePage}`;

    const promptText = [
      preset.instruction,
      "",
      `[${pageHeader}]`,
      body,
    ].join("\n");

    return {
      ok: true,
      text: promptText,
      truncated,
      presetId: preset.id,
    };
  }

  const MAX_CUSTOM_SLIDE_PROMPTS = 50;
  const MAX_SLIDE_PROMPT_LABEL_LEN = 60;
  const MAX_SLIDE_PROMPT_TEMPLATE_LEN = 6000;

  function createDefaultSlidePrompts() {
    const icons = {
      explain_simple: "💡",
      summarize_translate: "📝",
      exam_questions: "❓",
    };
    return Object.values(SLIDE_TEXT_PRESETS).map((preset) => ({
      id: preset.id,
      label: preset.label,
      prompt: preset.instruction,
      icon: icons[preset.id] || "✦",
      builtIn: true,
    }));
  }

  function cleanSlidePromptString(value, maxLength) {
    return String(value || "")
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
      .replace(/\r\n?/g, "\n")
      .trim()
      .slice(0, maxLength);
  }

  function validateSlidePromptDefinition(label, prompt) {
    const safeLabel = cleanSlidePromptString(label, MAX_SLIDE_PROMPT_LABEL_LEN);
    const safePrompt = cleanSlidePromptString(prompt, MAX_SLIDE_PROMPT_TEMPLATE_LEN);
    if (!safeLabel) return { ok: false, reason: "empty_label" };
    if (!safePrompt) return { ok: false, reason: "empty_prompt" };
    if (String(label || "").trim().length > MAX_SLIDE_PROMPT_LABEL_LEN) {
      return { ok: false, reason: "label_too_long" };
    }
    if (String(prompt || "").trim().length > MAX_SLIDE_PROMPT_TEMPLATE_LEN) {
      return { ok: false, reason: "prompt_too_long" };
    }
    return { ok: true, label: safeLabel, prompt: safePrompt };
  }

  function normalizeSlidePrompts(raw) {
    const defaults = createDefaultSlidePrompts();
    const source = Array.isArray(raw) ? raw.slice(0, 100) : [];
    const byId = new Map(
      source
        .filter((item) => item && typeof item === "object" && typeof item.id === "string")
        .map((item) => [item.id, item])
    );

    const builtIns = defaults.map((preset) => {
      const saved = byId.get(preset.id);
      const valid = saved
        ? validateSlidePromptDefinition(saved.label, saved.prompt)
        : { ok: false };
      return valid.ok
        ? { ...preset, label: valid.label, prompt: valid.prompt }
        : preset;
    });

    const defaultIds = new Set(defaults.map((item) => item.id));
    const custom = [];
    for (const item of source) {
      if (
        !item ||
        typeof item !== "object" ||
        typeof item.id !== "string" ||
        !item.id.startsWith("custom-") ||
        defaultIds.has(item.id)
      ) {
        continue;
      }
      const valid = validateSlidePromptDefinition(item.label, item.prompt);
      if (!valid.ok) continue;
      custom.push({
        id: item.id.slice(0, 80),
        label: valid.label,
        prompt: valid.prompt,
        icon: "✦",
        builtIn: false,
      });
      if (custom.length >= MAX_CUSTOM_SLIDE_PROMPTS) break;
    }

    return [...builtIns, ...custom];
  }

  function resetBuiltInSlidePrompts(current) {
    const normalized = normalizeSlidePrompts(current);
    const custom = normalized.filter((item) => !item.builtIn);
    return [...createDefaultSlidePrompts(), ...custom];
  }

  function formatSlidePrompt({
    prompt,
    filePage,
    printedPage = null,
    slideText = "",
  }) {
    const template = cleanSlidePromptString(prompt, MAX_SLIDE_PROMPT_TEMPLATE_LEN);
    if (!template) return { ok: false, reason: "empty_prompt", text: "" };

    const cleanedText = String(slideText || "")
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (!cleanedText) return { ok: false, reason: "empty_slide_text", text: "" };

    let body = cleanedText;
    let truncated = false;
    if (body.length > MAX_SLIDE_TEXT_LEN) {
      body = `${body.slice(0, MAX_SLIDE_TEXT_LEN).trimEnd()}\n… [ادامه متن به‌دلیل طول زیاد کوتاه شد]`;
      truncated = true;
    }

    const safeFilePage = V.isSafeIntInRange(filePage, V.MIN_PAGE, V.MAX_PAGE)
      ? filePage
      : 1;
    const safePrintedPage =
      V.isSafeIntInRange(printedPage, V.MIN_PAGE, V.MAX_PAGE) &&
      printedPage !== safeFilePage
        ? printedPage
        : null;
    const pageLabel = safePrintedPage
      ? `اسلاید ${safePrintedPage} (صفحه ${safeFilePage} در فایل PDF)`
      : `اسلاید ${safeFilePage}`;

    const hasSlideTextPlaceholder = /\{\{\s*slide_text\s*\}\}/i.test(template);
    const values = {
      slide_text: body,
      page: String(safePrintedPage || safeFilePage),
      file_page: String(safeFilePage),
      printed_page: safePrintedPage ? String(safePrintedPage) : "",
      page_label: pageLabel,
    };

    let result = template.replace(
      /\{\{\s*(slide_text|page|file_page|printed_page|page_label)\s*\}\}/gi,
      (_match, key) => values[String(key).toLowerCase()] ?? ""
    );

    if (!hasSlideTextPlaceholder) {
      result = `${result.trim()}\n\n[${pageLabel}]\n${body}`;
    }

    if (result.length > MAX_SEND_TEXT_LEN) {
      result = `${result.slice(0, MAX_SEND_TEXT_LEN - 45).trimEnd()}\n… [پرامپت به‌دلیل طول زیاد کوتاه شد]`;
      truncated = true;
    }

    return { ok: true, text: result, truncated, pageLabel };
  }

  function getStarterPrompt(lang = "fa") {
    return lang === "en" ? STARTER_PROMPTS.en : STARTER_PROMPTS.fa;
  }

  function validateSendSlideMessage(msg) {
    if (!msg || typeof msg !== "object") {
      return { ok: false, reason: "invalid_payload" };
    }

    const kind = msg.kind;
    if (kind !== "text" && kind !== "image") {
      return { ok: false, reason: "invalid_kind" };
    }

    const autoSend = Boolean(msg.autoSend);
    const slideLabel =
      typeof msg.slideLabel === "string"
        ? msg.slideLabel.replace(/\s+/g, " ").trim().slice(0, 80)
        : "";

    if (kind === "text") {
      if (typeof msg.text !== "string") {
        return { ok: false, reason: "invalid_text" };
      }
      const trimmed = msg.text.trim();
      if (!trimmed) {
        return { ok: false, reason: "empty_text" };
      }
      if (trimmed.length > MAX_SEND_TEXT_LEN) {
        return { ok: false, reason: "text_too_long" };
      }
      return {
        ok: true,
        data: {
          kind: "text",
          text: trimmed,
          autoSend,
          slideLabel,
        },
      };
    }

    // kind === "image"
    if (typeof msg.dataUrl !== "string" || msg.dataUrl.length === 0) {
      return { ok: false, reason: "invalid_image_data" };
    }
    if (msg.dataUrl.length > MAX_IMAGE_DATA_URL_LEN) {
      return { ok: false, reason: "image_too_large" };
    }
    if (!ALLOWED_IMAGE_PREFIX_RE.test(msg.dataUrl)) {
      return { ok: false, reason: "unsupported_image_format" };
    }

    const fileName =
      typeof msg.fileName === "string" && SAFE_FILENAME_RE.test(msg.fileName)
        ? msg.fileName
        : "slide.png";

    const caption =
      typeof msg.caption === "string" ? msg.caption.trim().slice(0, 2000) : "";

    return {
      ok: true,
      data: {
        kind: "image",
        dataUrl: msg.dataUrl,
        fileName,
        caption,
        autoSend,
        slideLabel,
      },
    };
  }

  return {
    DEFAULT_CONTINUE_PROMPT,
    MAX_CONTINUE_PROMPT_LEN,
    MAX_SLIDE_TEXT_LEN,
    MAX_SEND_TEXT_LEN,
    MAX_IMAGE_DATA_URL_LEN,
    SLIDE_TEXT_PRESETS,
    STARTER_PROMPTS,
    MAX_CUSTOM_SLIDE_PROMPTS,
    MAX_SLIDE_PROMPT_LABEL_LEN,
    MAX_SLIDE_PROMPT_TEMPLATE_LEN,
    createDefaultSlidePrompts,
    validateSlidePromptDefinition,
    normalizeSlidePrompts,
    resetBuiltInSlidePrompts,
    formatSlidePrompt,
    validateContinuePrompt,
    resolveContinuePrompt,
    validateAiJumpMessage,
    resolvePdfPageFromAiJump,
    formatSlideTextPrompt,
    getStarterPrompt,
    validateSendSlideMessage,
  };
});
