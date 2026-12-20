import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';

// Isolate module-load side effects (config.mjs reads .env / session from cwd).
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subdl-package-'));
process.chdir(tempDir);

const { downloadSubdlPackage } = await import('../src/telegram-client.mjs');

after(() => {
  try { process.chdir(os.tmpdir()); } catch { }
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { }
});

const noDns = async () => { throw new Error('DNS must not be consulted in these offline tests'); };

function zipWith(files) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content));
  return zip.toBuffer();
}

test('downloadSubdlPackage downloads the batch zip, keeps the subtitles, and repacks the batch', async t => {
  const infoUrl = 'https://subdl.com/s/info/TestId12/deji-meets-girl';
  const batchUrl = 'https://dl.subdl.com/subtitle/123-456?t=test';
  const singleUrl = 'https://dl.subdl.com/subtitle/123/abc?t=test';
  const html = `<html><body>
    <a href="${batchUrl}">batch zip</a>
    <a href="${singleUrl}">01.ass</a>
  </body></html>`;
  const zip = zipWith({
    '01.ass': '[Script Info]\nTitle: 01\n',
    '02.ass': '[Script Info]\nTitle: 02\n',
  });

  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(String(url));
    if (String(url) === infoUrl) {
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (String(url) === batchUrl) {
      return new Response(zip, { status: 200, headers: { 'content-type': 'application/zip' } });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });

  const workDir = fs.mkdtempSync(path.join(tempDir, 'batch-'));
  const result = await downloadSubdlPackage(
    infoUrl, workDir, '[Kazari] Deji Meets Girl - 01 - 12 [Full]', { lookup: noDns },
  );

  assert.ok(result?.filePath && fs.existsSync(result.filePath), 'a subtitle package must be produced');
  assert.equal(result.isArchive, true, 'a multi-episode batch must be published as an archive');
  const entries = new AdmZip(result.filePath).getEntries().map(e => e.entryName);
  assert.deepEqual(entries.sort(), ['01.ass', '02.ass']);
  assert.ok(!calls.includes(singleUrl), 'the batch zip is preferred over individual episode links');
});

test('downloadSubdlPackage refuses an archive that contains no .ass/.srt subtitle', async t => {
  const infoUrl = 'https://subdl.com/s/info/NoSubs99/deji-meets-girl';
  const batchUrl = 'https://dl.subdl.com/subtitle/999-1000?t=test';
  const html = `<html><body><a href="${batchUrl}">batch zip</a></body></html>`;
  const zip = zipWith({ 'readme.txt': 'no subtitles here' });

  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url) === infoUrl) {
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (String(url) === batchUrl) {
      return new Response(zip, { status: 200, headers: { 'content-type': 'application/zip' } });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });

  const workDir = fs.mkdtempSync(path.join(tempDir, 'nosubs-'));
  const result = await downloadSubdlPackage(infoUrl, workDir, 'Release', { lookup: noDns });
  assert.equal(result, null, 'a font/asset-only package must never be published');
});
