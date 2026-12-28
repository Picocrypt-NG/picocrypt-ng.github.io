import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const htmlPath = process.env.PICOCRYPT_TEST_HTML;
assert.ok(htmlPath, "Set PICOCRYPT_TEST_HTML to the generated bundle under test");
let browser, server, url, directory;

before(async () => {
  const html = await readFile(htmlPath);
  directory = await mkdtemp(join(tmpdir(), "picocrypt-web-test-"));
  server = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "text/html" });
    // Exercise a genuinely uninstantiable embedded WASM artifact, without
    // replacing the Go bridge or its result with a JavaScript double.
    response.end(request.url === "/corrupted-engine" ? html.toString().replace(/const wasmBase64 = "[^"]+";/, 'const wasmBase64 = "AA==";') : html);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.PICOCRYPT_CHROMIUM || undefined,
    headless: true
  });
});

after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("a removed selected file clears credentials and permits another attempt without publishing output", async () => {
  const page = await browser.newPage();
  const errors = [], downloads = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("download", download => downloads.push(download));
  try {
    const file = join(directory, "removed.pcv");
    await writeFile(file, "A public test fixture, removed before reading.");
    await page.goto(url);
    await page.locator("#fin").setInputFiles(file);
    await page.locator("#password").fill("public-test-password");
    await page.waitForFunction(() => !document.querySelector("#start").classList.contains("disabled"));
    await unlink(file);
    await page.locator("#start").click();
    await page.waitForFunction(() => /read|unavailable|could not/i.test(document.querySelector("#status").textContent), null, { timeout: 5000 });
    assert.equal(await page.locator("#password").inputValue(), "");
    assert.equal(await page.locator("#cpassword").inputValue(), "");
    assert.equal(await page.locator("#fin").isDisabled(), false);
    assert.equal(await page.locator("#start").isDisabled(), true);
    assert.deepEqual(downloads, []);
    assert.deepEqual(errors, []);
    await writeFile(file, "The reselected file must be available for a retry.");
    await page.locator("#fin").setInputFiles(file);
    await page.locator("#password").fill("retry-password");
    await page.waitForFunction(() => !document.querySelector("#start").disabled);
    assert.doesNotMatch(await page.locator("#status").textContent(), /loading/i);
  } finally {
    await page.close();
  }
});

test("keyboard users cannot edit credentials or start an operation before selecting a file", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(url);
    assert.equal(await page.locator("#password").isDisabled(), true);
    assert.equal(await page.locator("#cpassword").isDisabled(), true);
    assert.equal(await page.locator("#start").isDisabled(), true);
  } finally {
    await page.close();
  }
});

test("keyboard activation of the file button opens the real picker and enables credentials", async () => {
  const page = await browser.newPage();
  try {
    const file = join(directory, "keyboard-selection.txt");
    await writeFile(file, "Public keyboard file-selection fixture.");
    await page.goto(url);
    await page.locator("#chooseFile").focus();
    const selected = page.waitForEvent("filechooser");
    await page.keyboard.press("Enter");
    await (await selected).setFiles(file);
    assert.equal(await page.locator("#fileLabel").textContent(), "keyboard-selection.txt");
    assert.equal(await page.locator("#password").isDisabled(), false);
  } finally {
    await page.close();
  }
});

test("an empty plaintext remains selected and can start PCV3 creation", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(url);
    await page.locator("#fin").setInputFiles({ name: "empty.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) });
    assert.equal(await page.locator("#password").isDisabled(), false, "PCV3 permits empty plaintext; selection must not discard it");
    await page.locator("#password").fill("public-empty-file-password");
    await page.locator("#cpassword").fill("public-empty-file-password");
    await page.waitForFunction(() => !document.querySelector("#start").disabled);
  } finally {
    await page.close();
  }
});

test("an oversized file is rejected on selection and clears the previous credential", async () => {
  const page = await browser.newPage();
  try {
    const file = join(directory, "oversized.pcv");
    await writeFile(file, "");
    // A sparse real file exercises browser file metadata without allocating or
    // reading a GiB-sized JavaScript buffer.
    await truncate(file, 1024 * 1024 * 1024 + 1);
    await page.goto(url);
    await page.locator("#fin").setInputFiles({ name: "first.pcv", mimeType: "application/octet-stream", buffer: Buffer.from("PCV\0") });
    await page.locator("#password").fill("public-unused-password");
    await page.locator("#fin").setInputFiles(file);
    assert.equal(await page.locator("#password").inputValue(), "");
    assert.equal(await page.locator("#password").isDisabled(), true);
    assert.equal(await page.locator("#start").isDisabled(), true);
    assert.match(await page.locator("#status").textContent(), /at most 1 GiB/);
  } finally {
    await page.close();
  }
});

