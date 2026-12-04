const SCROLL_TOP_OFFSET = 52; // فاصله تیتر تا لبه بالای صفحه (پیکسل)

function normalizeText(str) {
  return (str || "")
    .replace(/[۰-۹]/g, (d) => "۰۱۲۳۴۵۶۷۸۹".indexOf(d))
    .replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d))
    .replace(/\u200c/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function findAllMatches(regex, checkPrefixOnly = false) {
  const nodes = document.querySelectorAll("h1, h2, h3, h4, p, li, strong, b");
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

    if (el.closest("user-query, [data-message-author-role='user']")) {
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
  const text = normalizeText(el.textContent);
  const m = text.match(
    /^[^\w\d\u0600-\u06FF]*(?:اسلاید|صفحه|slide)\s*[:：#\-]?\s*(\d+)/i
  );
  return m ? parseInt(m[1], 10) : null;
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
    return { el, label: `در فایل: ${targetNum}${offsetStr}` };
  }

  if (mode === "printed") {
    if (!printedPage) {
      return { el: null, label: `شماره چاپ‌شده روی صفحه ${filePage} پیدا نشد` };
    }
    // اگر چند اسلاید انیمیشنی شماره چاپ‌شده یکسان داشتند، نزدیک‌ترین به صفحه فعلی PDF انتخاب می‌شود
    let matches = findAllMatches(makeInFileRegex(printedPage), false);
    if (matches.length === 0) {
      matches = findAllMatches(makeSlidePrefixRegex(printedPage), true);
    }
    const el = pickClosestBySlideNum(matches, targetNum);
    return { el, label: `شماره روی اسلاید: ${printedPage}` };
  }

  // حالت پیش‌فرض (slide_prefix): تطبیق دقیق «اسلاید X» در ابتدای خط
  const matches = findAllMatches(makeSlidePrefixRegex(targetNum), true);
  let el = matches[0] || null;

  // اگر بیش از یک مورد با همین شماره وجود داشت، شماره چاپ‌شده روی اسلاید معیار انتخاب می‌شود
  if (matches.length > 1 && printedPage) {
    const printedRegex = makeInFileRegex(printedPage);
    const exactWithPrinted = matches.find((m) =>
      printedRegex.test(normalizeText(m.textContent))
    );
    if (exactWithPrinted) el = exactWithPrinted;
  }

  return { el, label: `اسلاید ${targetNum}${offsetStr}` };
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
function showToast(text, found) {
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
      maxWidth: "420px",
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
  toast.style.backgroundColor = found ? "#1b5e20" : "#b26a00";
  toast.style.opacity = "1";

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.style.opacity = "0";
  }, 2400);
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

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== "SYNC_TO_PAGE") return;

  const { el, label } = resolveMatch(msg);
  console.log("[AI Slide Sync]", {
    msg,
    label,
    matchedText: el ? normalizeText(el.textContent).slice(0, 80) : null
  });

  if (el) {
    scrollToWithOffset(el);
    highlightElement(el);
    const preview = normalizeText(el.textContent).slice(0, 48);
    showToast(`✓ ${label} ← «${preview}»`, true);
  } else {
    showToast(`پیدا نشد: ${label}`, false);
  }
});