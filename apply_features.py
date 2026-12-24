#!/usr/bin/env python3
"""Apply AI Slide Sync prompt, scroll-position, duplicate-match and no-highlight enhancements.

Run from the root of the ai-slide-sync repository:
    py -3 apply_features.py

The script validates every expected anchor before writing any file, creates a timestamped
backup of all changed files, and is intentionally fail-closed when the repository layout
has drifted from the reviewed main branch.
"""
from __future__ import annotations

from datetime import datetime
from pathlib import Path
import shutil
import sys

ROOT = Path.cwd()


def require_file(rel: str) -> Path:
    path = ROOT / rel
    if not path.is_file():
        raise RuntimeError(f"فایل مورد انتظار پیدا نشد: {rel}")
    return path


def replace_once(text: str, old: str, new: str, label: str) -> str:
    count = text.count(old)
    if count != 1:
        raise RuntimeError(
            f"Anchor mismatch برای {label}: انتظار ۱ مورد، پیدا شد {count}. هیچ فایلی نوشته نشد."
        )
    return text.replace(old, new, 1)


def insert_before(text: str, anchor: str, insertion: str, label: str) -> str:
    count = text.count(anchor)
    if count != 1:
        raise RuntimeError(
            f"Anchor mismatch برای {label}: انتظار ۱ مورد، پیدا شد {count}. هیچ فایلی نوشته نشد."
        )
    return text.replace(anchor, insertion + anchor, 1)


def insert_after(text: str, anchor: str, insertion: str, label: str) -> str:
    count = text.count(anchor)
    if count != 1:
        raise RuntimeError(
            f"Anchor mismatch برای {label}: انتظار ۱ مورد، پیدا شد {count}. هیچ فایلی نوشته نشد."
        )
    return text.replace(anchor, anchor + insertion, 1)


def patch_slide_actions(s: str) -> str:
    anchor = """  function getStarterPrompt(lang = \"fa\") {
    return lang === \"en\" ? STARTER_PROMPTS.en : STARTER_PROMPTS.fa;
  }
"""
    addition = r'''  const MAX_CUSTOM_SLIDE_PROMPTS = 50;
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

'''
    s = insert_before(s, anchor, addition, "slide-actions prompt helpers")
    s = replace_once(
        s,
        """    SLIDE_TEXT_PRESETS,
    STARTER_PROMPTS,
    validateContinuePrompt,""",
        """    SLIDE_TEXT_PRESETS,
    STARTER_PROMPTS,
    MAX_CUSTOM_SLIDE_PROMPTS,
    MAX_SLIDE_PROMPT_LABEL_LEN,
    MAX_SLIDE_PROMPT_TEMPLATE_LEN,
    createDefaultSlidePrompts,
    validateSlidePromptDefinition,
    normalizeSlidePrompts,
    resetBuiltInSlidePrompts,
    formatSlidePrompt,
    validateContinuePrompt,""",
        "slide-actions exports",
    )
    return s


def patch_validation(s: str) -> str:
    s = replace_once(
        s,
        """  const MIN_OFFSET = -10000;
  const MAX_OFFSET = 10000;
""",
        """  const MIN_OFFSET = -10000;
  const MAX_OFFSET = 10000;
  // Extra pixels added to the existing 52px top alignment; negative values are valid.
  const MIN_SCROLL_OFFSET_PX = -500;
  const MAX_SCROLL_OFFSET_PX = 500;
""",
        "validation scroll offset constants",
    )
    s = insert_before(
        s,
        """    const mode = msg.mode === undefined || msg.mode === null ? \"slide_prefix\" : msg.mode;
""",
        """    const rawScrollOffsetPx =
      msg.scrollOffsetPx === undefined || msg.scrollOffsetPx === null
        ? 0
        : msg.scrollOffsetPx;
    if (!isSafeIntInRange(rawScrollOffsetPx, MIN_SCROLL_OFFSET_PX, MAX_SCROLL_OFFSET_PX)) {
      return { ok: false, reason: \"invalid_scroll_offset\" };
    }

""",
        "validation scroll offset parsing",
    )
    s = replace_once(
        s,
        """        offset: rawOffset,
        userInitiated: msg.userInitiated !== false,""",
        """        offset: rawOffset,
        scrollOffsetPx: rawScrollOffsetPx,
        userInitiated: msg.userInitiated !== false,""",
        "validation scroll offset data",
    )
    s = replace_once(
        s,
        """      offset: payload.offset ?? 0,
      autoContinue: Boolean(payload.autoContinue),""",
        """      offset: payload.offset ?? 0,
      scrollOffsetPx: payload.scrollOffsetPx ?? 0,
      autoContinue: Boolean(payload.autoContinue),""",
        "sync signature scroll offset",
    )
    s = replace_once(
        s,
        """    MIN_OFFSET,
    MAX_OFFSET,
    isSafeIntInRange,""",
        """    MIN_OFFSET,
    MAX_OFFSET,
    MIN_SCROLL_OFFSET_PX,
    MAX_SCROLL_OFFSET_PX,
    isSafeIntInRange,""",
        "validation exports scroll offset",
    )
    return s


