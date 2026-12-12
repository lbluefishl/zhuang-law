import 'dotenv/config';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

import { createR2Client, uploadToR2 } from './lib/r2.js';
import { createSupabaseAdmin } from './lib/supabase.js';

// One-off trial: re-encode a representative SAMPLE of videos already on
// the site at the new client-side compression's target bitrate, to see
// both the real size reduction and -- the actual point of this script --
// whether it clears up Stream's stalls once real compressed files are
// live, before committing to recompressing everything.
//
// Runs the exact same browser code the real upload page uses
// (docs/js/upload-media.js's compressVideo, via mediabunny) inside a real
// headless Chromium (Playwright), driven from here -- not the live site,
// not a browser tab. This sidesteps needing any R2 CORS or site change
// just to test on videos that already exist: originals are downloaded
// the same way fix-video-thumbnails.js already does (plain HTTPS GET to
// the public R2 domain), and the compressed result is read back out of
// the page over a local HTTP POST, not through Playwright's own
// evaluate() return value, which isn't meant for tens of MB of bytes.
//
// REVERSIBLE: every original file is left in R2 untouched. The compressed
// result is uploaded under a brand new key and the media row's r2_key is
// repointed at it -- recompress-revert-log.json records exactly what the
// old key/width/height were for every row this touches, so any of them
// can be pointed back at the original with a single update.
//
// Usage: node test-recompress.js [--limit N] [--bitrate MBPS] [--dry-run]
//
// --bitrate is what gets *requested* here, not necessarily what comes out:
// Chromium's software H.264 encoder (no GPU in this environment) was
// measured consistently landing at ~2x whatever bitrate was requested,
// regardless of content -- confirmed across multiple videos and multiple
// target values (1, 2.5, 5 Mbps all showed the same ~2x ratio). Safari's
// hardware encoder, on an actual iPhone, hit the real upload page's
// target exactly with no such overshoot (see the first real-device test:
// requesting 2.5 Mbps produced a file whose size matches 2.5 Mbps exactly).
// So to approximate what a real phone upload at some target X would
// actually produce, request X/2 here.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const R2_PUBLIC_URL = 'https://pub-0c7dce75c90b4ee49f3096b18877488d.r2.dev';
const DOCS_JS_DIR = path.join(__dirname, '..', 'docs', 'js');
const REVERT_LOG_PATH = path.join(__dirname, 'recompress-revert-log.json');

// A ~275-video run takes a couple of hours end to end -- a single
// transient network blip (observed: one ETIMEDOUT during the very first
// measuring pass) shouldn't be able to kill the whole thing. Retries with
// backoff instead of failing the entire run over what's usually a
// one-off hiccup.
async function fetchWithRetry(url, options, attempts = 4) {
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, options);
    } catch (err) {
      if (i === attempts - 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, 2000 * (i + 1)));
    }
  }
  throw new Error('unreachable');
}

function parseArgs(argv) {
  const limitFlag = argv.indexOf('--limit');
  const bitrateFlag = argv.indexOf('--bitrate');
  return {
    limit: limitFlag !== -1 ? Number(argv[limitFlag + 1]) : 20,
    bitrateMbps: bitrateFlag !== -1 ? Number(argv[bitrateFlag + 1]) : 5,
    dryRun: argv.includes('--dry-run'),
  };
}

// Mirrors upload-media.js's compressTargetSize exactly -- duplicated
// rather than imported because that module targets a fixed bitrate
// constant, and this script needs to pass a configurable one through to
// the browser-side call instead.
const COMPRESS_SHORT_SIDE = 720;
function compressTargetSize(width, height) {
  const shortSide = Math.min(width, height);
  if (shortSide <= COMPRESS_SHORT_SIDE) return { width, height };
  const scale = COMPRESS_SHORT_SIDE / shortSide;
  return {
    width: Math.round((width * scale) / 2) * 2,
    height: Math.round((height * scale) / 2) * 2,
  };
}

