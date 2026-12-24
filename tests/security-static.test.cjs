const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

const FIRST_PARTY_FILES = [
  "background.js",
  "content-ai.js",
  "viewer.js",
  "viewer.html",
  "src/shared/validation.js",
  "src/shared/text-matcher.js",
  "src/shared/printed-number.js",
  "src/shared/auto-continue-policy.js",
  "src/shared/tab-binding.js",
  "src/shared/pdf-search.js",
  "src/shared/slide-actions.js",
];

test("Trusted Types compliance: no unsafe HTML/JS sinks in first-party code", () => {
  const forbiddenPatterns = [
    { name: "innerHTML", regex: /\.innerHTML\b/ },
    { name: "outerHTML", regex: /\.outerHTML\b/ },
    { name: "insertAdjacentHTML", regex: /\.insertAdjacentHTML\b/ },
    { name: "document.write", regex: /\bdocument\.write(?:ln)?\s*\(/ },
    { name: "eval()", regex: /\beval\s*\(/ },
    { name: "new Function", regex: /\bnew\s+Function\s*\(/ },
  ];

  for (const relPath of FIRST_PARTY_FILES) {
    const content = fs.readFileSync(path.join(ROOT, relPath), "utf8");
    for (const rule of forbiddenPatterns) {
      assert.equal(
        rule.regex.test(content),
        false,
        `Forbidden sink ${rule.name} found in ${relPath}`
      );
    }
  }
});

test("manifest.json follows least-privilege permissions and keeps default MV3 CSP", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")
  );

  assert.equal(manifest.manifest_version, 3);
  assert.equal(
    manifest.permissions.includes("tabs"),
    false,
    "Broad 'tabs' permission should be removed"
  );
  assert.equal(
    manifest.permissions.includes("activeTab"),
    true,
    "'activeTab' permission should be declared"
  );
  assert.equal(
    manifest.content_security_policy,
    undefined,
    "Default strict MV3 CSP should be preserved (no wasm-unsafe-eval)"
  );
});

test("Unused WASM binaries, quickjs-eval, and root main.jpg are removed from extension package", () => {
  const wasmDir = path.join(ROOT, "lib", "wasm");
  const wasmFiles = fs.readdirSync(wasmDir);

  for (const f of wasmFiles) {
    assert.equal(f.endsWith(".wasm"), false, `Unexpected .wasm binary left: ${f}`);
    assert.equal(
      f.startsWith("quickjs-eval"),
      false,
      `Unexpected quickjs-eval file left: ${f}`
    );
  }

  // Fallback JS files for useWasm: false MUST still exist
  assert.equal(wasmFiles.includes("jbig2_nowasm_fallback.js"), true);
  assert.equal(wasmFiles.includes("openjpeg_nowasm_fallback.js"), true);

  // main.jpg moved out of extension root into docs/
  assert.equal(fs.existsSync(path.join(ROOT, "main.jpg")), false);
  assert.equal(fs.existsSync(path.join(ROOT, "docs", "main.jpg")), true);
});

test("manifest.json references valid existing files and viewer.js enforces useWasm: false", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")
  );

  assert.equal(
    fs.existsSync(path.join(ROOT, manifest.background.service_worker)),
    true
  );

  for (const cs of manifest.content_scripts) {
    for (const scriptPath of cs.js) {
      assert.equal(
        fs.existsSync(path.join(ROOT, scriptPath)),
        true,
        `Missing content script: ${scriptPath}`
      );
    }
  }

  for (const iconPath of Object.values(manifest.icons)) {
    assert.equal(
      fs.existsSync(path.join(ROOT, iconPath)),
      true,
      `Missing icon: ${iconPath}`
    );
  }

  const viewerSrc = fs.readFileSync(path.join(ROOT, "viewer.js"), "utf8");
  assert.match(viewerSrc, /\buseWasm:\s*false\b/);
  assert.equal(/\bisEvalSupported\b/.test(viewerSrc), false);

  const viewerHtml = fs.readFileSync(path.join(ROOT, "viewer.html"), "utf8");
  assert.match(viewerHtml, /id="settingsPopover"[^>]*dir="rtl"/);
  assert.match(viewerHtml, /id="syncMode"[^>]*dir="rtl"/);
  assert.match(viewerHtml, /id="continuePromptInput"[^>]*dir="rtl"/);
});