test("a missing second keyfile fails closed after the first keyfile was read", async () => {
  const page = await browser.newPage();
  const downloads = [], errors = [];
  page.on("download", download => downloads.push(download));
  page.on("pageerror", error => errors.push(error.message));
  try {
    const first = join(directory, "first-keyfile.bin"), second = join(directory, "removed-keyfile.bin");
    await writeFile(first, "public first keyfile");
    await writeFile(second, "public removed keyfile");
    await page.goto(url);
    await page.locator("#fin").setInputFiles({ name: "claimed.pcv", mimeType: "application/octet-stream", buffer: Buffer.from("PCV\0") });
    await page.locator("#advanced summary").click();
    await page.locator("#keyfilesDec").setInputFiles([first, second]);
    await page.waitForFunction(() => !document.querySelector("#start").disabled);
    await unlink(second);
    await page.locator("#start").click();
    await page.waitForFunction(() => /could not read/i.test(document.querySelector("#status").textContent));
    assert.equal(await page.locator("#keyfilesDec").inputValue(), "");
    assert.equal(await page.locator("#fin").isDisabled(), false);
    assert.equal(await page.locator("#start").isDisabled(), true);
    assert.deepEqual(downloads, []);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("an unavailable WebAssembly API shows a handled unsupported-browser state", async () => {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.addInitScript(() => { delete globalThis.WebAssembly; });
    await page.goto(url);
    await page.waitForFunction(() => /unsupported/i.test(document.body.textContent));
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("an invalid embedded engine fails visibly without enabling an operation", async () => {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(`${url}/corrupted-engine`);
    await page.waitForFunction(() => /unable to load/i.test(document.querySelector("#status").textContent));
    assert.equal(await page.locator("#start").isDisabled(), true);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("malformed claimed PCV input never starts a plaintext download", async () => {
  const page = await browser.newPage();
  const downloads = [], errors = [];
  page.on("download", download => downloads.push(download));
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(url);
    await page.locator("#fin").setInputFiles({ name: "claimed.pcv", mimeType: "application/octet-stream", buffer: Buffer.from([0x50, 0x43, 0x56, 0]) });
    await page.locator("#password").fill("public-unused-password");
    await page.waitForFunction(() => !document.querySelector("#start").disabled);
    await page.locator("#start").click();
    await page.waitForFunction(() => /unsupported|corrupt|invalid/i.test(document.querySelector("#status").textContent), null, { timeout: 5000 });
    assert.equal(await page.locator("#password").inputValue(), "");
    assert.equal(await page.locator("#fin").isDisabled(), false);
    assert.deepEqual(downloads, []);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("a deniable volume can be selected for decryption without relying on its filename", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(url);
    await page.locator("#fin").setInputFiles({ name: "ordinary-looking.bin", mimeType: "application/octet-stream", buffer: Buffer.from("public file fixture") });
    await page.locator("#operation").selectOption("decrypt");
    await page.locator("#advanced summary").click();
    await page.locator("#pcv3D1").check();
    await page.locator("#password").fill("public-test-password");
    await page.waitForFunction(() => !/^Loading/.test(document.querySelector("#status").textContent));
    assert.equal(await page.locator("#start").isDisabled(), false);
    assert.equal(await page.locator("#cpassword").isVisible(), false);
    assert.equal(await page.locator("#keyfilesDec").isVisible(), true);
  } finally {
    await page.close();
  }
});

test("PCV3 creation accepts a keyfile-only credential and D1 requires a chosen output filename", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(url);
    await page.locator("#fin").setInputFiles({ name: "plain.txt", mimeType: "text/plain", buffer: Buffer.from("public file fixture") });
    await page.locator("#advanced summary").click();
    await page.locator("#keyfilesEnc").setInputFiles({ name: "public-keyfile.bin", mimeType: "application/octet-stream", buffer: Buffer.from("public keyfile fixture") });
    await page.waitForFunction(() => !/^Loading/.test(document.querySelector("#status").textContent));
    assert.equal(await page.locator("#start").isDisabled(), false);
    assert.equal(await page.locator("#password").inputValue(), "");
    await page.locator("#deniability").check();
    assert.equal(await page.locator("#start").isDisabled(), true);
    await page.locator("#outputName").fill("chosen-output.bin");
    assert.equal(await page.locator("#start").isDisabled(), false);
  } finally {
    await page.close();
  }
});

test("an over-limit PCV3 plaintext is refused before attempting to read a now-missing file", async () => {
  const page = await browser.newPage();
  const downloads = [], errors = [];
  page.on("download", download => downloads.push(download));
  page.on("pageerror", error => errors.push(error.message));
  try {
    const workerPromise = page.waitForEvent("worker");
    await page.goto(url);
    const worker = await workerPromise;
    await page.waitForFunction(() => !/^Loading/.test(document.querySelector("#status").textContent));
    const { maxPlaintextBytes } = await worker.evaluate(() => picocryptCapabilities());
    assert.ok(Number.isSafeInteger(maxPlaintextBytes) && maxPlaintextBytes > 0 && maxPlaintextBytes < 1024 * 1024 * 1024);
    const file = join(directory, "over-pcv3-plaintext-limit.txt");
    await writeFile(file, "");
    await truncate(file, maxPlaintextBytes + 1);
    await page.locator("#fin").setInputFiles(file);
    await page.locator("#password").fill("public-unused-password");
    await page.locator("#cpassword").fill("public-unused-password");
    await unlink(file);
    await page.locator("#start").click();
    await page.waitForFunction(() => /browser limit/i.test(document.querySelector("#status").textContent));
    assert.equal(await page.locator("#password").inputValue(), "");
    assert.deepEqual(downloads, []);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("keyfile admission checks the aggregate size before reading any selected keyfile", async () => {
  const page = await browser.newPage();
  const downloads = [], errors = [];
  page.on("download", download => downloads.push(download));
  page.on("pageerror", error => errors.push(error.message));
  try {
    const workerPromise = page.waitForEvent("worker");
    await page.goto(url);
    const worker = await workerPromise;
    await page.waitForFunction(() => !/^Loading/.test(document.querySelector("#status").textContent));
    const { maxKeyfileBytes } = await worker.evaluate(() => picocryptCapabilities());
    assert.ok(Number.isSafeInteger(maxKeyfileBytes) && maxKeyfileBytes >= 2);
    const first = join(directory, "aggregate-first.bin"), second = join(directory, "aggregate-second.bin");
    await writeFile(first, "");
    await writeFile(second, "");
    await truncate(first, Math.floor(maxKeyfileBytes / 2));
    await truncate(second, maxKeyfileBytes - Math.floor(maxKeyfileBytes / 2) + 1);
    await page.locator("#fin").setInputFiles({ name: "claimed.pcv", mimeType: "application/octet-stream", buffer: Buffer.from("PCV\0") });
    await page.locator("#advanced summary").click();
    await page.locator("#keyfilesDec").setInputFiles([first, second]);
    // Chromium resolves disk-backed File metadata lazily. Cache the selected
    // sizes while files exist; otherwise unlinking them can report size zero
    // and correctly exercise the separate read-error path instead of admission.
    const sizes = await page.locator("#keyfilesDec").evaluate(input => Array.from(input.files, file => file.size));
    assert.equal(sizes.reduce((sum, size) => sum + size, 0), maxKeyfileBytes + 1);
    await unlink(first);
    await unlink(second);
    await page.locator("#start").click();
    await page.waitForFunction(() => /browser limit/i.test(document.querySelector("#status").textContent));
    assert.equal(await page.locator("#keyfilesDec").inputValue(), "");
    assert.deepEqual(downloads, []);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("implicit CGJ passwords fail closed in Normal and D1 and release the Worker for a retry", async () => {
  const page = await browser.newPage();
  const downloads = [], errors = [];
  page.on("download", download => downloads.push(download));
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(url);
    await page.locator("#advanced summary").click();
    for (const d1 of [false, true]) {
      for (const unit of ["\u0300", "\u1161"]) {
        await page.locator("#fin").setInputFiles({ name: "plain.txt", mimeType: "text/plain", buffer: Buffer.from("Public CGJ refusal fixture.") });
        await page.locator("#deniability").setChecked(d1);
        if (d1) await page.locator("#outputName").fill("chosen-output.bin");
        await page.locator("#password").fill(unit.repeat(31));
        await page.locator("#cpassword").fill(unit.repeat(31));
        await page.waitForFunction(() => !document.querySelector("#start").disabled);
        const oldWorker = page.workers()[0];
        const closed = new Promise(resolve => oldWorker.once("close", resolve));
        await page.locator("#start").click();
        await page.waitForFunction(() => /invalid input/i.test(document.querySelector("#status").textContent), null, { timeout: 5000 });
        await closed;
        assert.equal(page.workers().includes(oldWorker), false, "Rejected credentials must not retain the operation's WASM heap");
        assert.equal(await page.locator("#password").inputValue(), "");
        assert.equal(await page.locator("#cpassword").inputValue(), "");
        assert.equal(await page.locator("#fin").isDisabled(), false);
        assert.deepEqual(downloads, [], "Profile rejection must not publish an encrypted or plaintext artifact");
      }
    }
    await page.locator("#password").fill("public-retry-password");
    await page.locator("#cpassword").fill("public-retry-password");
    await page.waitForFunction(() => !document.querySelector("#start").disabled);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("a file exactly at the PCV3 plaintext cap reaches reading without allocating its contents", async () => {
  const page = await browser.newPage();
  const downloads = [];
  page.on("download", download => downloads.push(download));
  try {
    await page.goto(url);
    const file = join(directory, "at-plaintext-limit.txt");
    await writeFile(file, "");
    await truncate(file, 128 * 1024 * 1024);
    await page.locator("#fin").setInputFiles(file);
    assert.equal(await page.locator("#fin").evaluate(input => input.files[0].size), 128 * 1024 * 1024);
    await page.locator("#password").fill("public-boundary-password");
    await page.locator("#cpassword").fill("public-boundary-password");
    await page.waitForFunction(() => !document.querySelector("#start").disabled);
    await unlink(file);
    await page.locator("#start").click();
    await page.waitForFunction(() => /could not read/i.test(document.querySelector("#status").textContent));
    assert.deepEqual(downloads, []);
  } finally {
    await page.close();
  }
});

for (const d1 of [false, true]) {
  test(`an over-limit PCV3 ${d1 ? "D1" : "Normal"} volume is refused without a download`, async () => {
    const page = await browser.newPage();
    const downloads = [];
    page.on("download", download => downloads.push(download));
    try {
      const file = join(directory, d1 ? "over-d1-limit.bin" : "over-normal-limit.pcv");
      await writeFile(file, "PCV\0");
      await truncate(file, 256 * 1024 * 1024 + 1);
      await page.goto(url);
      await page.locator("#fin").setInputFiles(file);
      if (d1) {
        await page.locator("#operation").selectOption("decrypt");
        await page.locator("#advanced summary").click();
        await page.locator("#pcv3D1").check();
      }
      await page.locator("#password").fill("public-boundary-password");
      await page.waitForFunction(() => !document.querySelector("#start").disabled);
      await page.locator("#start").click();
      await page.waitForFunction(() => /browser limit/i.test(document.querySelector("#status").textContent), null, { timeout: 5000 });
      assert.equal(await page.locator("#password").inputValue(), "");
      assert.deepEqual(downloads, []);
      await unlink(file);
    } finally {
      await page.close();
    }
  });
}

test("keyfile order supports one key and resets when the active selection changes", async () => {
  const page = await browser.newPage();
  const key = name => ({ name, mimeType: "application/octet-stream", buffer: Buffer.from(name) });
  try {
    await page.goto(url);
    await page.locator("#fin").setInputFiles(key("volume.pcv"));
    await page.waitForFunction(() => /^Ready/.test(document.querySelector("#status").textContent));
    const advanced = page.locator("#advanced summary");
    await advanced.click();
    const ordered = page.getByLabel("Use ordered keyfiles");
    const keys = page.locator("#keyfilesDec");
    const order = page.getByLabel("Keyfile order", { exact: true });
    assert.equal(await ordered.isVisible(), false);

    const picker = page.waitForEvent("filechooser");
    await keys.click();
    await (await picker).setFiles([key("one.key")]);
    await ordered.check();
    assert.equal(await order.isVisible(), false, "Ordering mode is valid with a single key, but it cannot be moved");

    await keys.setInputFiles([key("zebra.key"), key("middle.key"), key("alpha.key")]);
    assert.equal(await ordered.isChecked(), false);
    await ordered.check();
    const filenames = () => order.locator("option").allTextContents();
    assert.deepEqual(await filenames(), ["zebra.key", "middle.key", "alpha.key"]);
    const moveUp = page.getByRole("button", { name: "Move up" });
    const moveDown = page.getByRole("button", { name: "Move down" });
    assert.equal(await moveUp.isDisabled(), true);
    await order.selectOption({ label: "middle.key" });
    await moveDown.click();
    assert.deepEqual(await filenames(), ["zebra.key", "alpha.key", "middle.key"]);
    assert.equal(await moveDown.isDisabled(), true);

    await advanced.click();
    assert.equal(await order.isVisible(), false);
    await advanced.click();
    assert.deepEqual(await filenames(), ["zebra.key", "alpha.key", "middle.key"]);
    await page.locator("#operation").selectOption("encrypt");
    assert.equal(await ordered.isVisible(), false);
    assert.equal(await ordered.isChecked(), false);
    assert.deepEqual(await filenames(), []);
    assert.equal(await keys.inputValue(), "");
  } finally {
    await page.close();
  }
});

test("the self-contained language picker switches scripts without losing file selection or credentials", async () => {
  const page = await browser.newPage({ locale: "zh-TW", viewport: { width: 320, height: 640 } });
  try {
    await page.goto(url);
    await page.waitForFunction(() => document.getElementById("status").dataset.i18n === "ready");
    assert.equal(await page.locator("html").getAttribute("lang"), "zh-Hant");
    const file = { name: "<file>.txt", mimeType: "text/plain", buffer: Buffer.from("test") };
    await page.locator("#fin").setInputFiles(file);
    await page.locator("#password").fill("test");
    await page.locator("#cpassword").fill("test");
    const picker = page.locator("#languages summary");
    const search = page.locator("#languageSearch");
    await picker.click();
    await search.fill("not-a-language");
    await search.press("Enter");
    assert.equal(await page.locator("#noLanguages").isVisible(), true);
    await search.fill("pt_pt");
    await search.press("Enter");
    assert.equal(await page.locator("html").getAttribute("lang"), "pt-PT");
    await picker.click();
    await search.fill("العربية");
    await search.press("Enter");
    assert.equal(await page.locator("html").getAttribute("dir"), "rtl");
    assert.equal(await page.locator("#fileLabel").textContent(), file.name);
    assert.equal(await page.locator("#fileLabel *").count(), 0);
    assert.equal(await page.locator("#start").isEnabled(), true);
    assert.equal(await page.locator("#password").inputValue(), "test");
    assert.equal(await page.locator("#cpassword").inputValue(), "test");
    assert.notEqual(await page.locator("#status").textContent(), "Ready.");
    assert.equal(await page.locator("#notice").textContent().then(value => value.includes("{size}")), false);
    await picker.click();
    await search.fill("francais");
    await search.press("Enter");
    assert.equal(await page.locator("html").getAttribute("lang"), "fr");
    assert.equal(await page.locator("html").getAttribute("dir"), "ltr");
  } finally {
    await page.close();
  }
});

test("each bundled language covers the operation warnings, controls and engine messages", async () => {
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 320, height: 640 } });
  try {
    await page.goto(url);
    const catalogs = JSON.parse(await page.locator("#translations").textContent());
    const expected = Object.keys(catalogs.en).sort();
    await page.locator("#advanced summary").click();
    for (const [code, messages] of Object.entries(catalogs)) {
      assert.deepEqual(Object.keys(messages).sort(), expected, code);
      for (const [key, value] of Object.entries(messages)) {
        assert.ok(value.trim(), code + " " + key);
        assert.equal(value.split("{size}").length, catalogs.en[key].split("{size}").length, code + " " + key);
      }
      await page.locator("#languages summary").click();
      await page.locator('#languageList button[lang="' + code + '"]').click();
      assert.equal(await page.locator("html").getAttribute("lang"), code);
      assert.equal(await page.locator("#plaintext").textContent(), messages.plaintext);
      assert.equal(await page.locator("#password").getAttribute("placeholder"), messages.password);
      assert.equal(await page.locator("#start").inputValue(), messages.start);
      assert.equal(await page.locator("#forceDecrypt + span").textContent(), messages.force);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, code);
    }
  } finally {
    await page.close();
  }
});

test("keyfile chooser localizes its caption and never keeps stale keyfile names", async () => {
  const page = await browser.newPage({ locale: "ru-RU" });
  try {
    await page.goto(url);
    await page.locator("#fin").setInputFiles({ name: "input", mimeType: "text/plain", buffer: Buffer.of(1) });
    await page.locator("#advanced summary").click();
    assert.equal(await page.locator("#keyfilesEnc + span").textContent(), "Выбрать ключ-файлы");
    const chooser = page.waitForEvent("filechooser");
    await page.locator("#keyfilesEnc").click();
    await (await chooser).setFiles({ name: "first.key", mimeType: "text/plain", buffer: Buffer.of(2) });
    assert.equal(await page.locator("#keyfilesEncSelection").textContent(), "first.key");
    await page.locator("#operation").selectOption("decrypt");
    assert.equal(await page.locator("#keyfilesEncSelection").textContent(), "");
    assert.equal(await page.locator("#keyfilesDecSelection").textContent(), "");
  } finally {
    await page.close();
  }
});