// Spreads the sample across the whole BITRATE range (not total file
// size) -- bitrate (bytes needed per second of playback) is what
// actually determines whether a video stalls on a given connection, not
// how big the file is overall. A long video at a modest bitrate can be
// huge in total yet stream fine; a short clip at a high bitrate can be
// small in total yet stall badly. Sampling by size would mostly just
// pick out the longest videos, confounding duration with the thing this
// is actually trying to test.
function stratifiedSample(sortedByBitrate, count) {
  if (sortedByBitrate.length <= count) return sortedByBitrate;
  if (count === 1) return [sortedByBitrate[sortedByBitrate.length - 1]]; // just the highest-bitrate one
  const picked = [];
  const seen = new Set();
  for (let i = 0; i < count; i++) {
    const idx = Math.round((i * (sortedByBitrate.length - 1)) / (count - 1));
    if (!seen.has(idx)) {
      seen.add(idx);
      picked.push(sortedByBitrate[idx]);
    }
  }
  return picked;
}

function startLocalServer(getInputBuffer, onOutput) {
  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/harness.html') {
        const html = await fs.readFile(path.join(__dirname, 'recompress-harness.html'));
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/js-proxy/')) {
        const name = decodeURIComponent(req.url.slice('/js-proxy/'.length));
        const filePath = path.join(DOCS_JS_DIR, name);
        if (!filePath.startsWith(DOCS_JS_DIR)) { res.writeHead(403); res.end(); return; }
        const body = await fs.readFile(filePath);
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(body);
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/input/')) {
        const id = req.url.slice('/input/'.length);
        const buf = getInputBuffer(id);
        if (!buf) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(buf);
        return;
      }
      if (req.method === 'POST' && req.url.startsWith('/output/')) {
        const id = req.url.slice('/output/'.length);
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        onOutput(id, Buffer.concat(chunks));
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    } catch (err) {
      res.writeHead(500);
      res.end(String(err));
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  const { limit, bitrateMbps, dryRun } = parseArgs(process.argv.slice(2));
  const bitrate = bitrateMbps * 1_000_000;

  const supabase = createSupabaseAdmin();
  const r2 = createR2Client();

  const { data: allVideoRows, error } = await supabase
    .from('media')
    .select('id, r2_key, width, height, duration_seconds')
    .eq('media_type', 'video');
  if (error) throw new Error(`Failed to list videos: ${error.message}`);

  // Rows already swapped by an earlier run of this script are recorded
  // here -- re-running without excluding them would re-measure a row's
  // CURRENT (already compressed) bitrate against the new request and,
  // since that's usually still above a conservative target, compress an
  // already-compressed file a second time.
  const alreadyDone = new Set(
    await fs.readFile(REVERT_LOG_PATH, 'utf8').then((text) => JSON.parse(text).map((entry) => entry.id)).catch(() => []),
  );
  const allVideos = allVideoRows.filter((row) => !alreadyDone.has(row.id));
  if (alreadyDone.size) console.log(`Skipping ${alreadyDone.size} row(s) already recompressed by a previous run.`);

  console.log(`Measuring ${allVideos.length} video(s) to pick a representative sample...`);
  const withBitrates = [];
  for (const row of allVideos) {
    try {
      const res = await fetchWithRetry(`${R2_PUBLIC_URL}/${row.r2_key}`, { method: 'HEAD' });
      const size = Number(res.headers.get('content-length') || 0);
      const bitrateMbps = row.duration_seconds ? (size * 8) / row.duration_seconds / 1e6 : 0;
      withBitrates.push({ ...row, size, bitrateMbps });
    } catch (err) {
      // One permanently-unreachable row (even after retries) shouldn't
      // sink measuring every other video -- it just can't be considered
      // for this run, same as if it had been skipped by sampling anyway.
      console.error(`Could not measure ${row.r2_key} — ${err.message}`);
    }
  }
  withBitrates.sort((a, b) => a.bitrateMbps - b.bitrateMbps);
  const sample = stratifiedSample(withBitrates, limit);
  console.log(`Sampled ${sample.length} video(s), spanning ${sample[0].bitrateMbps.toFixed(1)} Mbps to ${sample[sample.length - 1].bitrateMbps.toFixed(1)} Mbps (original bitrate).\n`);

  const inputBuffers = new Map();
  const pendingOutputs = new Map();
  const server = await startLocalServer(
    (id) => inputBuffers.get(id),
    (id, buf) => {
      const resolve = pendingOutputs.get(id);
      if (resolve) resolve(buf);
    },
  );
  const port = server.address().port;

  const browser = await chromium.launch();
  const page = await browser.newPage();
  // Browser-side VideoEncoder/mediabunny logs are useful to see live if
  // something silently fails on a specific file instead of just returning
  // null with no explanation.
  page.on('console', (msg) => console.log(`  [browser] ${msg.text()}`));
  await page.goto(`http://127.0.0.1:${port}/harness.html`);

  const revertLog = [];
  let totalOriginal = 0;
  let totalCompressed = 0;
  let succeeded = 0;
  let skipped = 0;
  let failed = 0;

  for (const row of sample) {
    const label = `${row.r2_key} (${(row.size / 1e6).toFixed(1)} MB, ${row.bitrateMbps.toFixed(1)} Mbps orig)`;
    try {
      const res = await fetchWithRetry(`${R2_PUBLIC_URL}/${row.r2_key}`);
      if (!res.ok) throw new Error(`download failed (${res.status})`);
      const buf = Buffer.from(await res.arrayBuffer());
      inputBuffers.set(row.id, buf);

      const outputPromise = new Promise((resolve) => pendingOutputs.set(row.id, resolve));
      const result = await page.evaluate(
        ([id, bitrateArg]) => window.runCompress(id, bitrateArg),
        [row.id, bitrate],
      );
      // compressVideo() returns null both when it genuinely can't compress
      // AND when the source is already at/under the target bitrate (see
      // its own guard) -- either way there's nothing to upload here, and
      // it's not an error, just nothing to do for this one.
      if (!result?.ok) {
        console.log(`SKIP: ${label} — already at/under target bitrate, or unsupported`);
        skipped++;
        continue;
      }
      const compressedBuf = await outputPromise;

      const { width, height } = compressTargetSize(row.width, row.height);
      totalOriginal += buf.length;
      totalCompressed += compressedBuf.length;

      if (dryRun) {
        console.log(`OK (dry run): ${label} -> ${(compressedBuf.length / 1e6).toFixed(1)} MB, not uploaded`);
      } else {
        const newKey = `media/${row.id}-c${bitrateMbps}.mp4`;
        await uploadToR2(r2, newKey, compressedBuf, 'video/mp4');
        const { error: updateError } = await supabase
          .from('media')
          .update({ r2_key: newKey, width, height })
          .eq('id', row.id);
        if (updateError) throw new Error(updateError.message);

        revertLog.push({
          id: row.id, oldR2Key: row.r2_key, oldWidth: row.width, oldHeight: row.height, newR2Key: newKey,
        });
        console.log(`OK: ${label} -> ${newKey} (${(compressedBuf.length / 1e6).toFixed(1)} MB, ${width}x${height})`);
      }
      succeeded++;
    } catch (err) {
      failed++;
      console.error(`FAILED: ${label} — ${err.message}`);
    } finally {
      inputBuffers.delete(row.id);
      pendingOutputs.delete(row.id);
    }
  }

  await browser.close();
  server.close();

  if (!dryRun && revertLog.length) {
    const existing = await fs.readFile(REVERT_LOG_PATH, 'utf8').then(JSON.parse).catch(() => []);
    await fs.writeFile(REVERT_LOG_PATH, JSON.stringify([...existing, ...revertLog], null, 2));
    console.log(`\nRevert info for ${revertLog.length} row(s) saved to ${REVERT_LOG_PATH}`);
  }

  console.log('\n--- Summary ---');
  console.log(`Succeeded: ${succeeded}, Skipped: ${skipped}, Failed: ${failed}`);
  if (totalOriginal > 0) {
    const pct = Math.round((1 - totalCompressed / totalOriginal) * 100);
    console.log(`Total: ${(totalOriginal / 1e6).toFixed(1)} MB -> ${(totalCompressed / 1e6).toFixed(1)} MB (${pct}% smaller) at ${bitrateMbps} Mbps target`);
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