def patch_viewer_html(s: str) -> str:
    s = replace_once(
        s,
        """    #sendMenuPopover {
      width: 252px;
      padding: 10px 11px;
      gap: 6px;
    }
""",
        """    #sendMenuPopover {
      width: 320px;
      max-height: min(82vh, 680px);
      overflow-y: auto;
      padding: 10px 11px;
      gap: 6px;
    }
    #sendMenuPopover .prompt-button-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    #sendMenuPopover .prompt-manager-panel {
      display: flex;
      flex-direction: column;
      gap: 8px;
      min-width: 0;
    }
    #sendMenuPopover .prompt-manager-panel[hidden] { display: none; }
    #sendMenuPopover .prompt-manager-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
      max-height: 150px;
      overflow-y: auto;
    }
    #sendMenuPopover .prompt-manager-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 5px 7px;
      border: 1px solid #414151;
      border-radius: 6px;
      background: #20202a;
      color: #e5e5ef;
      font-size: 11.5px;
    }
    #sendMenuPopover .prompt-manager-item span {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    #sendMenuPopover .prompt-editor-input,
    #sendMenuPopover .prompt-editor-textarea {
      width: 100%;
      background: #19191f;
      color: #fff;
      border: 1px solid #4d4d5c;
      border-radius: 6px;
      padding: 6px 8px;
      font: inherit;
      font-size: 12px;
      line-height: 1.6;
      direction: rtl;
      text-align: right;
    }
    #sendMenuPopover .prompt-editor-textarea {
      min-height: 108px;
      max-height: 230px;
      resize: vertical;
      font-family: inherit;
    }
    #sendMenuPopover .prompt-editor-input:focus,
    #sendMenuPopover .prompt-editor-textarea:focus { outline: 1px solid #6ea8fe; }
    #sendMenuPopover .prompt-manager-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
    }
    #sendMenuPopover .prompt-manager-actions button {
      flex: 1 1 auto;
      font-size: 11px;
    }
    #sendMenuPopover .prompt-manager-hint {
      color: #aeb0c2;
      font-size: 10.5px;
      line-height: 1.6;
    }
    #sendMenuPopover .prompt-manager-error { color: #ffab91; }
    #matchNavigator[hidden] { display: none; }
    #matchNavigator { direction: ltr; gap: 3px; }
    #matchNavigator .badge { min-width: 46px; text-align: center; }
""",
        "viewer HTML prompt and match styles",
    )
    s = replace_once(
        s,
        """        <div id=\"sendMenuPopover\" class=\"popover-card\" role=\"menu\" aria-label=\"ارسال سریع به چت\" dir=\"rtl\" hidden>
          <div class=\"popover-section-label\">ارسال متن اسلاید فعلی</div>
          <button type=\"button\" class=\"menu-action-btn\" data-send-preset=\"explain_simple\">💡 توضیح ساده‌تر</button>
          <button type=\"button\" class=\"menu-action-btn\" data-send-preset=\"summarize_translate\">📝 خلاصه و ترجمه</button>
          <button type=\"button\" class=\"menu-action-btn\" data-send-preset=\"exam_questions\">❓ طرح سوال امتحانی</button>

          <div class=\"popover-divider\"></div>
          <div class=\"popover-section-label\">ارسال تصویر اسلاید فعلی</div>
          <button type=\"button\" id=\"sendSlideImageBtn\" class=\"menu-action-btn\">🖼 ارسال تصویر اسلاید</button>

          <div class=\"popover-divider\"></div>
          <div class=\"popover-section-label\">پرامپت شروع چت جدید</div>
          <button type=\"button\" id=\"copyStarterFaBtn\" class=\"menu-action-btn\">📋 کپی پرامپت شروع (فارسی)</button>
          <button type=\"button\" id=\"copyStarterEnBtn\" class=\"menu-action-btn ltr-label\">📋 Copy Starter Prompt (EN)</button>

          <div id=\"sendModeHint\" class=\"menu-footer-hint\">حالت درج: فقط درج در کادر چت (بدون ارسال خودکار)</div>
        </div>
""",
        """        <div id=\"sendMenuPopover\" class=\"popover-card\" role=\"menu\" aria-label=\"ارسال سریع به چت\" dir=\"rtl\" hidden>
          <div id=\"sendMenuMain\">
            <div class=\"popover-section-label\">ارسال متن اسلاید فعلی</div>
            <div id=\"defaultSlidePromptButtons\" class=\"prompt-button-list\"></div>
            <div id=\"personalSlidePromptSection\" hidden>
              <div class=\"popover-divider\"></div>
              <div class=\"popover-section-label\">پرامپت‌های شخصی</div>
              <div id=\"personalSlidePromptButtons\" class=\"prompt-button-list\"></div>
            </div>
            <button type=\"button\" id=\"manageSlidePromptsBtn\" class=\"menu-action-btn\" title=\"ویرایش پرامپت‌های آماده، افزودن پرامپت شخصی یا بازگردانی پیش‌فرض‌ها\">⚙ مدیریت پرامپت‌ها</button>

            <div class=\"popover-divider\"></div>
            <div class=\"popover-section-label\">ارسال تصویر اسلاید فعلی</div>
            <button type=\"button\" id=\"sendSlideImageBtn\" class=\"menu-action-btn\">🖼 ارسال تصویر اسلاید</button>

            <div class=\"popover-divider\"></div>
            <div class=\"popover-section-label\">پرامپت شروع چت جدید</div>
            <button type=\"button\" id=\"copyStarterFaBtn\" class=\"menu-action-btn\">📋 کپی پرامپت شروع (فارسی)</button>
            <button type=\"button\" id=\"copyStarterEnBtn\" class=\"menu-action-btn ltr-label\">📋 Copy Starter Prompt (EN)</button>

            <div id=\"sendModeHint\" class=\"menu-footer-hint\">حالت درج: فقط درج در کادر چت (بدون ارسال خودکار)</div>
          </div>

          <div id=\"promptManagerPanel\" class=\"prompt-manager-panel\" hidden>
            <div class=\"popover-title\">مدیریت پرامپت‌ها</div>
            <div id=\"promptManagerItems\" class=\"prompt-manager-list\"></div>
            <label class=\"popover-field\">
              <span>عنوان پرامپت</span>
              <input id=\"promptEditorName\" class=\"prompt-editor-input\" type=\"text\" maxlength=\"60\" placeholder=\"مثلاً: توضیح همراه مثال\" />
            </label>
            <label class=\"popover-field\">
              <span>متن پرامپت</span>
              <textarea id=\"promptEditorText\" class=\"prompt-editor-textarea\" maxlength=\"6000\" rows=\"5\" placeholder=\"دستور موردنظر را بنویسید...\"></textarea>
            </label>
            <div class=\"prompt-manager-hint\">متغیرهای قابل استفاده: <b>{{slide_text}}</b> متن اسلاید، <b>{{page}}</b> شماره اسلاید، <b>{{file_page}}</b> شماره صفحه PDF، <b>{{printed_page}}</b> شماره چاپ‌شده و <b>{{page_label}}</b> عنوان صفحه. اگر {{slide_text}} را ننویسید، متن اسلاید خودکار به انتهای پرامپت اضافه می‌شود.</div>
            <div id=\"promptEditorError\" class=\"prompt-manager-hint prompt-manager-error\" aria-live=\"polite\"></div>
            <div class=\"prompt-manager-actions\">
              <button type=\"button\" id=\"promptNewBtn\">＋ پرامپت جدید</button>
              <button type=\"button\" id=\"promptSaveBtn\">ذخیره</button>
              <button type=\"button\" id=\"promptDeleteBtn\" hidden>حذف</button>
            </div>
            <div class=\"prompt-manager-actions\">
              <button type=\"button\" id=\"promptResetDefaultsBtn\">بازگردانی پیش‌فرض‌ها</button>
              <button type=\"button\" id=\"promptManagerCloseBtn\">بازگشت</button>
            </div>
          </div>
        </div>
""",
        "viewer HTML send popover prompt manager",
    )
    s = insert_after(
        s,
        """      <span id=\"syncStatusPill\" data-state=\"disconnected\" title=\"وضعیت اتصال به تب هوش مصنوعی\">
        <span id=\"syncStatusDot\" class=\"status-dot\"></span>
        <span id=\"syncStatusText\">قطع</span>
      </span>
""",
        """

      <div id=\"matchNavigator\" class=\"toolbar-group\" hidden title=\"جابجایی بین محل‌های پیدا‌شده برای همین اسلاید\">
        <button type=\"button\" id=\"matchPrevBtn\" class=\"icon-btn\" title=\"مورد قبلی\" aria-label=\"مورد قبلی\">◀</button>
        <span id=\"matchCountLabel\" class=\"badge\">۱ / ۱</span>
        <button type=\"button\" id=\"matchNextBtn\" class=\"icon-btn\" title=\"مورد بعدی\" aria-label=\"مورد بعدی\">▶</button>
      </div>
""",
        "viewer HTML match navigator",
    )
    s = insert_after(
        s,
        """          <label class=\"popover-row\" dir=\"rtl\" title=\"اختلاف دستی (در حالت معمول روی 0 بگذارید)\">
            <span>اختلاف صفحه (Offset):</span>
            <input type=\"number\" id=\"offsetInput\" value=\"0\" step=\"1\" dir=\"ltr\" />
          </label>
""",
        """

          <label class=\"popover-row\" dir=\"rtl\" title=\"مقدار مثبت، فاصله تیتر از لبه بالای صفحه را بیشتر می‌کند؛ مقدار منفی آن را کمتر می‌کند.\">
            <span>فاصله اضافه از بالا (px):</span>
            <input type=\"number\" id=\"scrollOffsetInput\" value=\"0\" min=\"-500\" max=\"500\" step=\"1\" dir=\"ltr\" />
          </label>
""",
        "viewer HTML scroll offset setting",
    )
    return s


