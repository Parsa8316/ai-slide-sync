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
  const host = location.hostname;
  if (host.includes("gemini.google.com")) return "gemini";
  if (host.includes("chatgpt.com")) return "chatgpt";
  if (host.includes("claude.ai")) return "claude";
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
  const nodes = root.querySelectorAll("h1, h2, h3, h4, p, li, strong, b");
  const aiMatches = [];
  const userMatches = [];

  for (const el of nodes) {
    if (el.id === "ai-slide-sync-toast") continue;

    const fullText = normalizeText(el.textContent);
    if (!fullText) continue;

    const sample = checkPrefixOnly ? fullText.slice(0, 120) : fullText;
    if (!checkPrefixOnly && fullText.length > 350) continue;
    if (!regex.test(sample)) continue;

    // انتخاب کوچک‌ترین عنصر داخلی برای هایلایت دقیق تیتر
    const hasMatchingChild = Array.from(el.children).some((child) => {
      const childText = normalizeText(child.textContent);
      const childSample = checkPrefixOnly ? childText.slice(0, 120) : childText;
      return regex.test(childSample);
    });
    if (hasMatchingChild) continue;

    if (el.closest("user-query, [data-message-author-role='user'], [data-testid='user-message']")) {
      userMatches.push(el);
    } else {
      aiMatches.push(el);
    }
  }

  return aiMatches.length > 0 ? aiMatches : userMatches;
}

function makeSlidePrefixRegex(num) {
  return new RegExp(
    `^[^\\w\\d\\u0600-\\u06FF]*(?:اسلاید|صفحه|slide)\\s*[:：#\\-]?\\s*${num}(?!\\d)`,
    "i"
  );
}

function makeInFileRegex(num) {
  return new RegExp(
    `(?:شماره\\s*)?(?:اسلاید|صفحه)\\s*در\\s*فایل\\s*[:：\\-]?\\s*${num}(?!\\d)`
  );
}

