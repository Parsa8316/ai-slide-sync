import * as pdfjsLib from "./lib/pdf.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("lib/pdf.worker.mjs");

let pdfDoc = null;
let currentPage = 1;
let currentScale = 1.25;
let fitWidthMode = true;
let activeRenderTask = null;
let currentStorageKey = null;
let syncTimer = null;
let wheelLock = false;
let lastPrintedPage = null;

const canvas = document.getElementById("pdfCanvas");
const ctx = canvas.getContext("2d", { alpha: false });
const container = document.getElementById("viewerContainer");
const dropHint = document.getElementById("dropHint");
const pageInput = document.getElementById("pageInput");
const pageCount = document.getElementById("pageCount");
const zoomLabel = document.getElementById("zoomLabel");
const fileNameEl = document.getElementById("fileName");
const printedBadge = document.getElementById("printedBadge");
const syncToggle = document.getElementById("syncToggle");
const syncModeEl = document.getElementById("syncMode");
const offsetInput = document.getElementById("offsetInput");
const autoOpenToggle = document.getElementById("autoOpenToggle");
const autoContinueToggle = document.getElementById("autoContinueToggle");

function saveState() {
  if (!currentStorageKey) return;
  chrome.storage.local.set({
    [currentStorageKey]: {
      lastPage: currentPage,
      offset: parseInt(offsetInput.value, 10) || 0,
      mode: syncModeEl.value
    }
  });
}

function notifyAI(filePage, printedPage) {
  if (!syncToggle.checked) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    chrome.runtime.sendMessage({
      type: "PDF_PAGE_CHANGED",
      filePage,
      printedPage,
      totalPages: pdfDoc ? pdfDoc.numPages : null,
      autoContinue: autoContinueToggle.checked,
      mode: syncModeEl.value,
      offset: parseInt(offsetInput.value, 10) || 0
    });
  }, 120);
}