def patch_viewer_js(s: str) -> str:
    s = replace_once(
        s,
        """let savedContinuePrompt = SA.DEFAULT_CONTINUE_PROMPT;
""",
        """let savedContinuePrompt = SA.DEFAULT_CONTINUE_PROMPT;
const SLIDE_PROMPTS_STORAGE_KEY = \"slidePromptsV1\";
let slidePrompts = SA.createDefaultSlidePrompts();
let editingSlidePromptId = null;
""",
        "viewer prompt state",
    )
    s = replace_once(
        s,
        """const offsetInput = document.getElementById(\"offsetInput\");
""",
        """const offsetInput = document.getElementById(\"offsetInput\");
const scrollOffsetInput = document.getElementById(\"scrollOffsetInput\");
""",
        "viewer scroll offset ref",
    )
    s = replace_once(
        s,
        """const sendMenuPopover = document.getElementById(\"sendMenuPopover\");
const sendSlideImageBtn = document.getElementById(\"sendSlideImageBtn\");
""",
        """const sendMenuPopover = document.getElementById(\"sendMenuPopover\");
const sendMenuMain = document.getElementById(\"sendMenuMain\");
const defaultSlidePromptButtons = document.getElementById(\"defaultSlidePromptButtons\");
const personalSlidePromptSection = document.getElementById(\"personalSlidePromptSection\");
const personalSlidePromptButtons = document.getElementById(\"personalSlidePromptButtons\");
const manageSlidePromptsBtn = document.getElementById(\"manageSlidePromptsBtn\");
const promptManagerPanel = document.getElementById(\"promptManagerPanel\");
const promptManagerItems = document.getElementById(\"promptManagerItems\");
const promptEditorName = document.getElementById(\"promptEditorName\");
const promptEditorText = document.getElementById(\"promptEditorText\");
const promptEditorError = document.getElementById(\"promptEditorError\");
const promptNewBtn = document.getElementById(\"promptNewBtn\");
const promptSaveBtn = document.getElementById(\"promptSaveBtn\");
const promptDeleteBtn = document.getElementById(\"promptDeleteBtn\");
const promptResetDefaultsBtn = document.getElementById(\"promptResetDefaultsBtn\");
const promptManagerCloseBtn = document.getElementById(\"promptManagerCloseBtn\");
const sendSlideImageBtn = document.getElementById(\"sendSlideImageBtn\");
""",
        "viewer prompt DOM refs",
    )
    s = replace_once(
        s,
        """const syncStatusText = document.getElementById(\"syncStatusText\");
""",
        """const syncStatusText = document.getElementById(\"syncStatusText\");
const matchNavigator = document.getElementById(\"matchNavigator\");
const matchPrevBtn = document.getElementById(\"matchPrevBtn\");
const matchNextBtn = document.getElementById(\"matchNextBtn\");
const matchCountLabel = document.getElementById(\"matchCountLabel\");
""",
        "viewer match navigator DOM refs",
    )

    # Add match navigator helpers after viewer toast function.
    toast_anchor = """function showViewerToast(message, tone = \"ok\", durationMs = 2800) {
  viewerToast.textContent = message;
  viewerToast.setAttribute(\"data-tone\", tone);
  viewerToast.classList.add(\"visible\");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    viewerToast.classList.remove(\"visible\");
  }, durationMs);
}
"""
    match_helpers = r'''

function updateMatchNavigator(matchCount = 0, matchIndex = 0) {
  const count = Number.isSafeInteger(matchCount) && matchCount > 1 ? matchCount : 0;
  const index = count ? Math.min(Math.max(Number(matchIndex) || 0, 0), count - 1) : 0;
  matchNavigator.hidden = count < 2;
  matchCountLabel.textContent = count ? `${index + 1} / ${count}` : "۱ / ۱";
  matchPrevBtn.disabled = count < 2;
  matchNextBtn.disabled = count < 2;
}

async function changeMatchedOccurrence(delta) {
  const count = lastMatchOutcome?.matchCount || 0;
  if (count < 2 || !currentStorageKey) return;

  const currentIndex = lastMatchOutcome.matchIndex || 0;
  const nextIndex = (currentIndex + delta + count) % count;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "SELECT_SYNC_MATCH",
      matchIndex: nextIndex,
      targetTabId: currentResolvedTargetId,
      fileKey: currentStorageKey,
    });
    if (!response?.ok) {
      showViewerToast("جابجایی به نتیجه دیگر ممکن نشد؛ صفحه را دوباره همگام کنید.", "warn");
      return;
    }

    const result = response.result || {};
    const nextCount = Number.isSafeInteger(result.matchCount) ? result.matchCount : count;
    const resolvedIndex = Number.isSafeInteger(result.matchIndex) ? result.matchIndex : nextIndex;
    lastMatchOutcome = {
      ...lastMatchOutcome,
      targetTabId: response.targetTabId ?? currentResolvedTargetId,
      matchCount: nextCount,
      matchIndex: resolvedIndex,
      label: result.label || lastMatchOutcome.label,
    };
    updateMatchNavigator(nextCount, resolvedIndex);
  } catch {
    showViewerToast("ارتباط با تب هوش مصنوعی برای جابجایی نتیجه برقرار نشد.", "warn");
  }
}
'''
    s = insert_after(s, toast_anchor, match_helpers, "viewer match navigator helpers")

    # Reset the occurrence navigator as soon as a new page sync is queued.
    s = replace_once(
        s,
        """  if (!syncToggle.checked) {
    setSyncStatus("disconnected", "همگام‌سازی خاموش است (از منوی تنظیمات فعال کنید)");
    return;
  }

  const parsedOffset = Number.parseInt(offsetInput.value, 10);
""",
        """  if (!syncToggle.checked) {
    setSyncStatus("disconnected", "همگام‌سازی خاموش است (از منوی تنظیمات فعال کنید)");
    return;
  }

  if (
    !lastMatchOutcome ||
    lastMatchOutcome.filePage !== filePage ||
    lastMatchOutcome.fileKey !== currentStorageKey
  ) {
    updateMatchNavigator(0, 0);
  }
  const parsedOffset = Number.parseInt(offsetInput.value, 10);
""",
        "notifyAI reset match navigator",
    )

    # Add scrollOffsetPx to PDF_PAGE_CHANGED message.
    s = replace_once(
        s,
        """        offset: safeOffset,
        userInitiated,
        force,
""",
        """        offset: safeOffset,
        scrollOffsetPx: getScrollOffsetValue(),
        userInitiated,
        force,
""",
        "notifyAI scroll offset payload",
    )

    # Add scroll offset accessor before notifyAI.
    notify_anchor = """// --- Sync Notification to Background ---

function notifyAI(filePage, printedPage, { userInitiated = true, force = false } = {}) {
"""
    scroll_accessor = r'''// Extra top spacing is a signed adjustment to the built-in 52px alignment.
function getScrollOffsetValue() {
  const parsed = Number.parseInt(scrollOffsetInput.value, 10);
  if (!Number.isSafeInteger(parsed)) return 0;
  return Math.min(Math.max(parsed, V.MIN_SCROLL_OFFSET_PX), V.MAX_SCROLL_OFFSET_PX);
}

'''
    s = insert_before(s, notify_anchor, scroll_accessor, "scroll offset accessor")

    # Update match results from SYNC_TO_PAGE response.
    s = replace_once(
        s,
        """      if (
        resp.probeResult?.attachmentNameMatch === true &&
        resp.syncResult &&
        resp.syncResult.found === false
      ) {
        setSyncStatus(
          \"connected_found\",
          `${targetLabel} • فایل PDF شناسایی شد؛ تیتر این اسلاید هنوز در پاسخ وجود ندارد`
        );
        return;
      }

      if (resp.syncResult && typeof resp.syncResult.found === \"boolean\") {
        lastMatchOutcome = {
          targetTabId: resp.targetTabId,
          found: resp.syncResult.found,
          label: resp.syncResult.label || \"\",
        };
        setSyncStatus(
          resp.syncResult.found ? \"connected_found\" : \"connected_not_found\",
          `${targetLabel}${resp.syncResult.label ? ` • ${resp.syncResult.label}` : \"\"}`
        );
      }
""",
        """      if (
        resp.probeResult?.attachmentNameMatch === true &&
        resp.syncResult &&
        resp.syncResult.found === false
      ) {
        lastMatchOutcome = null;
        updateMatchNavigator(0, 0);
        setSyncStatus(
          \"connected_found\",
          `${targetLabel} • فایل PDF شناسایی شد؛ تیتر این اسلاید هنوز در پاسخ وجود ندارد`
        );
        return;
      }

      if (resp.syncResult && typeof resp.syncResult.found === \"boolean\") {
        const matchCount = Number.isSafeInteger(resp.syncResult.matchCount)
          ? resp.syncResult.matchCount
          : (resp.syncResult.found ? 1 : 0);
        const matchIndex = Number.isSafeInteger(resp.syncResult.matchIndex)
          ? resp.syncResult.matchIndex
          : 0;
        lastMatchOutcome = {
          targetTabId: resp.targetTabId,
          found: resp.syncResult.found,
          label: resp.syncResult.label || \"\",
          matchCount,
          matchIndex,
          filePage,
          fileKey: currentStorageKey,
        };
        updateMatchNavigator(matchCount, matchIndex);
        const duplicateNote = matchCount > 1 ? ` • ${matchCount} مورد پیدا شد` : \"\";
        setSyncStatus(
          resp.syncResult.found ? \"connected_found\" : \"connected_not_found\",
          `${targetLabel}${resp.syncResult.label ? ` • ${resp.syncResult.label}` : \"\"}${duplicateNote}`
        );
      }
""",
        "viewer sync result match count handling",
    )

    # Insert match navigation listeners after targetTabSelect change handler.
    target_anchor = """targetTabSelect.addEventListener(\"change\", async () => {
"""
    # Insert after the complete listener using a known footer.
    target_end = """  } catch {
    setSyncStatus(\"disconnected\", \"تغییر تب هدف ناموفق بود\");
  }
});

// --- Bidirectional Sync (Chat -> PDF) with Reverse Mapping & Anti-Loop ---
"""
    match_listeners = """  } catch {
    setSyncStatus(\"disconnected\", \"تغییر تب هدف ناموفق بود\");
  }
});

matchPrevBtn.addEventListener(\"click\", () => changeMatchedOccurrence(-1));
matchNextBtn.addEventListener(\"click\", () => changeMatchedOccurrence(1));

// --- Bidirectional Sync (Chat -> PDF) with Reverse Mapping & Anti-Loop ---
"""
    s = replace_once(s, target_end, match_listeners, "viewer match navigation listeners")

    # Prompt manager UI logic: insert immediately after updateSendModeHint().
    mode_hint_anchor = """function updateSendModeHint() {
  sendModeHint.textContent = quickSendAutoToggle.checked
    ? \"حالت درج: درج + ارسال خودکار در چت\"
    : \"حالت درج: فقط درج در کادر چت (بدون ارسال خودکار)\";
}
"""
    prompt_manager_logic = r'''

function createSlidePromptButton(prompt) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "menu-action-btn";
  button.dataset.sendSlidePrompt = prompt.id;
  button.title = prompt.prompt; // Native hover tooltip shows the complete prompt.
  button.textContent = `${prompt.icon || "✦"} ${prompt.label}`;
  return button;
}

function renderSlidePromptButtons() {
  const builtIns = slidePrompts.filter((item) => item.builtIn);
  const personal = slidePrompts.filter((item) => !item.builtIn);
  defaultSlidePromptButtons.replaceChildren(
    ...builtIns.map(createSlidePromptButton)
  );
  personalSlidePromptButtons.replaceChildren(
    ...personal.map(createSlidePromptButton)
  );
  personalSlidePromptSection.hidden = personal.length === 0;
}

function renderPromptManagerItems() {
  const fragment = document.createDocumentFragment();
  for (const prompt of slidePrompts) {
    const row = document.createElement("div");
    row.className = "prompt-manager-item";
    const label = document.createElement("span");
    label.textContent = `${prompt.builtIn ? "آماده" : "شخصی"} • ${prompt.label}`;
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "ویرایش";
    edit.dataset.editSlidePrompt = prompt.id;
    row.append(label, edit);
    fragment.appendChild(row);
  }
  promptManagerItems.replaceChildren(fragment);
}

function clearPromptEditor() {
  editingSlidePromptId = null;
  promptEditorName.value = "";
  promptEditorText.value = "";
  promptEditorError.textContent = "";
  promptSaveBtn.textContent = "افزودن پرامپت";
  promptDeleteBtn.hidden = true;
}

function loadPromptIntoEditor(prompt) {
  editingSlidePromptId = prompt.id;
  promptEditorName.value = prompt.label;
  promptEditorText.value = prompt.prompt;
  promptEditorError.textContent = "";
  promptSaveBtn.textContent = "ذخیره تغییرات";
  promptDeleteBtn.hidden = Boolean(prompt.builtIn);
}

function openPromptManager() {
  sendMenuMain.hidden = true;
  promptManagerPanel.hidden = false;
  renderPromptManagerItems();
  clearPromptEditor();
}

function closePromptManager() {
  promptManagerPanel.hidden = true;
  sendMenuMain.hidden = false;
}

async function persistSlidePrompts() {
  slidePrompts = SA.normalizeSlidePrompts(slidePrompts);
  await chrome.storage.local.set({ [SLIDE_PROMPTS_STORAGE_KEY]: slidePrompts });
  renderSlidePromptButtons();
  renderPromptManagerItems();
}

manageSlidePromptsBtn.addEventListener("click", () => openPromptManager());
promptManagerCloseBtn.addEventListener("click", closePromptManager);
promptNewBtn.addEventListener("click", () => clearPromptEditor());

promptManagerItems.addEventListener("click", (event) => {
  const editButton = event.target.closest("[data-edit-slide-prompt]");
  if (!editButton) return;
  const prompt = slidePrompts.find((item) => item.id === editButton.dataset.editSlidePrompt);
  if (prompt) loadPromptIntoEditor(prompt);
});

promptSaveBtn.addEventListener("click", async () => {
  const validation = SA.validateSlidePromptDefinition(
    promptEditorName.value,
    promptEditorText.value
  );
  if (!validation.ok) {
    const messages = {
      empty_label: "عنوان پرامپت را وارد کنید.",
      empty_prompt: "متن پرامپت نمی‌تواند خالی باشد.",
      label_too_long: "عنوان حداکثر ۶۰ کاراکتر است.",
      prompt_too_long: "متن پرامپت حداکثر ۶۰۰۰ کاراکتر است.",
    };
    promptEditorError.textContent = messages[validation.reason] || "اطلاعات پرامپت معتبر نیست.";
    return;
  }

  const existingIndex = editingSlidePromptId
    ? slidePrompts.findIndex((item) => item.id === editingSlidePromptId)
    : -1;
  if (existingIndex >= 0) {
    slidePrompts[existingIndex] = {
      ...slidePrompts[existingIndex],
      label: validation.label,
      prompt: validation.prompt,
    };
  } else {
    const personalCount = slidePrompts.filter((item) => !item.builtIn).length;
    if (personalCount >= SA.MAX_CUSTOM_SLIDE_PROMPTS) {
      promptEditorError.textContent = "حداکثر ۵۰ پرامپت شخصی می‌توانید ذخیره کنید.";
      return;
    }
    const id = `custom-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`}`;
    slidePrompts.push({
      id,
      label: validation.label,
      prompt: validation.prompt,
      icon: "✦",
      builtIn: false,
    });
    editingSlidePromptId = id;
  }

  try {
    await persistSlidePrompts();
    const saved = slidePrompts.find((item) => item.id === editingSlidePromptId);
    if (saved) loadPromptIntoEditor(saved);
    showViewerToast("پرامپت ذخیره شد.", "ok");
  } catch {
    showViewerToast("ذخیره پرامپت در حافظه ناموفق بود.", "warn");
  }
});

promptDeleteBtn.addEventListener("click", async () => {
  if (!editingSlidePromptId) return;
  const selected = slidePrompts.find((item) => item.id === editingSlidePromptId);
  if (!selected || selected.builtIn) return;
  slidePrompts = slidePrompts.filter((item) => item.id !== editingSlidePromptId);
  try {
    await persistSlidePrompts();
    clearPromptEditor();
    showViewerToast("پرامپت شخصی حذف شد.", "ok");
  } catch {
    showViewerToast("حذف پرامپت ناموفق بود.", "warn");
  }
});

promptResetDefaultsBtn.addEventListener("click", async () => {
  // Personal prompts are deliberately preserved when built-in prompts are reset.
  slidePrompts = SA.resetBuiltInSlidePrompts(slidePrompts);
  try {
    await persistSlidePrompts();
    clearPromptEditor();
    showViewerToast("پرامپت‌های آماده به پیش‌فرض بازگشتند؛ پرامپت‌های شخصی حفظ شدند.", "ok", 3600);
  } catch {
    showViewerToast("بازگردانی پرامپت‌های پیش‌فرض ناموفق بود.", "warn");
  }
});

sendMenuPopover.addEventListener("click", (event) => {
  const promptButton = event.target.closest("[data-send-slide-prompt]");
  if (promptButton) {
    handleSendSlideTextPrompt(promptButton.dataset.sendSlidePrompt);
  }
});
'''
    s = insert_after(s, mode_hint_anchor, prompt_manager_logic, "viewer prompt manager handlers")

    # Keep prompt manager panel consistent when send popover closes/reopens.
    s = replace_once(
        s,
        """function setSendMenuOpen(open) {
  if (open) setPopoverOpen(false);
  sendMenuPopover.hidden = !open;
  sendMenuBtn.setAttribute(\"aria-expanded\", String(open));
  sendMenuBtn.classList.toggle(\"active\", open);
  updateSendModeHint();
}
""",
        """function setSendMenuOpen(open) {
  if (open) setPopoverOpen(false);
  if (!open) closePromptManager();
  sendMenuPopover.hidden = !open;
  sendMenuBtn.setAttribute(\"aria-expanded\", String(open));
  sendMenuBtn.classList.toggle(\"active\", open);
  updateSendModeHint();
}
""",
        "send menu close resets prompt manager view",
    )

    # Replace the old static preset handler with custom/default prompt rendering.
    old_send_handler = """async function handleSendSlideTextPreset(presetId) {
  setSendMenuOpen(false);
  if (!pdfDoc) {
    showViewerToast(\"ابتدا یک فایل PDF باز کنید\", \"warn\");
    return;
  }

  const slideText = await extractCurrentSlidePlainText();
  const formatted = SA.formatSlideTextPrompt({
    presetId,
    filePage: currentPage,
    printedPage: lastPrintedPage,
    slideText,
  });

  if (!formatted.ok) {
    showViewerToast(
      \"متنی روی این صفحه یافت نشد (ممکن است اسلاید تصویری باشد؛ از «ارسال تصویر اسلاید» استفاده کنید)\",
      \"warn\",
      3600
    );
    return;
  }

  try {
    const resp = await chrome.runtime.sendMessage({
      type: \"SEND_SLIDE_TO_CHAT\",
      kind: \"text\",
      text: formatted.text,
      autoSend: quickSendAutoToggle.checked,
      slideLabel: `صفحه ${currentPage}`,
    });

    if (resp?.ok) {
      const targetLabel = resp.targetSummary?.platformLabel || \"چت\";
      showViewerToast(
        resp.autoSent
          ? `متن اسلاید به ${targetLabel} ارسال شد`
          : `متن اسلاید در کادر ${targetLabel} درج شد`,
        \"ok\"
      );
      return;
    }
  } catch {
    // Fall through to clipboard fallback
  }

  await copyTextFallback(
    formatted.text,
    \"متن اسلاید کپی شد — در کادر چت Ctrl+V بزنید\"
  );
}
"""
    new_send_handler = r'''async function handleSendSlideTextPrompt(promptId) {
  setSendMenuOpen(false);
  if (!pdfDoc) {
    showViewerToast("ابتدا یک فایل PDF باز کنید", "warn");
    return;
  }

  const prompt = slidePrompts.find((item) => item.id === promptId);
  if (!prompt) {
    showViewerToast("پرامپت انتخاب‌شده پیدا نشد.", "warn");
    return;
  }

  const slideText = await extractCurrentSlidePlainText();
  const formatted = SA.formatSlidePrompt({
    prompt: prompt.prompt,
    filePage: currentPage,
    printedPage: lastPrintedPage,
    slideText,
  });

  if (!formatted.ok) {
    showViewerToast(
      "متنی روی این صفحه یافت نشد (ممکن است اسلاید تصویری باشد؛ از «ارسال تصویر اسلاید» استفاده کنید)",
      "warn",
      3600
    );
    return;
  }

  try {
    const resp = await chrome.runtime.sendMessage({
      type: "SEND_SLIDE_TO_CHAT",
      kind: "text",
      text: formatted.text,
      autoSend: quickSendAutoToggle.checked,
      slideLabel: `صفحه ${currentPage}`,
    });

    if (resp?.ok) {
      const targetLabel = resp.targetSummary?.platformLabel || "چت";
      showViewerToast(
        resp.autoSent
          ? `پرامپت «${prompt.label}» به ${targetLabel} ارسال شد`
          : `پرامپت «${prompt.label}» در کادر ${targetLabel} درج شد`,
        "ok",
        3200
      );
      return;
    }
  } catch {
    // Fall through to clipboard fallback
  }

  await copyTextFallback(
    formatted.text,
    "متن پرامپت کپی شد — در کادر چت Ctrl+V بزنید"
  );
}
'''
    s = replace_once(s, old_send_handler, new_send_handler, "customizable slide prompt sender")

    # Ignore Auto-continue status emitted for another PDF that happens to share this AI tab.
    status_target_guard_anchor = """  if (msg.type === \"VIEWER_AUTO_CONTINUE_STATUS\") {
    if (
      currentResolvedTargetId !== null &&
      msg.aiTabId !== currentResolvedTargetId
"""
    status_target_guard_replacement = """  if (msg.type === \"VIEWER_AUTO_CONTINUE_STATUS\") {
    if (msg.fileKey && currentStorageKey && msg.fileKey !== currentStorageKey) {
      return false;
    }
    if (
      currentResolvedTargetId !== null &&
      msg.aiTabId !== currentResolvedTargetId
"""
    s = replace_once(s, status_target_guard_anchor, status_target_guard_replacement, "viewer auto-continue status PDF identity guard")

    # Keep duplicate-result navigation alive and refresh its count after Auto-continue.
    status_anchor = """      if (typeof msg.found === \"boolean\") {
        lastMatchOutcome = {
          targetTabId: msg.aiTabId,
          found: msg.found,
          label: msg.label || \"\",
        };
        setSyncStatus(
"""
    status_replacement = """      if (typeof msg.found === \"boolean\") {
        lastMatchOutcome = {
          ...(lastMatchOutcome || {}),
          targetTabId: msg.aiTabId,
          found: msg.found,
          label: msg.label || \"\",
          matchCount: Number.isSafeInteger(msg.matchCount) ? msg.matchCount : (lastMatchOutcome?.matchCount || 0),
          matchIndex: Number.isSafeInteger(msg.matchIndex) ? msg.matchIndex : (lastMatchOutcome?.matchIndex || 0),
          filePage: Number.isSafeInteger(msg.filePage) ? msg.filePage : lastMatchOutcome?.filePage,
          fileKey: typeof msg.fileKey === \"string\" ? msg.fileKey : lastMatchOutcome?.fileKey,
        };
        updateMatchNavigator(lastMatchOutcome.matchCount, lastMatchOutcome.matchIndex);
        setSyncStatus(
"""
    s = replace_once(s, status_anchor, status_replacement, "viewer refresh match navigator after auto-continue")

    # Remove old static button handler; the dynamic delegated handler above replaces it.
    old_static_handler = """sendMenuPopover.querySelectorAll(\"[data-send-preset]\").forEach((btn) => {
  btn.addEventListener(\"click\", () => {
    const presetId = btn.getAttribute(\"data-send-preset\");
    handleSendSlideTextPreset(presetId);
  });
});

"""
    s = replace_once(s, old_static_handler, "", "remove old static prompt click handlers")

    # Add scroll offset field persistence and re-sync after change.
    sync_mode_listener = """syncModeEl.addEventListener(\"change\", () => {
  saveState();
  if (pdfDoc) notifyAI(currentPage, lastPrintedPage, { userInitiated: true, force: true });
});
"""
    scroll_listener = """

scrollOffsetInput.addEventListener(\"change\", () => {
  const value = Number.parseInt(scrollOffsetInput.value, 10);
  const safeValue = Number.isSafeInteger(value)
    ? Math.min(Math.max(value, V.MIN_SCROLL_OFFSET_PX), V.MAX_SCROLL_OFFSET_PX)
    : 0;
  scrollOffsetInput.value = String(safeValue);
  chrome.storage.local.set({ syncScrollOffsetPx: safeValue }).catch(() => {});
  if (pdfDoc) notifyAI(currentPage, lastPrintedPage, { userInitiated: false, force: true });
});
"""
    s = insert_after(s, sync_mode_listener, scroll_listener, "scroll offset change listener")

    # Add the settings preference and hydrate prompt definitions at startup.
    s = replace_once(
        s,
        """      \"quickSendAutoSend\",
    ]);
    autoOpenToggle.checked = prefs.autoOpen !== false;
""",
        """      \"quickSendAutoSend\",
      \"syncScrollOffsetPx\",
      SLIDE_PROMPTS_STORAGE_KEY,
    ]);
    autoOpenToggle.checked = prefs.autoOpen !== false;
""",
        "viewer init preferences list",
    )
    s = replace_once(
        s,
        """    quickSendAutoToggle.checked = prefs.quickSendAutoSend === true;
    savedContinuePrompt = SA.resolveContinuePrompt(prefs.continuePrompt);
    continuePromptInput.value = savedContinuePrompt;
    updateSendModeHint();
""",
        """    quickSendAutoToggle.checked = prefs.quickSendAutoSend === true;
    const savedScrollOffset = Number.isSafeInteger(prefs.syncScrollOffsetPx)
      ? Math.min(Math.max(prefs.syncScrollOffsetPx, V.MIN_SCROLL_OFFSET_PX), V.MAX_SCROLL_OFFSET_PX)
      : 0;
    scrollOffsetInput.value = String(savedScrollOffset);
    savedContinuePrompt = SA.resolveContinuePrompt(prefs.continuePrompt);
    continuePromptInput.value = savedContinuePrompt;
    slidePrompts = SA.normalizeSlidePrompts(prefs[SLIDE_PROMPTS_STORAGE_KEY]);
    renderSlidePromptButtons();
    updateMatchNavigator(0, 0);
    updateSendModeHint();
    chrome.storage.local.set({ [SLIDE_PROMPTS_STORAGE_KEY]: slidePrompts }).catch(() => {});
""",
        "viewer init preferences hydrate prompt and scroll settings",
    )
    return s


