const SCROLL_TOP_OFFSET = 52; // فاصله تیتر تا لبه بالای صفحه (پیکسل)
const AUTO_CONTINUE_PROMPT = "ادامه بده";
// مقدار 2 یعنی وقتی تا حداکثر 2 اسلاید مانده به آخر آخرین پیام رسیدیم (۳ اسلاید پایانی: max-2، max-1، max)
const AUTO_CONTINUE_REMAINING = 2;
const GENERATION_START_TIMEOUT_MS = 12000;
const GENERATION_MAX_WAIT_MS = 180000;

let latestSyncMsg = null;
let autoContinueInFlight = false;
let lastTriggeredMaxSlide = null;

function normalizeText(str) {
  return (str || "")
    .replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d))
    .replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d))
    .replace(/\u200c/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getPlatform() {
  const host = location.hostname.toLowerCase();

  if (host === "gemini.google.com") return "gemini";

  if (host === "chatgpt.com" || host === "chat.openai.com") return "chatgpt";

  if (host === "claude.ai") return "claude";

  if (host === "chat.deepseek.com") return "deepseek";

  return "unknown";
}

function isVisible(el) {
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


function findAllMatches(regex, checkPrefixOnly = false, root = document) {
  const roots =
    root === document ? getAiMessageContainers() : [root];

  const scanRoots = roots.length > 0 ? roots : [document];

  const candidateSelector = [
    "h1", "h2", "h3", "h4", "h5", "h6",
    "[role='heading']",
    "p", "li", "strong", "b",
    "div", "span"
  ].join(", ");

  const excludedSelector = [
    "pre",
    "code",
    ".md-code-block",
    ".code-block",
    "nav",
    "header",
    "footer",
    "button",
    "textarea",
    "input",
    "[hidden]",
    "[aria-hidden='true']",
    "[role='menu']",
    "[role='dialog']",
    ".ds-think-content",
    "[class*='ds-think']"
  ].join(", ");

  const userSelector = [
    "user-query",
    "[data-message-author-role='user']",
    "[data-conversation-role='user']",
    "[data-testid='user-message']",
    "[data-user-message-bubble='true']",
    ".ds-user-message",
    ".font-user-message"
  ].join(", ");

  const candidates = new Set();

  for (const scanRoot of scanRoots) {
    if (!scanRoot) continue;

    if (
      scanRoot.nodeType === 1 &&
      scanRoot.matches(candidateSelector)
    ) {
      candidates.add(scanRoot);
    }

    scanRoot.querySelectorAll(candidateSelector).forEach((el) => {
      candidates.add(el);
    });
  }

  const matchedElements = [];

  for (const el of candidates) {
    if (el.id === "ai-slide-sync-toast") continue;

    if (el.closest(userSelector)) continue;

    if (el.closest(excludedSelector)) continue;

    // ابتدا textContent؛ در صورت نیاز innerText
    const rawText =
      (el.textContent || "").trim() ||
      (el.innerText || "").trim();

    const fullText = normalizeText(rawText);

    if (!fullText) continue;

    // در حالت تشخیص تیتر، فقط ابتدای متن اهمیت دارد.
    const sample = checkPrefixOnly
      ? fullText.slice(0, 160)
      : fullText;

    if (!checkPrefixOnly && fullText.length > 350) {
      continue;
    }

    if (!regex.test(sample)) continue;

    if (!isVisible(el)) continue;

    matchedElements.push(el);
  }

  const matchedSet = new Set(matchedElements);

  // حذف والدهایی که فرزندشان نیز تطبیق واقعی دارد.
  // چون span و div هم در candidateSelector هستند،
  // دیگر عنصر منطبق صرفاً به‌خاطر نوع تگ از دست نمی‌رود.
  const leafMatches = matchedElements.filter((el) => {
    return !Array.from(el.children).some((child) =>
      matchedSet.has(child)
    );
  });

  // برای اسکرول، ترجیحاً خود تیتر یا پاراگراف را برگردان.
  const targets = new Set();

  for (const el of leafMatches) {
    const block = el.closest(
      "h1, h2, h3, h4, h5, h6, p, li, [role='heading']"
    );

    targets.add(block || el);
  }

  const result = Array.from(targets);

  console.info(
    "[AI Slide Sync] Match search:",
    {
      roots: scanRoots.length,
      candidates: candidates.size,
      matched: result.length,
      target: regex.source
    }
  );

  return result;
}



function makeSlidePrefixRegex(num) {
  return new RegExp(
    `^[^\\w\\d\\u0600-\\u06FF]*(?:اسلاید|صفحه|slide)\\s*(?:شماره\\s*)?[:：#\\-–—]?\\s*${num}(?!\\d)`,
    "i"
  );
}


function makeInFileRegex(num) {
  return new RegExp(
    `(?:شماره\\s*)?(?:اسلاید|صفحه)\\s*در\\s*فایل\\s*[:：\\-]?\\s*${num}(?!\\d)`,
  );
}


function extractLeadingSlideNum(el) {
  const text = normalizeText(el.textContent).slice(0, 160);

  const m = text.match(
    /^[^\w\d\u0600-\u06FF]*(?:اسلاید|صفحه|slide)\s*(?:شماره\s*)?[:：#\-–—]?\s*(\d+)/i
  );

  return m ? parseInt(m[1], 10) : null;
}


function extractInFileSlideNum(el) {
  const text = normalizeText(el.textContent);
  if (text.length > 350) return null;
  const m = text.match(
    /(?:شماره\s*)?(?:اسلاید|صفحه)\s*در\s*فایل\s*[:：\-]?\s*(\d+)/,
  );
  return m ? parseInt(m[1], 10) : null;
}

function extractSlideNumByMode(el, mode) {
  if (mode === "in_file") return extractInFileSlideNum(el);
  if (mode === "printed")
    return extractInFileSlideNum(el) ?? extractLeadingSlideNum(el);
  return extractLeadingSlideNum(el);
}

function pickClosestBySlideNum(matches, targetNum) {
  if (matches.length <= 1) return matches[0] || null;

  let bestEl = matches[0];
  let bestDist = Infinity;

  for (const el of matches) {
    const num = extractLeadingSlideNum(el);
    if (num === null) continue;
    const dist = Math.abs(num - targetNum);
    if (dist < bestDist) {
      bestDist = dist;
      bestEl = el;
    }
  }
  return bestEl;
}

function resolveMatch({ filePage, printedPage, mode, offset }) {
  const targetNum = filePage + (Number(offset) || 0);
  const offsetStr = offset
    ? ` (${filePage}${offset > 0 ? "+" : ""}${offset})`
    : "";

  if (mode === "in_file") {
    const matches = findAllMatches(makeInFileRegex(targetNum), false);
    const el = pickClosestBySlideNum(matches, targetNum);
    return { el, label: `در فایل: ${targetNum}${offsetStr}`, targetNum };
  }

  if (mode === "printed") {
    if (!printedPage) {
      return {
        el: null,
        label: `شماره چاپ‌شده روی صفحه ${filePage} پیدا نشد`,
        targetNum: null,
      };
    }
    let matches = findAllMatches(makeInFileRegex(printedPage), false);
    if (matches.length === 0) {
      matches = findAllMatches(makeSlidePrefixRegex(printedPage), true);
    }
    const el = pickClosestBySlideNum(matches, targetNum);
    return {
      el,
      label: `شماره روی اسلاید: ${printedPage}`,
      targetNum: printedPage,
    };
  }

  const matches = findAllMatches(makeSlidePrefixRegex(targetNum), true);
  let el = matches[0] || null;

  if (matches.length > 1 && printedPage) {
    const printedRegex = makeInFileRegex(printedPage);
    const exactWithPrinted = matches.find((m) =>
      printedRegex.test(normalizeText(m.textContent)),
    );
    if (exactWithPrinted) el = exactWithPrinted;
  }

  return { el, label: `اسلاید ${targetNum}${offsetStr}`, targetNum };
}

function highlightElement(el) {
  const prevTransition = el.style.transition;
  const prevBg = el.style.backgroundColor;
  const prevRadius = el.style.borderRadius;

  el.style.transition = "background-color 0.35s ease";
  el.style.backgroundColor = "rgba(255, 224, 102, 0.32)";
  el.style.borderRadius = "6px";

  setTimeout(() => {
    el.style.backgroundColor = prevBg;
    setTimeout(() => {
      el.style.transition = prevTransition;
      el.style.borderRadius = prevRadius;
    }, 350);
  }, 1500);
}

let toastTimer = null;
function showToast(text, found, bgOverride = null) {
  let toast = document.getElementById("ai-slide-sync-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "ai-slide-sync-toast";
    Object.assign(toast.style, {
      position: "fixed",
      bottom: "20px",
      left: "20px",
      zIndex: "999999",
      padding: "8px 14px",
      borderRadius: "8px",
      fontSize: "12.5px",
      fontFamily: "Tahoma, sans-serif",
      direction: "rtl",
      color: "#fff",
      maxWidth: "440px",
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis",
      boxShadow: "0 4px 14px rgba(0,0,0,0.35)",
      transition: "opacity 0.25s ease",
      pointerEvents: "none",
    });
    document.body.appendChild(toast);
  }

  toast.textContent = text;
  toast.style.backgroundColor = bgOverride || (found ? "#1b5e20" : "#b26a00");
  toast.style.opacity = "1";

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.style.opacity = "0";
  }, 2600);
}

function findScrollableAncestor(el) {
  let parent = el.parentElement;
  while (
    parent &&
    parent !== document.body &&
    parent !== document.documentElement
  ) {
    const style = window.getComputedStyle(parent);
    const overflowY = style.overflowY;
    if (
      (overflowY === "auto" ||
        overflowY === "scroll" ||
        overflowY === "overlay") &&
      parent.scrollHeight > parent.clientHeight + 10 &&
      parent.clientHeight > 200
    ) {
      return parent;
    }
    parent = parent.parentElement;
  }
  return null;
}

function scrollToWithOffset(el, offsetPx = SCROLL_TOP_OFFSET) {
  const container = findScrollableAncestor(el);
  if (container) {
    const containerRect = container.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const targetTop =
      container.scrollTop + (elRect.top - containerRect.top) - offsetPx;

    container.scrollTo({
      top: Math.max(0, targetTop),
      behavior: "smooth",
    });
  } else {
    const targetTop =
      el.getBoundingClientRect().top + window.scrollY - offsetPx;
    window.scrollTo({
      top: Math.max(0, targetTop),
      behavior: "smooth",
    });
  }
}

// --- بخش تشخیص پیام آخر و ارسال خودکار «ادامه بده» ---


function getAiMessageContainers() {
  const platform = getPlatform();

  const userSelector = [
    "user-query",
    "[data-message-author-role='user']",
    "[data-conversation-role='user']",
    "[data-testid='user-message']",
    "[data-user-message-bubble='true']",
    ".ds-user-message",
    ".font-user-message",
  ].join(", ");

  // --------------------------------------------------
  // ChatGPT: ابتدا ظرف واقعی پاسخ را پیدا کن.
  // H4.sr-only فقط برچسب دسترس‌پذیری است، نه پاسخ.
  // --------------------------------------------------
  if (platform === "chatgpt") {
    const exactSelector =
      "[data-chatgpt-assistant-response][data-final-response]";

    const exactMatches = Array.from(
      document.querySelectorAll(exactSelector)
    ).filter((el) => {
      if (!isVisible(el)) return false;
      if (el.closest(userSelector)) return false;

      const text = (el.innerText || "").trim();
      return text.length > 0;
    });

    if (exactMatches.length > 0) {
      console.debug(
        "[AI Slide Sync] ChatGPT response containers:",
        exactMatches.length
      );

      return exactMatches;
    }

    // مسیرهای جایگزین؛ عمداً H4 و sr-only حذف شده‌اند.
    const fallbackSelectors = [
      '[data-final-response][data-content-search-unit-key$=":assistant"]',
      '[data-final-response][data-chatgpt-search-unit-key$=":assistant"]',
      "div[data-message-author-role='assistant']",
      ".agent-turn",
      ".markdown.prose",
    ];

    for (const selector of fallbackSelectors) {
      let elements = [];

      try {
        elements = Array.from(
          document.querySelectorAll(selector)
        );
      } catch {
        continue;
      }

      const valid = elements.filter((el) => {
        if (!isVisible(el)) return false;
        if (el.closest(userSelector)) return false;

        if (
          el.classList.contains("sr-only") ||
          el.matches("h1, h2, h3, h4, h5, h6")
        ) {
          return false;
        }

        return (el.innerText || "").trim().length > 0;
      });

      if (valid.length > 0) {
        console.debug(
          "[AI Slide Sync] ChatGPT fallback containers:",
          selector,
          valid.length
        );

        return valid;
      }
    }

    console.warn(
      "[AI Slide Sync] No ChatGPT assistant response container found."
    );

    return [];
  }

  // --------------------------------------------------
  // سایر پلتفرم‌ها: منطق قبلی حفظ شده است.
  // --------------------------------------------------
  let selectors = [];

  if (platform === "gemini") {
    selectors = ["model-response", "message-content"];

  } else if (platform === "claude") {
    selectors = [
      "[data-testid='assistant-message']",
      "[data-is-streaming]",
      ".font-claude-response",
      ".font-claude-message",
    ];

  } else if (platform === "deepseek") {
    selectors = [
      ".ds-markdown.ds-assistant-message-main-content",
      ".ds-assistant-message-main-content",
      "[data-message-author-role='assistant']",
      ".ds-markdown",
    ];
  }

  const thinkingSelector = [
    ".ds-think-content",
    "[class*='ds-think']",
    "[data-testid*='thinking' i]",
    "[data-testid*='reasoning' i]",
    "[data-thinking='true']",
    "[data-role='thinking']",
  ].join(", ");

  for (const selector of selectors) {
    let elements = [];

    try {
      elements = Array.from(
        document.querySelectorAll(selector)
      );
    } catch {
      continue;
    }

    const valid = elements.filter((el) => {
      if (!isVisible(el)) return false;
      if (el.closest(userSelector)) return false;

      if (
        platform === "deepseek" &&
        el.closest(thinkingSelector)
      ) {
        return false;
      }

      return true;
    });

    if (valid.length > 0) {
      return valid;
    }
  }

  return [];
}



function getLastAiSlideStats(mode) {
  const containers = getAiMessageContainers();
  const lastMsgEl =
    containers.length > 0 ? containers[containers.length - 1] : null;
  const scanRoot = lastMsgEl || document;

  const nodes = scanRoot.querySelectorAll(
    "h1, h2, h3, h4, h5, h6, [role='heading'], p, li, strong, b",
  );
  let maxSlide = null;

  for (const el of nodes) {
    if (el.id === "ai-slide-sync-toast") continue;
    if (
      !lastMsgEl &&
      el.closest(
        "user-query, [data-message-author-role='user'], [data-testid='user-message']",
      )
    ) {
      continue;
    }

    const num = extractSlideNumByMode(el, mode);
    if (num !== null && num > 0 && num < 5000) {
      if (maxSlide === null || num > maxSlide) {
        maxSlide = num;
      }
    }
  }

  return {
    lastMsgEl,
    maxSlideInLastMsg: maxSlide,
    usedFallback: !lastMsgEl,
  };
}

function isAIGenerating() {
  const platform = getPlatform();

  let selectors = [];

  if (platform === "gemini") {
    // بدون تغییر selectorهای قبلی Gemini
    selectors = [
      'button[aria-label*="Stop" i]',
      'button[aria-label*="توقف"]',
      "button.stop-button",
      'mat-icon[fonticon="stop"]',
      'mat-icon[data-mat-icon-name="stop"]',
    ];
  } else if (platform === "chatgpt") {
    selectors = [
      'button[data-testid="stop-button"]',
      'button[aria-label*="Stop" i]',
      '[data-is-streaming="true"]',
    ];
  } else if (platform === "claude") {
    selectors = [
      '[data-is-streaming="true"]',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="توقف"]',
    ];
  } else if (platform === "deepseek") {
    selectors = [
      'button[data-testid="stop-button"]',
      '[data-testid="stop-generation-button"]',
      'button[aria-label*="Stop" i]',
      '[aria-label*="停止" i]',
      '[aria-label*="توقف" i]',
      '[data-is-streaming="true"]',
    ];
  }

  return selectors.some((selector) => {
    try {
      return Array.from(document.querySelectorAll(selector)).some(isVisible);
    } catch {
      return false;
    }
  });
}

