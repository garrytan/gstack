/**
 * DOCX image sizing (#2753). html-to-docx 2.0.0 imports image-size ^2.2.0
 * externally (fixing GHSA-5p2g-fcmc-qvqq and GHSA-w3rx-r6r6-pgpr at runtime
 * as well as in the lockfile). The golden document.xml pins the Word output
 * the upgrade must not move, and guardDocxImages stays in place as
 * defense-in-depth so ICNS bytes never reach the converter.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";

import { guardDocxImages } from "../src/docx-images";
import { generate } from "../src/orchestrator";
import {
  bufferZipSource,
  decodeZipEntryPayload,
  fdZipSource,
  findZipCentralDirectory,
  parseZipCentralEntries,
  readZipCentralDirectory,
  readZipLocalPayload,
  type ZipCentralEntry,
} from "../../lib/zip-reader";
import { listZipEntries, readZipEntry } from "./helpers/zip";

const FIXTURES = path.join(import.meta.dir, "fixtures", "docx-images");
const EMU_PER_PX = 9525;
const IMAGES = [
  { file: "wide.png", ext: "png", width: 120, height: 48 },
  { file: "tall.jpg", ext: "jpeg", width: 30, height: 90 },
  { file: "square.gif", ext: "gif", width: 64, height: 64 },
];

/** GHSA-w3rx-r6r6-pgpr: valid ICNS magic and a zero-length entry. */
function icnsLoop(): Buffer {
  const buf = Buffer.alloc(24);
  buf.write("icns", 0);
  buf.writeUInt32BE(24, 4);
  buf.write("ic08", 8);
  return buf;
}