def patch_content_ai(s: str) -> str:
    # A previous highlight may still be fading when generation starts. Defer every
    # restoration write until streaming has stopped, rather than touching a live node.
    old_highlight = """  function highlightElement(el) {
    if (!el) return;

    let state = highlightStateMap.get(el);
    if (state) {
      clearTimeout(state.fadeTimer);
      clearTimeout(state.restoreTimer);
    } else {
      state = {
        prevTransition: el.style.transition,
        prevBg: el.style.backgroundColor,
        prevRadius: el.style.borderRadius,
        fadeTimer: null,
        restoreTimer: null,
      };
      highlightStateMap.set(el, state);
    }

    el.style.transition = \"background-color 0.35s ease\";
    el.style.backgroundColor = \"rgba(255, 224, 102, 0.32)\";
    el.style.borderRadius = \"6px\";

    state.fadeTimer = setTimeout(() => {
      el.style.backgroundColor = state.prevBg;
      state.restoreTimer = setTimeout(() => {
        el.style.transition = state.prevTransition;
        el.style.borderRadius = state.prevRadius;
        highlightStateMap.delete(el);
      }, 350);
    }, 1500);
  }
"""
    new_highlight = r'''  function highlightElement(el) {
    if (!el || !el.isConnected || isAIGenerating()) return;

    let state = highlightStateMap.get(el);
    if (state) {
      clearTimeout(state.fadeTimer);
      clearTimeout(state.restoreTimer);
    } else {
      state = {
        prevTransition: el.style.transition,
        prevBg: el.style.backgroundColor,
        prevRadius: el.style.borderRadius,
        fadeTimer: null,
        restoreTimer: null,
      };
      highlightStateMap.set(el, state);
    }

    el.style.transition = "background-color 0.35s ease";
    el.style.backgroundColor = "rgba(255, 224, 102, 0.32)";
    el.style.borderRadius = "6px";

    const restoreWhenIdle = () => {
      if (!el.isConnected) {
        highlightStateMap.delete(el);
        return;
      }
      // Do not write to the AI's live response DOM while it is generating.
      if (isAIGenerating()) {
        state.restoreTimer = setTimeout(restoreWhenIdle, 500);
        return;
      }
      el.style.backgroundColor = state.prevBg;
      state.restoreTimer = setTimeout(() => {
        if (isAIGenerating()) {
          state.restoreTimer = setTimeout(restoreWhenIdle, 500);
          return;
        }
        el.style.transition = state.prevTransition;
        el.style.borderRadius = state.prevRadius;
        highlightStateMap.delete(el);
      }, 350);
    };

    state.fadeTimer = setTimeout(restoreWhenIdle, 1500);
  }
'''
    s = replace_once(s, old_highlight, new_highlight, "defer highlight style restoration while generating")

    # Count matches across semantic and fallback nodes, then sort by actual DOM order.
    old_find_all = """  function findAllMatches(matcherFn, { checkPrefixOnly = false, root = document } = {}) {
    const roots = root === document ? getAiMessageContainers() : [root];
    const scanRoots = roots.length > 0 ? roots : [document];

    // Pass 1: Semantic headings, paragraphs, list items, bold spans (fast)
    const semanticCandidates = collectCandidates(
      scanRoots,
      SEMANTIC_CANDIDATE_SELECTOR
    );
    let results = scanCandidatesWithMatcher(semanticCandidates, matcherFn, {
      checkPrefixOnly,
      isFallbackTags: false,
    });

    // Pass 2: Fallback to div/span ONLY if semantic pass found nothing
    if (results.length === 0) {
      const fallbackCandidates = collectCandidates(
        scanRoots,
        FALLBACK_CANDIDATE_SELECTOR
      );
      results = scanCandidatesWithMatcher(fallbackCandidates, matcherFn, {
        checkPrefixOnly,
        isFallbackTags: true,
      });
    }

    debugLog("Match search:", {
      roots: scanRoots.length,
      matched: results.length,
    });

    return results;
  }
"""
    new_find_all = r'''  function findAllMatches(matcherFn, { checkPrefixOnly = false, root = document } = {}) {
    const roots = root === document ? getAiMessageContainers() : [root];
    const scanRoots = roots.length > 0 ? roots : [document];

    const semanticCandidates = collectCandidates(
      scanRoots,
      SEMANTIC_CANDIDATE_SELECTOR
    );
    const semanticResults = scanCandidatesWithMatcher(semanticCandidates, matcherFn, {
      checkPrefixOnly,
      isFallbackTags: false,
    });

    // Always scan div/span too: a semantic result must not hide another valid
    // heading rendered by a provider inside a non-semantic wrapper.
    const fallbackCandidates = collectCandidates(
      scanRoots,
      FALLBACK_CANDIDATE_SELECTOR
    );
    const fallbackResults = scanCandidatesWithMatcher(fallbackCandidates, matcherFn, {
      checkPrefixOnly,
      isFallbackTags: true,
    });

    const byElement = new Map();
    for (const entry of [...semanticResults, ...fallbackResults]) {
      const existing = byElement.get(entry.item);
      if (!existing) {
        byElement.set(entry.item, { ...entry });
      } else if (entry.exact && !existing.exact) {
        existing.exact = true;
      }
    }

    const results = Array.from(byElement.values());
    results.sort((a, b) => {
      if (a.item === b.item || !a.item?.compareDocumentPosition) return 0;
      const position = a.item.compareDocumentPosition(b.item);
      if (position & 4) return -1; // b follows a, so a is earlier in DOM order.
      if (position & 2) return 1;
      return 0;
    });

    debugLog("Match search:", {
      roots: scanRoots.length,
      semanticMatches: semanticResults.length,
      fallbackMatches: fallbackResults.length,
      matched: results.length,
    });

    return results;
  }
'''
    s = replace_once(s, old_find_all, new_find_all, "collect all semantic and fallback slide matches in DOM order")

    # State for scroll offset applied to this conversation's current PDF sync.
    s = replace_once(
        s,
        """  let latestSyncMsg = null;
  let autoContinueRetryTimer = null;
""",
        """  let latestSyncMsg = null;
  const latestSyncByFileKey = new Map();
  let activeScrollOffsetPx = 0;
  let autoContinueRetryTimer = null;
""",
        "content scroll offset state",
    )

    # Drop old PDF snapshots when the AI site's SPA switches conversations.
    s = replace_once(
        s,
        """      latestSyncMsg = null;
      debugLog(\"Conversation changed; reset Auto-continue policy state.\");
""",
        """      latestSyncMsg = null;
      latestSyncByFileKey.clear();
      debugLog(\"Conversation changed; reset Auto-continue policy state.\");
""",
        "content PDF snapshot reset on conversation change",
    )

    # Add helper to normalize and collect the first result consistently.
    resolve_anchor = """  function resolveMatch({ filePage, printedPage, mode, offset }) {
"""
    match_builder = r'''  function buildResolvedMatch(matches, label, targetNum, requestedIndex = 0) {
    const elements = Array.isArray(matches)
      ? matches.map((entry) => entry?.item).filter((el) => el && el.isConnected)
      : [];
    const safeIndex = elements.length
      ? Math.min(Math.max(Number.isSafeInteger(requestedIndex) ? requestedIndex : 0, 0), elements.length - 1)
      : 0;
    return {
      el: elements[safeIndex] || null,
      label,
      targetNum,
      matches: elements,
      matchCount: elements.length,
      matchIndex: safeIndex,
    };
  }

'''
    s = insert_before(s, resolve_anchor, match_builder, "content match result builder")

    old_resolve = """  function resolveMatch({ filePage, printedPage, mode, offset }) {
    const safeOffset = Number.isSafeInteger(offset) ? offset : 0;
    const rawTarget = filePage + safeOffset;
    const targetNum = M.toSafeSlideNum(rawTarget);
    const offsetStr = safeOffset
      ? ` (${filePage}${safeOffset > 0 ? \"+\" : \"\"}${safeOffset})`
      : \"\";

    if (mode === \"in_file\") {
      if (targetNum === null) {
        return { el: null, label: `شماره نامعتبر: ${rawTarget}`, targetNum: null };
      }
      const matches = findAllMatches(
        (_sample, fullText) => ({
          matched: M.matchInFileLabel(fullText, targetNum),
          exact: true,
        }),
        { checkPrefixOnly: false }
      );
      const el = M.pickBestCandidate(matches, targetNum, { preferLatest: true });
      return { el, label: `در فایل: ${targetNum}${offsetStr}`, targetNum };
    }

    if (mode === \"printed\") {
      const safePrinted = M.toSafeSlideNum(printedPage);
      if (safePrinted === null) {
        return {
          el: null,
          label: `شماره چاپ‌شده روی صفحه ${filePage} پیدا نشد`,
          targetNum: null,
        };
      }

      let matches = findAllMatches(
        (_sample, fullText) => ({
          matched: M.matchInFileLabel(fullText, safePrinted),
          exact: true,
        }),
        { checkPrefixOnly: false }
      );

      if (matches.length === 0) {
        matches = findAllMatches(
          (sample) => M.matchSlidePrefix(sample, safePrinted),
          { checkPrefixOnly: true }
        );
      }

      const el = M.pickBestCandidate(matches, targetNum ?? safePrinted, {
        preferLatest: true,
      });
      return {
        el,
        label: `شماره روی اسلاید: ${safePrinted}`,
        targetNum: safePrinted,
      };
    }

    // Default: slide_prefix
    if (targetNum === null) {
      return { el: null, label: `شماره نامعتبر: ${rawTarget}`, targetNum: null };
    }

    const matches = findAllMatches(
      (sample) => M.matchSlidePrefix(sample, targetNum),
      { checkPrefixOnly: true }
    );
    const el = M.pickBestCandidate(matches, targetNum, {
      printedPage: M.toSafeSlideNum(printedPage),
      preferLatest: true,
    });

    return { el, label: `اسلاید ${targetNum}${offsetStr}`, targetNum };
  }
"""
    new_resolve = r'''  function resolveMatch({ filePage, printedPage, mode, offset, matchIndex = 0 }) {
    const safeOffset = Number.isSafeInteger(offset) ? offset : 0;
    const rawTarget = filePage + safeOffset;
    const targetNum = M.toSafeSlideNum(rawTarget);
    const offsetStr = safeOffset
      ? ` (${filePage}${safeOffset > 0 ? "+" : ""}${safeOffset})`
      : "";

    if (mode === "in_file") {
      if (targetNum === null) {
        return buildResolvedMatch([], `شماره نامعتبر: ${rawTarget}`, null, 0);
      }
      const matches = findAllMatches(
        (_sample, fullText) => ({
          matched: M.matchInFileLabel(fullText, targetNum),
          exact: true,
        }),
        { checkPrefixOnly: false }
      );
      return buildResolvedMatch(matches, `در فایل: ${targetNum}${offsetStr}`, targetNum, matchIndex);
    }

    if (mode === "printed") {
      const safePrinted = M.toSafeSlideNum(printedPage);
      if (safePrinted === null) {
        return buildResolvedMatch(
          [],
          `شماره چاپ‌شده روی صفحه ${filePage} پیدا نشد`,
          null,
          0
        );
      }

      let matches = findAllMatches(
        (_sample, fullText) => ({
          matched: M.matchInFileLabel(fullText, safePrinted),
          exact: true,
        }),
        { checkPrefixOnly: false }
      );

      if (matches.length === 0) {
        matches = findAllMatches(
          (sample) => M.matchSlidePrefix(sample, safePrinted),
          { checkPrefixOnly: true }
        );
      }

      return buildResolvedMatch(
        matches,
        `شماره روی اسلاید: ${safePrinted}`,
        safePrinted,
        matchIndex
      );
    }

    // Default: slide_prefix. The first DOM-order result is the default target.
    if (targetNum === null) {
      return buildResolvedMatch([], `شماره نامعتبر: ${rawTarget}`, null, 0);
    }

    const matches = findAllMatches(
      (sample) => M.matchSlidePrefix(sample, targetNum),
      { checkPrefixOnly: true }
    );

    return buildResolvedMatch(
      matches,
      `اسلاید ${targetNum}${offsetStr}`,
      targetNum,
      matchIndex
    );
  }
'''
    s = replace_once(s, old_resolve, new_resolve, "content resolveMatch all occurrences")

    # The scroll offset is additive to the original 52px baseline.
    s = replace_once(
        s,
        """  function scrollToWithOffset(el, offsetPx = SCROLL_TOP_OFFSET) {
""",
        """  function scrollToWithOffset(
    el,
    offsetPx = SCROLL_TOP_OFFSET + activeScrollOffsetPx
  ) {
""",
        "content dynamic scroll offset",
    )

    # Sync renderer now reports all matches, always defaults to index 0, and never mutates
    # AI response styles while that provider is streaming.
    old_perform = """  function performSync(msg, toastPrefix = \"\") {
    const { el, label, targetNum } = resolveMatch(msg);
    debugLog(\"Sync resolved:\", {
      filePage: msg.filePage,
      mode: msg.mode,
      label,
      found: Boolean(el),
    });

    if (el) {
      scrollToWithOffset(el);
      highlightElement(el);
      const preview = M.normalizeText(getCleanTextContent(el)).slice(0, 44);
      showToast(`✓ ${toastPrefix}${label} ← «${preview}»`, true);
    } else {
      showToast(`پیدا نشد: ${label}`, false);
    }

    return { el, label, targetNum };
  }
"""
    new_perform = r'''  function performSync(msg, toastPrefix = "", requestedMatchIndex = 0) {
    const scrollOffset = Number.isSafeInteger(msg.scrollOffsetPx)
      ? Math.min(Math.max(msg.scrollOffsetPx, V.MIN_SCROLL_OFFSET_PX), V.MAX_SCROLL_OFFSET_PX)
      : 0;
    activeScrollOffsetPx = scrollOffset;

    const resolved = resolveMatch({ ...msg, matchIndex: requestedMatchIndex });
    const {
      el,
      label,
      targetNum,
      matchCount = 0,
      matchIndex = 0,
    } = resolved;
    debugLog("Sync resolved:", {
      filePage: msg.filePage,
      mode: msg.mode,
      label,
      found: Boolean(el),
      matchCount,
      matchIndex,
    });

    if (el) {
      scrollToWithOffset(el);
      // Do not touch style/HTML attributes of a live response while the AI is streaming.
      if (!isAIGenerating()) {
        highlightElement(el);
      }
      const preview = M.normalizeText(getCleanTextContent(el)).slice(0, 44);
      const occurrenceNote = matchCount > 1
        ? ` • ${matchCount} مورد پیدا شد؛ مورد ${matchIndex + 1} نمایش داده شد`
        : "";
      showToast(`✓ ${toastPrefix}${label} ← «${preview}»${occurrenceNote}`, true);
    } else {
      showToast(`پیدا نشد: ${label}`, false);
    }

    return { el, label, targetNum, matchCount, matchIndex };
  }
'''
    s = replace_once(s, old_perform, new_perform, "content performSync occurrence toast and safe highlight")

    # Extend SYNC_TO_PAGE reply, and add an indexed-occurrence message.
    s = replace_once(
        s,
        """      const { el, label, targetNum } = performSync(payload);
      scheduleHeadingAnnotation();
      maybeAutoContinue(payload, el, targetNum).catch(() => {});

      sendResponse({
        ok: true,
        found: Boolean(el),
        label,
        targetNum,
        platform: getPlatform(),
      });
      return false;
    }

    if (msg.type === \"INSERT_SLIDE_CONTENT\") {
""",
        """      if (payload.fileKey) {
        latestSyncByFileKey.set(payload.fileKey, payload);
        while (latestSyncByFileKey.size > 20) {
          const oldestKey = latestSyncByFileKey.keys().next().value;
          latestSyncByFileKey.delete(oldestKey);
        }
      }
      const syncResult = performSync(payload, \"\", 0);
      scheduleHeadingAnnotation();
      maybeAutoContinue(payload, syncResult.el, syncResult.targetNum).catch(() => {});

      sendResponse({
        ok: true,
        found: Boolean(syncResult.el),
        label: syncResult.label,
        targetNum: syncResult.targetNum,
        matchCount: syncResult.matchCount,
        matchIndex: syncResult.matchIndex,
        platform: getPlatform(),
      });
      return false;
    }

    if (msg.type === \"SELECT_SYNC_MATCH\") {
      const matchSource = msg.fileKey
        ? latestSyncByFileKey.get(msg.fileKey)
        : latestSyncMsg;
      if (
        !matchSource ||
        !Number.isSafeInteger(msg.matchIndex) ||
        msg.matchIndex < 0 ||
        msg.matchIndex > 1000 ||
        (msg.fileKey && matchSource.fileKey && msg.fileKey !== matchSource.fileKey)
      ) {
        sendResponse({ ok: false, reason: \"invalid_or_stale_match_selection\" });
        return false;
      }
      const selected = performSync(matchSource, \"\", msg.matchIndex);
      sendResponse({
        ok: Boolean(selected.el),
        found: Boolean(selected.el),
        label: selected.label,
        targetNum: selected.targetNum,
        matchCount: selected.matchCount,
        matchIndex: selected.matchIndex,
      });
      return false;
    }

    if (msg.type === \"INSERT_SLIDE_CONTENT\") {
""",
        "content indexed match message listener",
    )

    # Relay the final duplicate-match selection through the Auto-continue status channel.
    s = replace_once(
        s,
        """      phase: "running",
      maxSlide: maxSlideBefore,
    });
""",
        """      phase: "running",
      maxSlide: maxSlideBefore,
      filePage: msg.filePage,
      fileKey: msg.fileKey,
    });
""",
        "content running Auto-continue status PDF identity",
    )
    s = replace_once(
        s,
        """        found: finalSync ? Boolean(finalSync.el) : null,
        label: finalSync?.label || "",
      });
""",
        """        found: finalSync ? Boolean(finalSync.el) : null,
        label: finalSync?.label || "",
        matchCount: finalSync?.matchCount ?? 0,
        matchIndex: finalSync?.matchIndex ?? 0,
        filePage: latestSyncMsg?.filePage ?? msg.filePage,
        fileKey: latestSyncMsg?.fileKey ?? msg.fileKey,
      });
""",
        "content idle Auto-continue status match metadata",
    )
    return s