function findChatInput() {
  const platform = getPlatform();
  let selectors = [];

  if (platform === "gemini") {
    selectors = [
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      '[role="textbox"][contenteditable="true"]',
    ];
  } else if (platform === "chatgpt") {
    selectors = [
      "textarea#pending-conversation-input",
      'textarea[aria-label="Ask ChatGPT"]',
      'textarea[placeholder="Ask ChatGPT"]',
      "#prompt-textarea",
      "div.ProseMirror[contenteditable='true']",
      'textarea[name="prompt-textarea"]',
      'textarea[data-id="root"]',
      '[contenteditable="true"][role="textbox"]',
    ];
  } else if (platform === "claude") {
    selectors = [
      "div.ProseMirror[contenteditable='true']",
      "fieldset div[contenteditable='true']",
      '[contenteditable="true"][aria-label*="prompt" i]',
      '[role="textbox"][contenteditable="true"]',
    ];
  } else if (platform === "deepseek") {
    selectors = [
      "textarea#chat-input",
      "#chat-input",
      'textarea[placeholder*="DeepSeek" i]',
      'textarea[placeholder*="发送" i]',
      '[role="textbox"][contenteditable="true"]',
    ];
  }

  for (const selector of selectors) {
    let candidates = [];

    try {
      candidates = Array.from(document.querySelectorAll(selector));
    } catch {
      continue;
    }

    const valid = candidates.filter(
      (el) =>
        isVisible(el) &&
        !el.disabled &&
        !el.readOnly &&
        el.getAttribute("aria-disabled") !== "true" &&
        !el.closest('[hidden], [aria-hidden="true"]'),
    );

    if (valid.length > 0) {
      return valid[valid.length - 1];
    }
  }

  return null;
}