describe("make-pdf --to docx image sizing", () => {
  test("embeds every image at its pixel size, matching the image-size 1.x output", async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "make-pdf-docx-images-"));
    try {
      const out = path.join(workDir, "out.docx");
      await generate({ input: path.join(FIXTURES, "doc.md"), output: out, to: "docx", quiet: true });

      const xml = readZipEntry(out, "word/document.xml").toString("utf8");
      const extents = [...xml.matchAll(/<wp:extent cx="(\d+)" cy="(\d+)"\/>/g)].map(m => [Number(m[1]), Number(m[2])]);
      expect(extents).toEqual(IMAGES.map(img => [img.width * EMU_PER_PX, img.height * EMU_PER_PX]));

      const media = listZipEntries(out).filter(name => /^word\/media\/.+/.test(name));
      expect(media).toHaveLength(IMAGES.length);
      for (const [i, img] of IMAGES.entries()) {
        expect(media[i]!.endsWith(`.${img.ext}`)).toBe(true);
        expect(readZipEntry(out, media[i]!).equals(fs.readFileSync(path.join(FIXTURES, img.file)))).toBe(true);
      }

      const normalized = xml.replace(/image-[0-9a-f]{32}\.(png|jpeg|gif)/g, "image-ID.$1");
      const golden = fs.readFileSync(path.join(FIXTURES, "document.golden.xml"), "utf8").replace(/\r\n/g, "\n");
      expect(normalized.trimEnd()).toBe(golden.trimEnd());
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("the guard drops ICNS images however the tag is spelled and keeps every other format", () => {
    const icns = "data:image/png;base64," + icnsLoop().toString("base64");
    const png = "data:image/png;base64," + fs.readFileSync(path.join(FIXTURES, "wide.png")).toString("base64");
    const bmp = "data:image/bmp;base64," + Buffer.from("BM" + "\0".repeat(52)).toString("base64");
    const warnings: string[] = [];
    const guard = (html: string) => guardDocxImages(html, msg => warnings.push(msg));
    expect(guard(`<p><img src="${png}"><img src="${bmp}"></p>`)).toBe(`<p><img src="${png}"><img src="${bmp}"></p>`);
    expect(warnings).toEqual([]);
    for (const tag of [
      `<img src="${icns}">`,
      `<img src='${icns}' alt="x">`,
      `<img src=${icns}>`,
      `<IMG SRC="${icns}">`,
      `<img data-src="${png}" src="${icns}">`,
      `<img src="${icns.replace("base64,a", "base64,%61")}">`,
      `<img src="${icns.replace(";", "%3B")}">`,
      `<img src=${icns.replace(":", "%3A")}>`,
    ]) expect(guard(`<p>${tag}</p>`)).toBe("<p></p>");
    expect(warnings).toHaveLength(8);
  });

  test("a tag the regex misreads fails closed through html-to-docx's own parser", () => {
    const icns = "data:image/png;base64," + icnsLoop().toString("base64");
    expect(() => guardDocxImages(`<p><img alt=">" src="${icns}"></p>`, () => {})).toThrow("hides an ICNS image");
  });

  test("the re-parse uses the html-to-vdom copy html-to-docx loads", () => {
    const fromDocx = require.resolve("html-to-vdom/package.json", { paths: [path.dirname(require.resolve("html-to-docx/package.json"))] });
    expect(fromDocx).toBe(require.resolve("html-to-vdom/package.json"));
  });

  test("html-to-docx imports external image-size 2.x instead of bundling 1.x", () => {
    const docxDir = path.dirname(require.resolve("html-to-docx/package.json"));
    const esm = fs.readFileSync(path.join(docxDir, "dist", "index.mjs"), "utf8");
    const cjs = fs.readFileSync(path.join(docxDir, "dist", "index.cjs"), "utf8");
    expect(esm).toMatch(/from ["']image-size["']/);
    expect(cjs).toMatch(/require\(["']image-size["']\)/);
    const imgSizePkgPath = require.resolve("image-size/package.json", { paths: [docxDir] });
    expect(imgSizePkgPath).toBe(require.resolve("image-size/package.json"));
    const imgSizePkg = JSON.parse(fs.readFileSync(imgSizePkgPath, "utf8"));
    expect(Bun.semver.satisfies(imgSizePkg.version, ">=2.2.0")).toBe(true);
  });

  test("unreadable inline images never leak base64 bytes to stderr and fail closed under --strict", () => {
    // Valid 8-byte PNG signature so signedExtensionMime accepts it as image/png,
    // followed by corrupt non-IHDR payload carrying a private sentinel string.
    const sentinel = "PRIVATE-SCREENSHOT-SENTINEL-DO-NOT-LOG";
    const damagedPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from(sentinel, "utf8"),
    ]);
    const b64 = damagedPng.toString("base64");
    const dataUri = `data:image/png;base64,${b64}`;

    expect(() => guardDocxImages(`<p><img alt=">" src="${dataUri}"></p>`, () => {})).toThrow("hides an unreadable or unsupported inline image");

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "make-pdf-docx-damaged-"));
    try {
      fs.writeFileSync(path.join(workDir, "damaged.png"), damagedPng);
      fs.writeFileSync(path.join(workDir, "doc.md"), `# Damaged\n\n![local](damaged.png)\n\n![inline](${dataUri})\n`);
      const out = path.join(workDir, "out.docx");

      // Default (non-strict, verbose): succeeds, warns without payload, drops damaged images.
      const warnScript = `import { generate } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "orchestrator.ts"))};
await generate({ input: ${JSON.stringify(path.join(workDir, "doc.md"))}, output: ${JSON.stringify(out)}, to: "docx" });`;
      const warnRun = Bun.spawnSync([process.execPath, "-e", warnScript], { timeout: 30_000, stdout: "pipe", stderr: "pipe" });
      expect(warnRun.exitCode).toBe(0);
      expect(warnRun.stderr.toString()).toContain("docx: dropped an unreadable or unsupported inline image");
      expect(warnRun.stderr.toString()).not.toContain(b64);
      expect(readZipEntry(out, "word/document.xml").toString("utf8")).not.toContain("<w:drawing>");

      // Default (non-strict, quiet): succeeds, drops damaged images, zero stderr output.
      const quietScript = `import { generate } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "orchestrator.ts"))};
await generate({ input: ${JSON.stringify(path.join(workDir, "doc.md"))}, output: ${JSON.stringify(out)}, to: "docx", quiet: true });`;
      const quietRun = Bun.spawnSync([process.execPath, "-e", quietScript], { timeout: 30_000, stdout: "pipe", stderr: "pipe" });
      expect(quietRun.exitCode).toBe(0);
      expect(quietRun.stderr.toString()).toBe("");
      expect(readZipEntry(out, "word/document.xml").toString("utf8")).not.toContain("<w:drawing>");

      // Strict + quiet: fails with StrictModeError and never echoes base64 bytes to stderr or message.
      const strictScript = `import { generate } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "orchestrator.ts"))};
try {
  await generate({ input: ${JSON.stringify(path.join(workDir, "doc.md"))}, output: ${JSON.stringify(out)}, to: "docx", quiet: true, strict: true });
  console.log("UNEXPECTED_OK");
} catch (err) {
  console.log(err.name + ":" + err.message);
}`;
      const strictRun = Bun.spawnSync([process.execPath, "-e", strictScript], { timeout: 30_000, stdout: "pipe", stderr: "pipe" });
      expect(strictRun.exitCode).toBe(0);
      expect(strictRun.stdout.toString().trim()).toContain("StrictModeError:docx: dropped an unreadable or unsupported inline image");
      expect(strictRun.stdout.toString()).not.toContain(b64);
      expect(strictRun.stderr.toString()).toBe("");
      expect(strictRun.stderr.toString()).not.toContain(b64);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("guard matches html-to-docx base64 decoder, multiline payloads, missing src, and slashless MIME", () => {
    const validPngB64 = fs.readFileSync(path.join(FIXTURES, "wide.png")).toString("base64");
    const wrappedPngB64 = validPngB64.slice(0, 40) + "\r\n" + validPngB64.slice(40, 80) + "\n" + validPngB64.slice(80);
    const wrappedHtml = `<p><img src="data:image/png;base64,${wrappedPngB64}"></p>`;
    const keptWarnings: string[] = [];
    expect(guardDocxImages(wrappedHtml, msg => keptWarnings.push(msg), { strict: true })).toBe(wrappedHtml);
    expect(keptWarnings).toEqual([]);

    // Non-ASCII code unit >= 128 whose low byte equals 'i' (0x69): Bun Buffer.from decodes it,
    // but html-to-docx base64ToBytes skips >= 128 and would otherwise warn with the raw URI.
    const sneakyNonAscii = String.fromCharCode(0x0100 + validPngB64.charCodeAt(0)) + validPngB64.slice(1);
    const nonAsciiUri = `data:image/png;base64,${sneakyNonAscii}`;
    const dropWarnings: string[] = [];
    expect(guardDocxImages(`<p><img src="${nonAsciiUri}"></p>`, msg => dropWarnings.push(msg))).toBe("<p></p>");
    expect(guardDocxImages(`<p><img alt="chart"></p>`, msg => dropWarnings.push(msg))).toBe("<p></p>");
    expect(guardDocxImages(`<p><img src="data:image;base64,${validPngB64}"></p>`, msg => dropWarnings.push(msg))).toBe("<p></p>");
    expect(dropWarnings).toHaveLength(3);
    expect(() => guardDocxImages(`<p><img alt=">"></p>`, () => {})).toThrow("hides an unreadable or unsupported inline image");
    expect(() => guardDocxImages(`<p><img alt="chart"></p>`, () => {}, { strict: true })).toThrow("re-run without --strict");

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "make-pdf-docx-parity-"));
    try {
      fs.writeFileSync(
        path.join(workDir, "wrapped.md"),
        `# Wrapped\n\n<img src="data:image/png;base64,${wrappedPngB64}">\n`,
      );
      const wrappedOut = path.join(workDir, "wrapped.docx");
      const wrappedScript = `import { generate } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "orchestrator.ts"))};
await generate({ input: ${JSON.stringify(path.join(workDir, "wrapped.md"))}, output: ${JSON.stringify(wrappedOut)}, to: "docx", quiet: true, strict: true });`;
      const wrappedRun = Bun.spawnSync([process.execPath, "-e", wrappedScript], { timeout: 30_000, stdout: "pipe", stderr: "pipe" });
      expect(wrappedRun.exitCode).toBe(0);
      expect(wrappedRun.stderr.toString()).toBe("");
      expect(readZipEntry(wrappedOut, "word/document.xml").toString("utf8")).toContain("<w:drawing>");

      fs.writeFileSync(
        path.join(workDir, "bad.md"),
        `# Bad\n\n<img src="${nonAsciiUri}">\n\n<img alt="chart">\n`,
      );
      const badOut = path.join(workDir, "bad.docx");
      const badScript = `import { generate } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "orchestrator.ts"))};
await generate({ input: ${JSON.stringify(path.join(workDir, "bad.md"))}, output: ${JSON.stringify(badOut)}, to: "docx", quiet: true });`;
      const badRun = Bun.spawnSync([process.execPath, "-e", badScript], { timeout: 30_000, stdout: "pipe", stderr: "pipe" });
      expect(badRun.exitCode).toBe(0);
      expect(badRun.stderr.toString()).toBe("");
      expect(readZipEntry(badOut, "word/document.xml").toString("utf8")).not.toContain("<w:drawing>");
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("attribute scanner ignores src= inside other attributes and enforces offline posture on unquoted remote URLs", async () => {
    const validPng = fs.readFileSync(path.join(FIXTURES, "wide.png"));
    const pngUri = "data:image/png;base64," + validPng.toString("base64");

    // alt="Set src=auto" before the real src must keep the valid image unchanged.
    const altHtml = `<p><img alt="Set src=auto" src="${pngUri}"></p>`;
    const altWarnings: string[] = [];
    expect(guardDocxImages(altHtml, msg => altWarnings.push(msg), { strict: true })).toBe(altHtml);
    expect(altWarnings).toEqual([]);

    // Double-encoded newline (%250A) in raw data URI fails createMediaFile after second decode; guard drops it.
    const doubleEnc = `<p><img src="data:image/png;base64,%250A${validPng.toString("base64")}"></p>`;
    const dblWarnings: string[] = [];
    expect(guardDocxImages(doubleEnc, msg => dblWarnings.push(msg))).toBe("<p></p>");
    expect(dblWarnings).toHaveLength(1);

    // HTML comments containing <img> tags are ignored untouched.
    const commented = `<!-- <img src="http://127.0.0.1:1/nope.png"> --><p>ok</p>`;
    const commentWarnings: string[] = [];
    expect(guardDocxImages(commented, msg => commentWarnings.push(msg), { strict: true })).toBe(commented);
    expect(commentWarnings).toEqual([]);

    // Spin up a loopback server to verify offline mode makes zero requests even for unquoted http(s) src,
    // and --allow-network redacts signed query params on error pages and fails closed under --strict.
    let hits = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        hits += 1;
        const url = new URL(req.url);
        if (url.pathname === "/good.png") {
          return new Response(validPng, { status: 200, headers: { "content-type": "image/png" } });
        }
        return new Response("<html><body>403 Expired</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      },
    });

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "make-pdf-docx-remote-"));
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;

      // 1. Offline mode (default): unquoted remote <img src=...> must be blocked with ZERO requests.
      const unquotedMd = path.join(workDir, "offline.md");
      fs.writeFileSync(unquotedMd, `# Offline\n\n<img src=${baseUrl}/good.png?sig=OFFLINE-SECRET>\n`);
      const offlineOut = path.join(workDir, "offline.docx");
      await generate({ input: unquotedMd, output: offlineOut, to: "docx", quiet: true });
      expect(hits).toBe(0);
      expect(readZipEntry(offlineOut, "word/document.xml").toString("utf8")).not.toContain("<w:drawing>");

      // Obfuscated unquoted remote <img> with '>' in alt fails closed in offline mode with ZERO requests.
      expect(() => guardDocxImages(`<p><img alt=">" src=${baseUrl}/good.png></p>`, () => {})).toThrow("hides a remote image");
      expect(hits).toBe(0);

      const runScript = async (script: string) => {
        const proc = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { exitCode, stdout, stderr };
      };

      // 2. --allow-network with a valid remote PNG (and alt="Set src=auto" + signed query): embeds cleanly.
      const goodMd = path.join(workDir, "good.md");
      fs.writeFileSync(goodMd, `# Good\n\n<img alt="Set src=auto" src="${baseUrl}/good.png?a=1&amp;sig=KEEP-SECRET">\n`);
      const goodOut = path.join(workDir, "good.docx");
      const goodRun = await runScript(`import { generate } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "orchestrator.ts"))};
await generate({ input: ${JSON.stringify(goodMd)}, output: ${JSON.stringify(goodOut)}, to: "docx", allowNetwork: true, quiet: true, strict: true });`);
      expect(goodRun.exitCode).toBe(0);
      expect(goodRun.stderr).toBe("");
      expect(readZipEntry(goodOut, "word/document.xml").toString("utf8")).toContain("<w:drawing>");

      // 3. --allow-network with a signed URL returning an HTML error page:
      //    - verbose warns with redacted URL (no signing query!)
      //    - quiet emits ZERO stderr
      //    - strict throws StrictModeError with redacted URL (no signing query!)
      const secretQuery = "SIG-TOKEN-DO-NOT-LEAK-98765";
      const errMd = path.join(workDir, "err.md");
      fs.writeFileSync(errMd, `# Err\n\n<img src="${baseUrl}/signed.png?sig=${secretQuery}">\n`);
      const errOut = path.join(workDir, "err.docx");

      const warnRun = await runScript(`import { generate } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "orchestrator.ts"))};
await generate({ input: ${JSON.stringify(errMd)}, output: ${JSON.stringify(errOut)}, to: "docx", allowNetwork: true });`);
      expect(warnRun.exitCode).toBe(0);
      expect(warnRun.stderr).toContain(`docx: skipped remote image that could not be loaded (${baseUrl}/signed.png)`);
      expect(warnRun.stderr).not.toContain(secretQuery);

      const quietRun = await runScript(`import { generate } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "orchestrator.ts"))};
await generate({ input: ${JSON.stringify(errMd)}, output: ${JSON.stringify(errOut)}, to: "docx", allowNetwork: true, quiet: true });`);
      expect(quietRun.exitCode).toBe(0);
      expect(quietRun.stderr).toBe("");

      const strictRun = await runScript(`import { generate } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "orchestrator.ts"))};
try {
  await generate({ input: ${JSON.stringify(errMd)}, output: ${JSON.stringify(errOut)}, to: "docx", allowNetwork: true, quiet: true, strict: true });
  console.log("UNEXPECTED_OK");
} catch (err) {
  console.log(err.name + ":" + err.message);
}`);
      expect(strictRun.exitCode).toBe(0);
      expect(strictRun.stdout.trim()).toContain(`StrictModeError:docx: skipped remote image that could not be loaded (${baseUrl}/signed.png)`);
      expect(strictRun.stdout).not.toContain(secretQuery);
      expect(strictRun.stderr).toBe("");
    } finally {
      server.stop(true);
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("an ICNS file named .png is dropped with a warning instead of hanging the conversion", () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "make-pdf-docx-icns-"));
    try {
      fs.writeFileSync(path.join(workDir, "evil.png"), icnsLoop());
      fs.writeFileSync(path.join(workDir, "doc.md"), "# ICNS\n\n![evil](evil.png)\n\n![inline](data:image/png;base64," + icnsLoop().toString("base64") + ")\n");
      const out = path.join(workDir, "out.docx");
      const script = `import { generate } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "orchestrator.ts"))};
await generate({ input: ${JSON.stringify(path.join(workDir, "doc.md"))}, output: ${JSON.stringify(out)}, to: "docx" });`;
      const run = Bun.spawnSync([process.execPath, "-e", script], { timeout: 30_000, stdout: "pipe", stderr: "pipe" });
      const stderr = run.stderr.toString();
      expect(run.exitCode).toBe(0);
      expect(stderr).toContain("not a recognized image (png, jpeg, gif, webp, svg): evil.png");
      expect(stderr.match(/docx: dropped an ICNS image/g)).toHaveLength(1);
      expect(readZipEntry(out, "word/document.xml").toString("utf8")).not.toContain("<w:drawing>");
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("pure-TypeScript zip reader handles deflated, data-descriptor, ZIP64, and corrupt entries", () => {
    const buildZip = (items: Array<{ name: string; data: Buffer; method: 0 | 8; dataDescriptor?: boolean; zip64?: boolean; corruptCrc?: boolean }>): Buffer => {
      const locals: Buffer[] = [];
      const centrals: Buffer[] = [];
      let offset = 0;
      for (const item of items) {
        const nameBuf = Buffer.from(item.name, "utf8");
        const payload = item.method === 8 ? zlib.deflateRawSync(item.data) : item.data;
        const crc = ((zlib.crc32(item.data) >>> 0) ^ (item.corruptCrc ? 1 : 0)) >>> 0;
        const flags = 0x0800 | (item.dataDescriptor ? 0x0008 : 0);

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(item.zip64 ? 45 : 20, 4);
        local.writeUInt16LE(flags, 6);
        local.writeUInt16LE(item.method, 8);
        local.writeUInt32LE(item.dataDescriptor ? 0 : crc, 14);
        local.writeUInt32LE(item.dataDescriptor ? 0 : payload.length, 18);
        local.writeUInt32LE(item.dataDescriptor ? 0 : item.data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);

        let desc = Buffer.alloc(0);
        if (item.dataDescriptor) {
          desc = Buffer.alloc(16);
          desc.writeUInt32LE(0x08074b50, 0);
          desc.writeUInt32LE(crc, 4);
          desc.writeUInt32LE(payload.length, 8);
          desc.writeUInt32LE(item.data.length, 12);
        }

        let extra = Buffer.alloc(0);
        if (item.zip64) {
          extra = Buffer.alloc(28);
          extra.writeUInt16LE(0x0001, 0);
          extra.writeUInt16LE(24, 2);
          extra.writeBigUInt64LE(BigInt(item.data.length), 4);
          extra.writeBigUInt64LE(BigInt(payload.length), 12);
          extra.writeBigUInt64LE(BigInt(offset), 20);
        }

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(item.zip64 ? 45 : 20, 4);
        central.writeUInt16LE(item.zip64 ? 45 : 20, 6);
        central.writeUInt16LE(flags, 8);
        central.writeUInt16LE(item.method, 10);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(item.zip64 ? 0xffffffff : payload.length, 20);
        central.writeUInt32LE(item.zip64 ? 0xffffffff : item.data.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(extra.length, 30);
        central.writeUInt32LE(item.zip64 ? 0xffffffff : offset, 42);

        locals.push(local, nameBuf, payload, desc);
        centrals.push(central, nameBuf, extra);
        offset += local.length + nameBuf.length + payload.length + desc.length;
      }

      const cdSize = centrals.reduce((sum, b) => sum + b.length, 0);
      const useZip64Eocd = items.some(i => i.zip64);
      const parts: Buffer[] = [...locals, ...centrals];
      if (useZip64Eocd) {
        const z64Offset = offset + cdSize;
        const z64 = Buffer.alloc(56);
        z64.writeUInt32LE(0x06064b50, 0);
        z64.writeBigUInt64LE(44n, 4);
        z64.writeUInt16LE(45, 12);
        z64.writeUInt16LE(45, 14);
        z64.writeBigUInt64LE(BigInt(items.length), 24);
        z64.writeBigUInt64LE(BigInt(items.length), 32);
        z64.writeBigUInt64LE(BigInt(cdSize), 40);
        z64.writeBigUInt64LE(BigInt(offset), 48);
        const loc = Buffer.alloc(20);
        loc.writeUInt32LE(0x07064b50, 0);
        loc.writeBigUInt64LE(BigInt(z64Offset), 8);
        loc.writeUInt32LE(1, 16);
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(0xffff, 8);
        eocd.writeUInt16LE(0xffff, 10);
        eocd.writeUInt32LE(0xffffffff, 12);
        eocd.writeUInt32LE(0xffffffff, 16);
        parts.push(z64, loc, eocd);
      } else {
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(items.length, 8);
        eocd.writeUInt16LE(items.length, 10);
        eocd.writeUInt32LE(cdSize, 12);
        eocd.writeUInt32LE(offset, 16);
        parts.push(eocd);
      }
      return Buffer.concat(parts);
    };

    const archive = buildZip([
      { name: "word/stored.txt", data: Buffer.from("stored-body"), method: 0 },
      { name: "word/deflated.xml", data: Buffer.from("<w:document>hello deflated</w:document>"), method: 8, dataDescriptor: true },
      { name: "word/empty.xml", data: Buffer.alloc(0), method: 8 },
      { name: "word/zip64.txt", data: Buffer.from("zip64-entry"), method: 8, zip64: true },
    ]);
    expect(listZipEntries(archive)).toEqual(["word/stored.txt", "word/deflated.xml", "word/empty.xml", "word/zip64.txt"]);
    expect(readZipEntry(archive, "word/stored.txt").toString("utf8")).toBe("stored-body");
    expect(readZipEntry(archive, "word/deflated.xml").toString("utf8")).toBe("<w:document>hello deflated</w:document>");
    expect(readZipEntry(archive, "word/empty.xml").length).toBe(0);
    expect(readZipEntry(archive, "word/zip64.txt").toString("utf8")).toBe("zip64-entry");
    expect(() => readZipEntry(archive, "word/missing.xml")).toThrow(/zip entry not found/);

    const badCrc = buildZip([{ name: "bad.txt", data: Buffer.from("payload"), method: 8, corruptCrc: true }]);
    expect(() => readZipEntry(badCrc, "bad.txt")).toThrow(/CRC mismatch/);
    expect(() => listZipEntries(Buffer.from("not-a-zip"))).toThrow(/corrupt zip/);
  });

  test("lib/zip-reader enforces source bounds, inflate caps, directory limits, and corrupt-header rejections", () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "zip-reader-contract-"));
    try {
      const sampleFile = path.join(workDir, "sample.bin");
      fs.writeFileSync(sampleFile, "0123456789");
      const bs = bufferZipSource(Buffer.from("0123456789"));
      const fd = fs.openSync(sampleFile, "r");
      try {
        const fsDefault = fdZipSource(fd);
        expect(fsDefault.size).toBe(10);
        expect(fsDefault.read(2, 4).toString("utf8")).toBe("2345");
        expect(fsDefault.read(10, 0).length).toBe(0);

        const fsCapped = fdZipSource(fd, 5);
        expect(fsCapped.read(0, 5).toString("utf8")).toBe("01234");
        for (const src of [bs, fsDefault, fsCapped]) {
          expect(() => src.read(-1, 4)).toThrow(/unexpected end of file/);
          expect(() => src.read(0, -1)).toThrow(/unexpected end of file/);
          expect(() => src.read(Number.NaN, 4)).toThrow(/unexpected end of file/);
          expect(() => src.read(0, Number.NaN)).toThrow(/unexpected end of file/);
          expect(() => src.read(1.5, 2)).toThrow(/unexpected end of file/);
          expect(() => src.read(src.size + 1, 0)).toThrow(/unexpected end of file/);
          expect(() => src.read(src.size - 1, 2)).toThrow(/unexpected end of file/);
        }
        expect(() => fdZipSource(fd, -1)).toThrow(RangeError);
        expect(() => fdZipSource(fd, Number.NaN)).toThrow(RangeError);
      } finally {
        fs.closeSync(fd);
      }

      const raw = Buffer.from("hello-zip-reader-payload");
      const deflated = zlib.deflateRawSync(raw);
      const baseEntry: ZipCentralEntry = {
        name: "entry.txt",
        rawNameBytes: Buffer.from("entry.txt"),
        versionMadeBy: 20,
        flags: 0x0800,
        method: 8,
        crc32: zlib.crc32(raw) >>> 0,
        compressedSize: deflated.length,
        uncompressedSize: raw.length,
        externalAttr: 0,
        localHeaderOffset: 0,
      };
      expect(decodeZipEntryPayload(deflated, baseEntry).toString("utf8")).toBe(raw.toString("utf8"));
      expect(() => decodeZipEntryPayload(deflated, baseEntry, { maxOutputBytes: 4 })).toThrow(
        "zip entry exceeds size limit (4 bytes): entry.txt",
      );
      expect(() =>
        decodeZipEntryPayload(deflated, baseEntry, { maxOutputBytes: 4, limitErrorMessage: "custom cap hit" }),
      ).toThrow("custom cap hit");
      expect(() => decodeZipEntryPayload(deflated, baseEntry, { maxOutputBytes: 0 })).toThrow(
        "zip entry exceeds size limit (0 bytes): entry.txt",
      );
      expect(() => decodeZipEntryPayload(deflated, baseEntry, { maxOutputBytes: Number.NaN })).toThrow(RangeError);
      expect(() => decodeZipEntryPayload(deflated, baseEntry, { maxOutputBytes: -1 })).toThrow(RangeError);
      expect(() => decodeZipEntryPayload(deflated, baseEntry, { maxOutputBytes: Number.POSITIVE_INFINITY })).toThrow(
        RangeError,
      );

      // ZIP64 uncompressedSize > 4 GiB clamps maxOutputLength instead of throwing ERR_OUT_OF_RANGE.
      expect(() =>
        decodeZipEntryPayload(deflated, { ...baseEntry, uncompressedSize: 5_000_000_000 }),
      ).toThrow(/uncompressed size mismatch/);

      // Lying zero-size deflated entry throws size mismatch (not size limit).
      const oneByteDeflated = zlib.deflateRawSync(Buffer.from("x"));
      const lyingZeroEntry: ZipCentralEntry = {
        ...baseEntry,
        name: "lying.txt",
        rawNameBytes: Buffer.from("lying.txt"),
        compressedSize: oneByteDeflated.length,
        uncompressedSize: 0,
        crc32: zlib.crc32(Buffer.alloc(0)) >>> 0,
      };
      expect(() => decodeZipEntryPayload(oneByteDeflated, lyingZeroEntry)).toThrow(/uncompressed size mismatch/);

      // Stored mismatch and unsupported compression method.
      expect(() =>
        decodeZipEntryPayload(raw, { ...baseEntry, method: 0, compressedSize: raw.length - 1, uncompressedSize: raw.length }),
      ).toThrow(/stored entry size mismatch/);
      expect(() => decodeZipEntryPayload(raw, { ...baseEntry, method: 99 })).toThrow(/unsupported zip compression method 99/);

      // Empty archive and archive with EOCD comment.
      const comment = Buffer.from("archive-comment");
      const emptyEocd = Buffer.alloc(22 + comment.length);
      emptyEocd.writeUInt32LE(0x06054b50, 0);
      emptyEocd.writeUInt16LE(comment.length, 20);
      comment.copy(emptyEocd, 22);
      expect(listZipEntries(emptyEocd)).toEqual([]);

      // Multi-disk rejection and maxEntries/maxCdBytes directory limits.
      const multiDisk = Buffer.alloc(22);
      multiDisk.writeUInt32LE(0x06054b50, 0);
      multiDisk.writeUInt16LE(1, 4);
      expect(() => findZipCentralDirectory(bufferZipSource(multiDisk))).toThrow(/unsupported multi-disk zip/);

      const buildSingle = (opts: {
        name?: string;
        data?: Buffer;
        method?: number;
        localMethod?: number;
        flags?: number;
        localFlags?: number;
        declaredUncompressed?: number;
        extraBeforeZip64?: boolean;
        duplicate?: boolean;
      }): Buffer => {
        const name = opts.name ?? "file.txt";
        const data = opts.data ?? Buffer.from("abc");
        const method = opts.method ?? 8;
        const payload = method === 8 ? zlib.deflateRawSync(data) : data;
        const nameBuf = Buffer.from(name, "utf8");
        const crc = zlib.crc32(data) >>> 0;
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(opts.localFlags ?? opts.flags ?? 0x0800, 6);
        local.writeUInt16LE(opts.localMethod ?? method, 8);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(payload.length, 18);
        local.writeUInt32LE(opts.declaredUncompressed ?? data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);

        let extra = Buffer.alloc(0);
        if (opts.extraBeforeZip64) {
          const dummy = Buffer.alloc(6);
          dummy.writeUInt16LE(0x5455, 0);
          dummy.writeUInt16LE(2, 2);
          const z64 = Buffer.alloc(28);
          z64.writeUInt16LE(0x0001, 0);
          z64.writeUInt16LE(24, 2);
          z64.writeBigUInt64LE(BigInt(opts.declaredUncompressed ?? data.length), 4);
          z64.writeBigUInt64LE(BigInt(payload.length), 12);
          z64.writeBigUInt64LE(0n, 20);
          extra = Buffer.concat([dummy, z64]);
        }

        const makeCentral = (): Buffer => {
          const c = Buffer.alloc(46);
          c.writeUInt32LE(0x02014b50, 0);
          c.writeUInt16LE(20, 4);
          c.writeUInt16LE(20, 6);
          c.writeUInt16LE(opts.flags ?? 0x0800, 8);
          c.writeUInt16LE(method, 10);
          c.writeUInt32LE(crc, 16);
          c.writeUInt32LE(opts.extraBeforeZip64 ? 0xffffffff : payload.length, 20);
          c.writeUInt32LE(opts.extraBeforeZip64 ? 0xffffffff : (opts.declaredUncompressed ?? data.length), 24);
          c.writeUInt16LE(nameBuf.length, 28);
          c.writeUInt16LE(extra.length, 30);
          c.writeUInt32LE(opts.extraBeforeZip64 ? 0xffffffff : 0, 42);
          return Buffer.concat([c, nameBuf, extra]);
        };

        const cd = opts.duplicate ? Buffer.concat([makeCentral(), makeCentral()]) : makeCentral();
        const cdOffset = local.length + nameBuf.length + payload.length;
        const count = opts.duplicate ? 2 : 1;
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(count, 8);
        eocd.writeUInt16LE(count, 10);
        eocd.writeUInt32LE(cd.length, 12);
        eocd.writeUInt32LE(cdOffset, 16);
        return Buffer.concat([local, nameBuf, payload, cd, eocd]);
      };

      // Multi-extra-field ZIP64 entry resolves past an earlier non-ZIP64 extra tag.
      const multiExtra = buildSingle({ name: "z64.txt", data: Buffer.from("zip64-multi-extra"), extraBeforeZip64: true });
      expect(readZipEntry(multiExtra, "z64.txt").toString("utf8")).toBe("zip64-multi-extra");

      // Lying zero-size deflated entry through readZipEntry throws uncompressed size mismatch.
      const lyingZip = buildSingle({ name: "lying.txt", data: Buffer.from("x"), method: 8, declaredUncompressed: 0 });
      expect(() => readZipEntry(lyingZip, "lying.txt")).toThrow(/uncompressed size mismatch/);

      // readZipEntry limits, duplicates, encryption, unsupported method, and local header validation.
      const normalZip = buildSingle({ name: "ok.txt", data: Buffer.from("12345") });
      expect(() => readZipEntry(normalZip, "ok.txt", 3)).toThrow("zip entry exceeds size limit (5 > 3)");
      expect(() => readZipEntry(normalZip, "ok.txt", Number.NaN)).toThrow(RangeError);
      expect(() => findZipCentralDirectory(bufferZipSource(normalZip), { maxEntries: 0 })).toThrow(/maximum entry count/);
      expect(() => findZipCentralDirectory(bufferZipSource(normalZip), { maxCdBytes: 10 })).toThrow(/central directory exceeds limit/);
      expect(() => readZipEntry(buildSingle({ name: "dup.txt", duplicate: true }), "dup.txt")).toThrow(/duplicate zip entry/);
      expect(() => readZipEntry(buildSingle({ name: "enc.txt", flags: 0x0801 }), "enc.txt")).toThrow(/encrypted zip entry/);
      expect(() => readZipEntry(buildSingle({ name: "lenc.txt", localFlags: 0x0801 }), "lenc.txt")).toThrow(/encrypted zip entry/);
      expect(() => readZipEntry(buildSingle({ name: "m99.txt", method: 99 }), "m99.txt")).toThrow(/unsupported zip compression method/);
      expect(() => readZipEntry(buildSingle({ name: "mm.txt", method: 8, localMethod: 0 }), "mm.txt")).toThrow(/method mismatch/);

      const { cdOffset, entries } = readZipCentralDirectory(bufferZipSource(normalZip));
      expect(() => readZipLocalPayload(bufferZipSource(normalZip), { ...entries[0]!, localHeaderOffset: -1 }, cdOffset)).toThrow(
        /invalid local header/,
      );
      expect(() => parseZipCentralEntries(Buffer.from([0x50, 0x4b]), 0)).toThrow(/central directory size mismatch/);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });
});