def patch_tab_binding(s: str) -> str:
    old = """        label: typeof msg.label === \"string\" ? msg.label.slice(0, 120) : \"\",\n      },\n"""
    new = """        label: typeof msg.label === \"string\" ? msg.label.slice(0, 120) : \"\",\n        matchCount:\n          typeof msg.matchCount === \"number\" && Number.isSafeInteger(msg.matchCount)\n            ? Math.min(Math.max(msg.matchCount, 0), 1000)\n            : null,\n        matchIndex:\n          typeof msg.matchIndex === \"number\" && Number.isSafeInteger(msg.matchIndex)\n            ? Math.min(Math.max(msg.matchIndex, 0), 999)\n            : 0,\n        filePage:\n          typeof msg.filePage === \"number\" && V.isSafeIntInRange(msg.filePage, V.MIN_PAGE, V.MAX_PAGE)\n            ? msg.filePage\n            : null,\n        fileKey: typeof msg.fileKey === \"string\" ? msg.fileKey.slice(0, 128) : null,\n      },\n"""
    return replace_once(s, old, new, "tab binding auto-continue status occurrence metadata")


def patch_background(s: str) -> str:
    handler = r'''async function handleSelectSyncMatch(rawMsg, sender) {
  if (!V.isTrustedViewerSender(sender, chrome.runtime.id, VIEWER_URL)) {
    return { ok: false, reason: "untrusted_sender" };
  }
  if (
    !Number.isSafeInteger(rawMsg.matchIndex) ||
    rawMsg.matchIndex < 0 ||
    rawMsg.matchIndex > 1000 ||
    typeof rawMsg.fileKey !== "string" ||
    rawMsg.fileKey.length < 1 ||
    rawMsg.fileKey.length > 128
  ) {
    return { ok: false, reason: "invalid_match_selection" };
  }

  const viewerTabId = typeof sender?.tab?.id === "number" ? sender.tab.id : null;
  if (viewerTabId === null) return { ok: false, reason: "missing_viewer_tab_id" };

  const [aiTabs, session] = await Promise.all([
    queryUniqueAiTabs(),
    readSessionState(),
  ]);
  const binding = TB.normalizeBinding(session.bindingsByViewerTab[String(viewerTabId)]);
  let target = null;

  if (binding.mode === "pinned") {
    const pinned = TB.resolveTargetForViewer({ binding, aiTabs, lastActiveAiTabId: session.lastActiveAiTabId });
    if (!pinned.ok || !pinned.target) {
      return { ok: false, reason: pinned.reason || "pinned_tab_closed" };
    }
    target = pinned.target;
  } else {
    // Prefer the AI tab that was actually selected for this exact PDF, not the
    // most recently-focused AI tab (which may belong to another open PDF).
    if (binding.lastResolvedFileKey === rawMsg.fileKey && binding.lastResolvedAiTabId !== null) {
      target = aiTabs.find((tab) => tab.id === binding.lastResolvedAiTabId) || null;
    }
    if (!target && Number.isSafeInteger(rawMsg.targetTabId)) {
      target = aiTabs.find((tab) => tab.id === rawMsg.targetTabId) || null;
    }
    if (!target) {
      const resolved = TB.resolveTargetForViewer({ binding, aiTabs, lastActiveAiTabId: session.lastActiveAiTabId });
      if (resolved.ok) target = resolved.target;
    }
  }

  if (!target) return { ok: false, reason: "no_ai_tab" };

  try {
    const result = await chrome.tabs.sendMessage(target.id, {
      type: "SELECT_SYNC_MATCH",
      matchIndex: rawMsg.matchIndex,
      fileKey: rawMsg.fileKey,
    });
    return {
      ...(result && typeof result === "object" ? result : { ok: false }),
      targetTabId: target.id,
      targetSummary: TB.formatAiTabSummary(target),
      result: result && typeof result === "object" ? result : null,
    };
  } catch (err) {
    return {
      ok: false,
      targetTabId: target.id,
      targetSummary: TB.formatAiTabSummary(target),
      reason: err?.message || "message_delivery_failed",
    };
  }
}

'''
    s = replace_once(
        s,
        '''    mode: payload.mode,
    offset: payload.offset,
    userInitiated: payload.userInitiated,
''',
        '''    mode: payload.mode,
    offset: payload.offset,
    scrollOffsetPx: payload.scrollOffsetPx,
    userInitiated: payload.userInitiated,
''',
        "background forward scroll offset",
    )
    s = insert_before(s, "async function handleSendSlideToChat(rawMsg, sender) {", handler, "background select match handler")
    s = insert_before(
        s,
        """  if (msg.type === \"GET_AI_TABS\") {
""",
        """  if (msg.type === \"SELECT_SYNC_MATCH\") {
    handleSelectSyncMatch(msg, sender)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, reason: \"internal_error\" }));
    return true;
  }

""",
        "background select match message route",
    )
    return s