async function extractPrintedSlideNumber(page) {
  try {
    const baseViewport = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();
    const candidates = [];

    for (const item of textContent.items) {
      const str = (item.str || "").trim();
      if (!/^\d{1,4}$/.test(str)) continue;

      const [vx, vy] = baseViewport.convertToViewportPoint(
        item.transform[4],
        item.transform[5]
      );

      if (vy >= baseViewport.height * 0.82 && vy <= baseViewport.height) {
        candidates.push({
          num: parseInt(str, 10),
          score: vx + vy
        });
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].num;
  } catch {
    return null;
  }
}

async function renderPage(num) {
  if (!pdfDoc) return;

  if (activeRenderTask) {
    try {
      activeRenderTask.cancel();
    } catch {}
    activeRenderTask = null;
  }

  const page = await pdfDoc.getPage(num);
  if (num !== currentPage) return;

  let scale = currentScale;
  if (fitWidthMode) {
    const baseViewport = page.getViewport({ scale: 1 });
    const availableWidth = Math.max(container.clientWidth - 40, 300);
    scale = availableWidth / baseViewport.width;
    currentScale = scale;
  }

  // افزایش وضوح رندر برای خوانایی کامل متن‌ها حتی در زوم زیر ۱۰۰٪
  const outputScale = Math.max(window.devicePixelRatio || 1, 2);
  const viewport = page.getViewport({ scale });

  canvas.width = Math.floor(viewport.width * outputScale);
  canvas.height = Math.floor(viewport.height * outputScale);
  canvas.style.width = `${Math.floor(viewport.width)}px`;
  canvas.style.height = `${Math.floor(viewport.height)}px`;

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.direction = "ltr";

  const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null;
  const renderTask = page.render({
    canvasContext: ctx,
    viewport,
    transform
  });
  activeRenderTask = renderTask;

  pageInput.value = num;
  zoomLabel.textContent = `${Math.round(scale * 100)}%`;
  document.title = `(${num}/${pdfDoc.numPages}) ${fileNameEl.textContent}`;

  const printedPage = await extractPrintedSlideNumber(page);
  if (num !== currentPage) return;

  lastPrintedPage = printedPage;
  printedBadge.textContent = printedPage ? `Slide: ${printedPage}` : "Slide: -";

  saveState();
  notifyAI(num, printedPage);

  try {
    await renderTask.promise;
  } catch (err) {
    if (err?.name !== "RenderingCancelledException") {
      console.error("PDF render error:", err);
    }
  } finally {
    if (activeRenderTask === renderTask) {
      activeRenderTask = null;
    }
  }
}

function goToPage(num) {
  if (!pdfDoc) return;
  const clamped = Math.min(Math.max(1, num), pdfDoc.numPages);
  currentPage = clamped;
  renderPage(clamped);
}

async function openPdfData(buffer, name, size, hashPage = null) {
  pdfDoc = await pdfjsLib.getDocument({
    data: buffer,
    cMapUrl: chrome.runtime.getURL("lib/cmaps/"),
    cMapPacked: true,
    standardFontDataUrl: chrome.runtime.getURL("lib/standard_fonts/"),
    wasmUrl: chrome.runtime.getURL("lib/wasm/"),
    isEvalSupported: false
  }).promise;

  fileNameEl.textContent = name;
  fileNameEl.title = name;
  pageCount.textContent = `/ ${pdfDoc.numPages}`;
  pageInput.max = pdfDoc.numPages;

  dropHint.style.display = "none";
  canvas.style.display = "block";

  // کلید ذخیره‌سازی برای فایل انتخاب‌شده دستی و فایل بازشده از file:/// یکسان است
  currentStorageKey = `pdfStateV2_${name}_${size}`;
  chrome.storage.local.get(currentStorageKey, (res) => {
    const saved = res[currentStorageKey];
    let startPage = 1;

    if (saved && typeof saved === "object") {
      if (Number.isInteger(saved.lastPage) && saved.lastPage >= 1 && saved.lastPage <= pdfDoc.numPages) {
        startPage = saved.lastPage;
      }
      offsetInput.value = Number.isInteger(saved.offset) ? saved.offset : 0;
      syncModeEl.value = saved.mode || "slide_prefix";
    } else {
      offsetInput.value = 0;
      syncModeEl.value = "slide_prefix";
    }

    // اگر آدرس اصلی #page=N داشت، همان اولویت دارد
    if (hashPage && hashPage >= 1 && hashPage <= pdfDoc.numPages) {
      startPage = hashPage;
    }

    goToPage(startPage);
  });
}

// انتخاب دستی فایل (دکمه Open PDF یا Drag & Drop)
async function loadPdfFile(file) {
  if (!file || file.type !== "application/pdf") return;

  // دیگر آدرس ?file= قبلی نباید با رفرش دوباره باز شود
  history.replaceState(null, "", location.pathname);

  const buffer = await file.arrayBuffer();
  await openPdfData(buffer, file.name, file.size);
}

function readFileUrl(url) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url);
    xhr.responseType = "arraybuffer";
    xhr.onload = () => {
      if (xhr.response && xhr.response.byteLength > 0) resolve(xhr.response);
      else reject(new Error(`خواندن فایل ناموفق بود (status ${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error("خطای دسترسی به فایل"));
    xhr.send();
  });
}

function showLoadError(message) {
  canvas.style.display = "none";
  dropHint.style.display = "block";
  dropHint.innerHTML = "";
  const line1 = document.createElement("div");
  line1.textContent = message;
  const line2 = document.createElement("small");
  line2.textContent =
    `اگر دسترسی به فایل‌های محلی فعال نیست: chrome://extensions/?id=${chrome.runtime.id} ` +
    `← گزینه «Allow access to file URLs» را روشن کنید و صفحه را رفرش کنید.`;
  dropHint.append(line1, document.createElement("br"), line2);
}

// باز کردن خودکار PDF محلی از روی پارامتر ?file=
async function loadPdfFromUrl(rawUrl) {
  let url = rawUrl;
  let hashPage = null;

  const hashIdx = rawUrl.indexOf("#");
  if (hashIdx >= 0) {
    const m = rawUrl.slice(hashIdx + 1).match(/(?:^|&)page=(\d+)/);
    if (m) hashPage = parseInt(m[1], 10);
    url = rawUrl.slice(0, hashIdx);
  }

  const lastSegment = url.split("?")[0].split("/").pop() || "document.pdf";
  let name = lastSegment;
  try {
    name = decodeURIComponent(lastSegment);
  } catch {}

  try {
    const buffer = await readFileUrl(url);
    const size = buffer.byteLength; // قبل از انتقال بافر به worker
    await openPdfData(buffer, name, size, hashPage);
  } catch (err) {
    console.error("[AI Slide Sync] load error:", err);
    showLoadError(`باز کردن «${name}» ممکن نشد.`);
  }
}

// انتخاب فایل و Drag & Drop
document.getElementById("fileInput").addEventListener("change", (e) => {
  loadPdfFile(e.target.files[0]);
});

document.addEventListener("dragover", (e) => {
  e.preventDefault();
  document.body.classList.add("dragging");
});
document.addEventListener("dragleave", () => {
  document.body.classList.remove("dragging");
});
document.addEventListener("drop", (e) => {
  e.preventDefault();
  document.body.classList.remove("dragging");
  loadPdfFile(e.dataTransfer.files[0]);
});

// کنترل‌های صفحه، زوم و همگام‌سازی
document.getElementById("prevBtn").addEventListener("click", () => goToPage(currentPage - 1));
document.getElementById("nextBtn").addEventListener("click", () => goToPage(currentPage + 1));

pageInput.addEventListener("change", () => {
  const val = parseInt(pageInput.value, 10);
  if (!isNaN(val)) goToPage(val);
});

offsetInput.addEventListener("change", () => {
  saveState();
  if (pdfDoc) notifyAI(currentPage, lastPrintedPage);
});

syncModeEl.addEventListener("change", () => {
  saveState();
  if (pdfDoc) notifyAI(currentPage, lastPrintedPage);
});

document.getElementById("zoomInBtn").addEventListener("click", () => {
  fitWidthMode = false;
  currentScale = Math.min(currentScale + 0.15, 4);
  if (pdfDoc) renderPage(currentPage);
});

document.getElementById("zoomOutBtn").addEventListener("click", () => {
  fitWidthMode = false;
  currentScale = Math.max(currentScale - 0.15, 0.4);
  if (pdfDoc) renderPage(currentPage);
});

document.getElementById("fitWidthBtn").addEventListener("click", () => {
  fitWidthMode = true;
  if (pdfDoc) renderPage(currentPage);
});

window.addEventListener("resize", () => {
  if (pdfDoc && fitWidthMode) renderPage(currentPage);
});

// کلیدهای جهت‌دار کیبورد
document.addEventListener("keydown", (e) => {
  if (document.activeElement.tagName === "INPUT" || !pdfDoc) return;
  if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "PageDown") {
    e.preventDefault();
    goToPage(currentPage + 1);
  } else if (e.key === "ArrowLeft" || e.key === "ArrowUp" || e.key === "PageUp") {
    e.preventDefault();
    goToPage(currentPage - 1);
  }
});

// ورق زدن با اسکرول ماوس
container.addEventListener(
  "wheel",
  (e) => {
    if (!pdfDoc || wheelLock) return;
    const atBottom =
      container.scrollTop + container.clientHeight >= container.scrollHeight - 2;
    const atTop = container.scrollTop <= 2;

    if (e.deltaY > 0 && atBottom && currentPage < pdfDoc.numPages) {
      e.preventDefault();
      wheelLock = true;
      goToPage(currentPage + 1);
      container.scrollTop = 0;
      setTimeout(() => (wheelLock = false), 250);
    } else if (e.deltaY < 0 && atTop && currentPage > 1) {
      e.preventDefault();
      wheelLock = true;
      goToPage(currentPage - 1);
      container.scrollTop = 0;
      setTimeout(() => (wheelLock = false), 250);
    }
  },
  { passive: false }
);

// تنظیم «باز شدن خودکار PDFهای محلی»
chrome.storage.local.get("autoOpen", ({ autoOpen }) => {
  autoOpenToggle.checked = autoOpen !== false;
});
autoOpenToggle.addEventListener("change", () => {
  chrome.storage.local.set({ autoOpen: autoOpenToggle.checked });
});

// تنظیم «ادامه خودکار ترجمه در چت هوش مصنوعی»
chrome.storage.local.get("autoContinue", ({ autoContinue }) => {
  autoContinueToggle.checked = autoContinue !== false;
});
autoContinueToggle.addEventListener("change", () => {
  chrome.storage.local.set({ autoContinue: autoContinueToggle.checked });
  if (pdfDoc && autoContinueToggle.checked) {
    notifyAI(currentPage, lastPrintedPage);
  }
});

// شروع: اگر با ?file=... باز شده بود، همان فایل را بارگذاری کن
const initialFile = new URLSearchParams(location.search).get("file");
if (initialFile) loadPdfFromUrl(initialFile);