function extractLeadingSlideNum(el) {
  const text = normalizeText(el.textContent).slice(0, 120);
  const m = text.match(
    /^[^\w\d\u0600-\u06FF]*(?:اسلاید|صفحه|slide)\s*[:：#\-]?\s*(\d+)/i
  );
  return m ? parseInt(m[1], 10) : null;
}

function extractInFileSlideNum(el) {
  const text = normalizeText(el.textContent);
  if (text.length > 350) return null;
  const m = text.match(
    /(?:شماره\s*)?(?:اسلاید|صفحه)\s*در\s*فایل\s*[:：\-]?\s*(\d+)/
  );
  return m ? parseInt(m[1], 10) : null;
}

function extractSlideNumByMode(el, mode) {
  if (mode === "in_file") return extractInFileSlideNum(el);
  if (mode === "printed") return extractInFileSlideNum(el) ?? extractLeadingSlideNum(el);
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
  const offsetStr = offset ? ` (${filePage}${offset > 0 ? "+" : ""}${offset})` : "";

  if (mode === "in_file") {
    const matches = findAllMatches(makeInFileRegex(targetNum), false);
    const el = pickClosestBySlideNum(matches, targetNum);
    return { el, label: `در فایل: ${targetNum}${offsetStr}`, targetNum };
  }

  if (mode === "printed") {
    if (!printedPage) {
      return { el: null, label: `شماره چاپ‌شده روی صفحه ${filePage} پیدا نشد`, targetNum: null };
    }
    let matches = findAllMatches(makeInFileRegex(printedPage), false);
    if (matches.length === 0) {
      matches = findAllMatches(makeSlidePrefixRegex(printedPage), true);
    }
    const el = pickClosestBySlideNum(matches, targetNum);
    return { el, label: `شماره روی اسلاید: ${printedPage}`, targetNum: printedPage };
  }

  const matches = findAllMatches(makeSlidePrefixRegex(targetNum), true);
  let el = matches[0] || null;

  if (matches.length > 1 && printedPage) {
    const printedRegex = makeInFileRegex(printedPage);
    const exactWithPrinted = matches.find((m) =>
      printedRegex.test(normalizeText(m.textContent))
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
      pointerEvents: "none"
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
  while (parent && parent !== document.body && parent !== document.documentElement) {
    const style = window.getComputedStyle(parent);
    const overflowY = style.overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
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
      behavior: "smooth"
    });
  } else {
    const targetTop = el.getBoundingClientRect().top + window.scrollY - offsetPx;
    window.scrollTo({
      top: Math.max(0, targetTop),
      behavior: "smooth"
    });
  }
}

// --- بخش تشخیص پیام آخر و ارسال خودکار «ادامه بده» ---

function getAiMessageContainers() {
  const platform = getPlatform();
  let selectors = [];

  if (platform === "gemini") {
    selectors = ["model-response", "message-content"];
  } else if (platform === "chatgpt") {
    selectors = ["[data-message-author-role='assistant']"];
  } else if (platform === "claude") {
    selectors = [
      "[data-is-streaming]",
      ".font-claude-response",
      ".font-claude-message"
    ];
  }

  for (const sel of selectors) {
    const list = Array.from(document.querySelectorAll(sel)).filter(
      (el) => !el.closest("user-query, [data-message-author-role='user'], [data-testid='user-message']")
    );
    if (list.length > 0) return list;
  }
  return [];
}

function getLastAiSlideStats(mode) {
  const containers = getAiMessageContainers();
  const lastMsgEl = containers.length > 0 ? containers[containers.length - 1] : null;
  const scanRoot = lastMsgEl || document;

  const nodes = scanRoot.querySelectorAll("h1, h2, h3, h4, p, li, strong, b");
  let maxSlide = null;

  for (const el of nodes) {
    if (el.id === "ai-slide-sync-toast") continue;
    if (
      !lastMsgEl &&
      el.closest("user-query, [data-message-author-role='user'], [data-testid='user-message']")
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
    usedFallback: !lastMsgEl
  };
}

function isAIGenerating() {
  const platform = getPlatform();
  let selectors = [];

  if (platform === "gemini") {
    selectors = [
      'button[aria-label*="Stop" i]',
      'button[aria-label*="توقف"]',
      "button.stop-button",
      'mat-icon[fonticon="stop"]',
      'mat-icon[data-mat-icon-name="stop"]'
    ];
  } else if (platform === "chatgpt") {
    selectors = [
      'button[data-testid="stop-button"]',
      'button[aria-label*="Stop" i]'
    ];
  } else if (platform === "claude") {
    selectors = [
      '[data-is-streaming="true"]',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="توقف"]'
    ];
  }

  return selectors.some((sel) =>
    Array.from(document.querySelectorAll(sel)).some(isVisible)
  );
}

function findChatInput() {
  const platform = getPlatform();
  let selectors = [];

  if (platform === "gemini") {
    selectors = [
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      '[role="textbox"][contenteditable="true"]'
    ];
  } else if (platform === "chatgpt") {
    selectors = [
      "#prompt-textarea",
      'div.ProseMirror[contenteditable="true"]',
      'textarea[data-id="root"]'
    ];
  } else if (platform === "claude") {
    selectors = [
      'div.ProseMirror[contenteditable="true"]',
      '[role="textbox"][contenteditable="true"]'
    ];
  }

  for (const sel of selectors) {
    const candidates = Array.from(document.querySelectorAll(sel)).filter(isVisible);
    if (candidates.length > 0) return candidates[candidates.length - 1];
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

function findSendButton() {
  const platform = getPlatform();
  let selectors = [];

  if (platform === "gemini") {
    selectors = [
      "button.send-button",
      'button[aria-label*="Send" i]',
      'button[aria-label*="ارسال"]'
    ];
  } else if (platform === "chatgpt") {
    selectors = [
      'button[data-testid="send-button"]',
      'button[aria-label*="Send" i]'
    ];
  } else if (platform === "claude") {
    selectors = [
      'button[aria-label*="Send" i]',
      'button[aria-label*="ارسال"]'
    ];
  }

  for (const sel of selectors) {
    const btns = Array.from(document.querySelectorAll(sel)).filter(
      (btn) =>
        isVisible(btn) &&
        !btn.disabled &&
        btn.getAttribute("aria-disabled") !== "true"
    );
    if (btns.length > 0) return btns[btns.length - 1];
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
    if (setter) setter.call(input, text);
    else input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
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
        data: text
      })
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
  await sleep(240);

  const sendBtn = findSendButton();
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
        cancelable: true
      })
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
    matchedText: el ? normalizeText(el.textContent).slice(0, 80) : null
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

  const { lastMsgEl, maxSlideInLastMsg, usedFallback } = getLastAiSlideStats(msg.mode);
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
    !matchedEl && targetNum > maxSlideInLastMsg && targetNum - maxSlideInLastMsg <= 3;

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
    // اگر کاربر در حال تایپ بود، قفل شماره اسلاید را باز بگذار تا بعداً دوباره امکان‌پذیر باشد
    if (result.reason === "user_typing") {
      lastTriggeredMaxSlide = null;
      showToast("باکس چت خالی نیست؛ «ادامه بده» ارسال نشد", false);
    }
    return;
  }

  showToast(`در حال ارسال «${AUTO_CONTINUE_PROMPT}» (تا اسلاید ${maxSlideInLastMsg} ترجمه شده)...`, true, "#1565c0");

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