def patch_tests(slide_actions_tests: str, validation_tests: str, background_tests: str, tab_binding_tests: str) -> tuple[str, str, str, str]:
    prompt_tests = r'''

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
'''
    s = slide_actions_tests.rstrip() + prompt_tests + "\n"

    scroll_tests = r'''

test("validatePageChangedMessage accepts positive and negative scrollOffsetPx", () => {
  const positive = V.validatePageChangedMessage({ filePage: 1, scrollOffsetPx: 5 });
  const negative = V.validatePageChangedMessage({ filePage: 1, scrollOffsetPx: -12 });
  const defaulted = V.validatePageChangedMessage({ filePage: 1 });

  assert.equal(positive.ok, true);
  assert.equal(positive.data.scrollOffsetPx, 5);
  assert.equal(negative.ok, true);
  assert.equal(negative.data.scrollOffsetPx, -12);
  assert.equal(defaulted.ok, true);
  assert.equal(defaulted.data.scrollOffsetPx, 0);

  const baseSignature = V.buildSyncSignature({ filePage: 1, scrollOffsetPx: 0 });
  const adjustedSignature = V.buildSyncSignature({ filePage: 1, scrollOffsetPx: 5 });
  assert.notEqual(baseSignature, adjustedSignature);
});

test("validatePageChangedMessage rejects unsafe scrollOffsetPx values", () => {
  assert.equal(V.validatePageChangedMessage({ filePage: 1, scrollOffsetPx: 501 }).reason, "invalid_scroll_offset");
  assert.equal(V.validatePageChangedMessage({ filePage: 1, scrollOffsetPx: -501 }).reason, "invalid_scroll_offset");
  assert.equal(V.validatePageChangedMessage({ filePage: 1, scrollOffsetPx: "5" }).reason, "invalid_scroll_offset");
});
'''
    validation_tests = validation_tests.rstrip() + scroll_tests + "\n"

    background_match_test = r'''

test("background routes SELECT_SYNC_MATCH to the PDF's pinned AI tab", async () => {
  const viewerUrl = "chrome-extension://test-ext-id/viewer.html?file=file%3A%2F%2F%2Fslides.pdf";
  const h = createMockBackgroundHarness({
    initialTabs: [
      { id: 2, active: false, url: "https://gemini.google.com/app/1", title: "Gemini" },
      { id: 3, active: true, url: "https://claude.ai/chat/2", title: "Claude" },
      { id: 50, active: false, url: viewerUrl, title: "slides.pdf" },
    ],
  });

  const pinned = await h.dispatchMessage(
    { type: "SET_TARGET_TAB", mode: "pinned", targetTabId: 2 },
    { id: h.EXT_ID, url: viewerUrl, tab: { id: 50 } }
  );
  assert.equal(pinned.ok, true);

  const response = await h.dispatchMessage(
    { type: "SELECT_SYNC_MATCH", matchIndex: 1, targetTabId: 3, fileKey: "pdfStateV3_test" },
    { id: h.EXT_ID, url: viewerUrl, tab: { id: 50 } }
  );

  assert.equal(response.ok, true);
  assert.equal(response.targetTabId, 2);
  assert.equal(h.calls.tabsSendMessage.length, 1);
  assert.equal(h.calls.tabsSendMessage[0].tabId, 2);
  assert.equal(h.calls.tabsSendMessage[0].payload.type, "SELECT_SYNC_MATCH");
  assert.equal(h.calls.tabsSendMessage[0].payload.matchIndex, 1);
});
'''
    background_tests = background_tests.rstrip() + background_match_test + "\n"

    status_metadata_test = r'''

test("validateAutoContinueStatusMessage preserves duplicate-match metadata safely", () => {
  const valid = TB.validateAutoContinueStatusMessage({
    phase: "idle",
    maxSlide: 12,
    found: true,
    matchCount: 3,
    matchIndex: 2,
    filePage: 8,
    fileKey: "pdfStateV3_test",
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.data.matchCount, 3);
  assert.equal(valid.data.matchIndex, 2);
  assert.equal(valid.data.filePage, 8);
  assert.equal(valid.data.fileKey, "pdfStateV3_test");

  const unsafe = TB.validateAutoContinueStatusMessage({
    phase: "idle", matchCount: 999999, matchIndex: -4, filePage: "8", fileKey: "x".repeat(200),
  });
  assert.equal(unsafe.ok, true);
  assert.equal(unsafe.data.matchCount, 1000);
  assert.equal(unsafe.data.matchIndex, 0);
  assert.equal(unsafe.data.filePage, null);
  assert.equal(unsafe.data.fileKey.length, 128);
});
'''
    tab_binding_tests = tab_binding_tests.rstrip() + status_metadata_test + "\n"
    return s, validation_tests, background_tests, tab_binding_tests