function getInputText(input) {
  if (!input) return "";
  if (input.tagName === "TEXTAREA" || input.tagName === "INPUT") {
    return input.value || "";
  }
  return (input.innerText || input.textContent || "").replace(/\u200B/g, "");
}

function getComposerActionRoot(input) {
  if (!input) return null;

  const form = input.closest("form, fieldset");

  if (form) return form;

  let node = input.parentElement;

  for (let depth = 0; node && node !== document.body && depth < 6; depth++) {
    const hasMessages = node.querySelector(
      "model-response, " +
        "[data-message-author-role='assistant'], " +
        ".ds-markdown, .font-claude-message",
    );

    if (hasMessages) break;

    if (node.querySelector("button, [role='button']")) {
      return node;
    }

    node = node.parentElement;
  }

  return input.parentElement;
}

function findSendButton(input) {
  const platform = getPlatform();

  const config = {
    gemini: {
      scoped: [
        "button.send-button",
        'button[aria-label*="Send" i]',
        'button[aria-label*="ارسال"]',
      ],
      global: [
        "button.send-button",
        'button[aria-label*="Send" i]',
        'button[aria-label*="ارسال"]',
      ],
    },

    chatgpt: {
      scoped: [
        'button[data-composer-primary-action][aria-label="Send"]',
        'button[aria-label="Send"]',
        "#composer-submit-button",
        'button[data-testid="send-button"]',
        'button[aria-label*="Send" i]',
        'button[aria-label*="ارسال"]',
        'button[type="submit"]',
      ],

      global: [
        'button[data-composer-primary-action][aria-label="Send"]',
        'button[aria-label="Send"]',
        "#composer-submit-button",
        'button[data-testid="send-button"]',
        'button[aria-label*="Send" i]',
        'button[aria-label*="ارسال"]',
      ],
    },

    claude: {
      scoped: [
        'button[data-testid="send-button"]',
        'button[aria-label*="Send" i]',
        'button[aria-label*="ارسال"]',
        'button[type="submit"]',
      ],
      global: [
        'button[data-testid="send-button"]',
        'button[aria-label*="Send" i]',
        'button[aria-label*="ارسال"]',
      ],
    },

    deepseek: {
      scoped: [
        'button[data-testid="send-button"]',
        'button[aria-label*="Send" i]',
        'button[aria-label*="发送" i]',
        '[role="button"][aria-label*="Send" i]',
        '[role="button"][aria-label*="发送" i]',
        'button[type="submit"]',
      ],
      global: [
        'button[data-testid="send-button"]',
        'button[aria-label*="Send" i]',
        'button[aria-label*="发送" i]',
        '[role="button"][aria-label*="Send" i]',
        '[role="button"][aria-label*="发送" i]',
      ],
    },
  };

  const platformConfig = config[platform];

  if (!platformConfig) return null;

  const scope = getComposerActionRoot(input);

  const roots = [];

  if (scope)
    roots.push({
      root: scope,
      selectors: platformConfig.scoped,
    });

  roots.push({
    root: document,
    selectors: platformConfig.global,
  });

  for (const item of roots) {
    for (const selector of item.selectors) {
      let candidates = [];

      try {
        candidates = Array.from(item.root.querySelectorAll(selector));
      } catch {
        continue;
      }

      const valid = candidates.filter((btn) => {
        if (!isVisible(btn)) return false;

        if (btn.disabled) return false;

        if (btn.getAttribute("aria-disabled") === "true") {
          return false;
        }

        const label = (
          (btn.getAttribute("aria-label") || "") +
          " " +
          (btn.getAttribute("title") || "")
        ).toLowerCase();

        if (/stop|cancel|توقف|停止/.test(label)) {
          return false;
        }

        return true;
      });

      if (valid.length > 0) {
        return valid[valid.length - 1];
      }
    }
  }

  return null;
}