def main() -> int:
    required = [
        "src/shared/slide-actions.js",
        "src/shared/validation.js",
        "viewer.html",
        "viewer.js",
        "content-ai.js",
        "background.js",
        "tests/slide-actions.test.cjs",
        "tests/validation.test.cjs",
        "tests/background.test.cjs",
        "src/shared/tab-binding.js",
        "tests/tab-binding.test.cjs",
    ]
    paths = {rel: require_file(rel) for rel in required}
    original = {rel: path.read_text(encoding="utf-8") for rel, path in paths.items()}

    # Work in memory first. If any anchor is different, no file is changed.
    updated = dict(original)
    updated["src/shared/slide-actions.js"] = patch_slide_actions(updated["src/shared/slide-actions.js"])
    updated["src/shared/validation.js"] = patch_validation(updated["src/shared/validation.js"])
    updated["viewer.html"] = patch_viewer_html(updated["viewer.html"])
    updated["viewer.js"] = patch_viewer_js(updated["viewer.js"])
    updated["content-ai.js"] = patch_content_ai(updated["content-ai.js"])
    updated["background.js"] = patch_background(updated["background.js"])
    updated["src/shared/tab-binding.js"] = patch_tab_binding(updated["src/shared/tab-binding.js"])
    (
        updated["tests/slide-actions.test.cjs"],
        updated["tests/validation.test.cjs"],
        updated["tests/background.test.cjs"],
        updated["tests/tab-binding.test.cjs"],
    ) = patch_tests(
        updated["tests/slide-actions.test.cjs"],
        updated["tests/validation.test.cjs"],
        updated["tests/background.test.cjs"],
        updated["tests/tab-binding.test.cjs"],
    )

    changed = [rel for rel in required if updated[rel] != original[rel]]
    if not changed:
        print("هیچ تغییری لازم نبود؛ فایل‌ها از قبل با Patch مطابقت دارند.")
        return 0

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup_dir = ROOT / f".ai-slide-sync-backup-{stamp}"
    backup_dir.mkdir(parents=True, exist_ok=False)
    for rel in changed:
        backup = backup_dir / rel
        backup.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(paths[rel], backup)

    for rel in changed:
        paths[rel].write_text(updated[rel], encoding="utf-8", newline="\n")

    print("Patch با موفقیت اعمال شد.")
    print(f"نسخه پشتیبان: {backup_dir.name}")
    print("فایل‌های تغییرکرده:")
    for rel in changed:
        print(f"  - {rel}")
    print("\nاکنون اجرا کنید:")
    print("  npm test")
    print("  git diff --check")
    print("سپس تغییرات UI را در Chrome روی چند سرویس و چند نتیجه هم‌زمان بررسی کنید.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"خطا: {exc}", file=sys.stderr)
        print("هیچ فایلی نوشته نشده است (اعتبارسنجی پیش از نوشتن انجام می‌شود).", file=sys.stderr)
        raise SystemExit(1)