function insertPromptText(input, text) {
  input.focus();

  if (input.tagName === "TEXTAREA" || input.tagName === "INPUT") {
    const proto =
      input.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;

    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;

    if (setter) {
      setter.call(input, text);
    } else {
      input.value = text;
    }

    input.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        composed: true,
        inputType: "insertText",
        data: text,
      }),
    );

    input.dispatchEvent(
      new Event("change", {
        bubbles: true,
      }),
    );

    return;
  }

  // روش استاندارد برای ویرایشگرهای Quill / ProseMirror / contenteditable
  let inserted = false;
  try {
    inserted = document.execCommand("insertText", false, text);
  } catch {}

  if (!inserted || !getInputText(input).includes(text)) {
    input.textContent = text;
    input.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: text,
      }),
    );
  }
}

async function sendContinuePrompt() {
  const input = findChatInput();
  if (!input) return { ok: false, reason: "input_not_found" };

  // اگر کاربر خودش در حال نوشتن پیامی است، مزاحمش نشو
  if (getInputText(input).trim().length > 0) {
    return { ok: false, reason: "user_typing" };
  }

  insertPromptText(input, AUTO_CONTINUE_PROMPT);
  let sendBtn = null;

  for (let attempt = 0; attempt < 10; attempt++) {
    await sleep(100);

    sendBtn = findSendButton(input);

    if (sendBtn) break;
  }
  if (sendBtn) {
    sendBtn.click();
  } else {
    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  return { ok: true };
}

async function waitForGenerationComplete(prevTextLen) {
  const startedAt = Date.now();
  let started = false;
  let lastLen = prevTextLen;
  let stableTicks = 0;

  // فرصت اولیه برای ثبت ارسال پرامپت
  await sleep(800);

  while (Date.now() - startedAt < GENERATION_MAX_WAIT_MS) {
    const generating = isAIGenerating();
    const currLen = (document.body.innerText || "").length;

    if (!started) {
      if (generating || currLen > prevTextLen + 60) {
        started = true;
        lastLen = currLen;
        stableTicks = 0;
      } else if (Date.now() - startedAt > GENERATION_START_TIMEOUT_MS) {
        break;
      }
    } else {
      if (generating || currLen !== lastLen) {
        lastLen = currLen;
        stableTicks = 0;
      } else {
        stableTicks += 1;
        // ۲ ثانیه بدون تغییر متن و بدون دکمه Stop = اتمام پاسخ
        if (stableTicks >= 4) break;
      }
    }

    await sleep(500);
  }

  await sleep(300);
}

function performSync(msg, toastPrefix = "") {
  const { el, label, targetNum } = resolveMatch(msg);
  console.log("[AI Slide Sync]", {
    msg,
    label,
    matchedText: el ? normalizeText(el.textContent).slice(0, 80) : null,
  });

  if (el) {
    scrollToWithOffset(el);
    highlightElement(el);
    const preview = normalizeText(el.textContent).slice(0, 44);
    showToast(`✓ ${toastPrefix}${label} ← «${preview}»`, true);
  } else {
    showToast(`پیدا نشد: ${label}`, false);
  }

  return { el, label, targetNum };
}

async function maybeAutoContinue(msg, matchedEl, targetNum) {
  if (!msg.autoContinue) return;
  if (autoContinueInFlight || isAIGenerating()) return;
  if (!targetNum) return;

  const { lastMsgEl, maxSlideInLastMsg, usedFallback } = getLastAiSlideStats(
    msg.mode,
  );
  if (maxSlideInLastMsg === null) return;

  // اگر فایل PDF تمام شده و آخرین پیام تا انتهای PDF را پوشش داده، نیازی به «ادامه بده» نیست
  if (
    msg.mode !== "printed" &&
    msg.totalPages &&
    maxSlideInLastMsg >= msg.totalPages + (Number(msg.offset) || 0)
  ) {
    return;
  }

  // جلوگیری از ارسال تکراری برای همین آخرین اسلاید
  if (lastTriggeredMaxSlide === maxSlideInLastMsg) return;

  // باید در آخرین پیام هوش مصنوعی باشیم (یا درست ۱ تا ۳ اسلاید از آن جلو زده باشیم)
  const isInLastMessage =
    usedFallback || (matchedEl && lastMsgEl && lastMsgEl.contains(matchedEl));
  const isJustPastLastSlide =
    !matchedEl &&
    targetNum > maxSlideInLastMsg &&
    targetNum - maxSlideInLastMsg <= 3;

  if (!isInLastMessage && !isJustPastLastSlide) return;

  // بررسی رسیدن به ۲ یا ۳ اسلاید آخر پیام
  const remaining = maxSlideInLastMsg - targetNum;
  if (remaining > AUTO_CONTINUE_REMAINING) return;

  autoContinueInFlight = true;
  lastTriggeredMaxSlide = maxSlideInLastMsg;

  const prevTextLen = (document.body.innerText || "").length;
  const result = await sendContinuePrompt();

  if (!result.ok) {
    autoContinueInFlight = false;

    // تمام شکست‌ها باید امکان تلاش مجدد داشته باشند
    lastTriggeredMaxSlide = null;

    if (result.reason === "user_typing") {
      showToast("باکس چت خالی نیست؛ «ادامه بده» ارسال نشد", false);
    } else if (result.reason === "input_not_found") {
      showToast("ورودی چت پیدا نشد؛ تلاش مجدد انجام می‌شود", false);
    } else {
      console.warn("[AI Slide Sync] Auto-continue failed:", result.reason);
    }

    return;
  }

  showToast(
    `در حال ارسال «${AUTO_CONTINUE_PROMPT}» (تا اسلاید ${maxSlideInLastMsg} ترجمه شده)...`,
    true,
    "#1565c0",
  );

  // کمی بعد از ارسال به اسلاید فعلی برگرد تا هنگام مطالعه صفحه نپرد
  setTimeout(() => {
    if (latestSyncMsg) {
      const { el } = resolveMatch(latestSyncMsg);
      if (el) scrollToWithOffset(el);
    }
  }, 650);

  // منتظر بمان تا هوش مصنوعی ادامه ترجمه را کامل بنویسد
  await waitForGenerationComplete(prevTextLen);
  autoContinueInFlight = false;

  // پس از پایان نوشتن، به هر اسلایدی که الان روی PDF هست برگرد
  if (latestSyncMsg) {
    performSync(latestSyncMsg, "ادامه آماده شد • بازگشت به ");
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== "SYNC_TO_PAGE") return;

  latestSyncMsg = msg;
  const { el, targetNum } = performSync(msg);
  maybeAutoContinue(msg, el, targetNum);
});
