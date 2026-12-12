// Client-side media prep for the phone-upload page (upload.html) — turns a
// raw File from an iPhone's photo/video picker into exactly what the local
// pipeline (pipeline/index.js) would have produced: a thumbnail, a
// best-effort date_taken, and dimensions/duration — all without ffmpeg,
// exiftool, or sharp, none of which can run in a browser. Every step here
// has a real fallback since a browser can't always answer these accurately
// (a screenshot with no EXIF, a video with no embedded creation date,
// etc.) — "close enough, uploaded now" beats blocking the upload entirely.

import * as exifr from 'https://cdn.jsdelivr.net/npm/exifr@7.1.3/dist/full.esm.mjs';
import {
  Input, Output, Conversion, ALL_FORMATS, BlobSource, BufferTarget, Mp4OutputFormat, Quality,
} from 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.7/dist/bundles/mediabunny.min.mjs';

const THUMB_WIDTH = 480;

export function classifyFile(file) {
  if (file.type.startsWith('video/')) return 'video';
  if (file.type.startsWith('image/')) return 'photo';
  // Some browsers don't set a MIME type for HEIC — fall back to extension.
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (['mov', 'mp4'].includes(ext)) return 'video';
  if (['jpg', 'jpeg', 'png', 'heic', 'heif'].includes(ext)) return 'photo';
  return null;
}

function canvasToJpegBlob(canvas, quality = 0.8) {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
}

// HEIC never displays reliably outside Safari/iOS — every other page on
// this site assumes r2_key is universally viewable (the local pipeline only
// ever accepts jpg/png for exactly this reason — see index.js's
// PHOTO_EXTENSIONS). Converting through canvas once here keeps that
// guarantee true regardless of upload source. Only re-encodes when it
// actually has to — an already-JPEG/PNG file uploads byte-for-byte
// untouched, same as the local pipeline. Also returns the decoded bitmap so
// the thumbnail step below doesn't have to decode the same image twice.
async function toUniversalPhoto(file) {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const isAlreadyUniversal = file.type === 'image/jpeg' || file.type === 'image/png' || ['jpg', 'jpeg', 'png'].includes(ext);
  const bitmap = await createImageBitmap(file);

  if (isAlreadyUniversal) {
    return { blob: file, contentType: file.type || 'image/jpeg', ext: `.${ext || 'jpg'}`, bitmap };
  }
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  const blob = await canvasToJpegBlob(canvas, 0.9);
  return { blob, contentType: 'image/jpeg', ext: '.jpg', bitmap };
}

function makePhotoThumbnail(bitmap) {
  const scale = THUMB_WIDTH / bitmap.width;
  const canvas = document.createElement('canvas');
  canvas.width = THUMB_WIDTH;
  canvas.height = Math.round(bitmap.height * Math.min(scale, 1));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvasToJpegBlob(canvas);
}

// Mirrors pipeline/lib/thumbnails.js's makeVideoThumbnail: the true first
// frame, via <video> + <canvas> instead of ffmpeg — no ffmpeg here, but the
// same "what does the video look like at 0:00" question has a
// browser-native answer. Also the only place video width/height/duration
// come from, same as ffprobe would have supplied on the desktop pipeline.
// MediaError.code values (there's no built-in name-lookup for these).
const MEDIA_ERROR_NAMES = { 1: 'MEDIA_ERR_ABORTED', 2: 'MEDIA_ERR_NETWORK', 3: 'MEDIA_ERR_DECODE', 4: 'MEDIA_ERR_SRC_NOT_SUPPORTED' };

// Same rationale and threshold as pipeline/lib/thumbnails.js's
// BLACK_MEAN_THRESHOLD -- the true first frame is sometimes solid/near-black
// (camera warm-up, focus hunting), and that was exactly what showed up as a
// black thumbnail for a few uploads. Sampling instead of reading every pixel
// keeps this cheap on a phone.
const BLACK_MEAN_THRESHOLD = 12;
function frameBrightness(canvas) {
  const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < data.length; i += 4 * 10) {
    sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
    count++;
  }
  return count ? sum / count : 0;
}

function grabCanvasFrame(video) {
  const canvas = document.createElement('canvas');
  const scale = THUMB_WIDTH / video.videoWidth;
  canvas.width = THUMB_WIDTH;
  canvas.height = Math.round(video.videoHeight * Math.min(scale, 1));
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeVideoThumbnailAndMeta(file) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.preload = 'auto';
    video.muted = true;
    video.playsInline = true;
    // iOS Safari specifically won't reliably load/decode a <video> that
    // isn't actually in the document -- on desktop browsers a detached
    // element still fires loadeddata/seeked fine, but on an iPhone this
    // silently never fires either event at all, which is what turned into
    // an indefinite "Preparing previews…" hang with no error. Hidden the
    // same way the media viewer's preload elements are (see media.html) --
    // real enough for iOS to actually process it, invisible either way.
    video.style.cssText = 'position:absolute; width:1px; height:1px; opacity:0; pointer-events:none;';
    document.body.appendChild(video);

    // Diagnostics only -- this doesn't change behavior, it's here because
    // "Timed out" alone gave no way to tell WHERE it got stuck (never
    // started loading at all? loaded but couldn't decode? play() itself
    // rejected?) without another full push-and-retest cycle on a real
    // iPhone. Whatever the error ends up being, it now reports the last
    // lifecycle event that actually fired plus the video's own state.
    let lastEvent = 'none';
    for (const name of ['loadstart', 'durationchange', 'loadedmetadata', 'loadeddata', 'canplay', 'canplaythrough', 'playing', 'stalled', 'suspend', 'waiting', 'abort']) {
      video.addEventListener(name, () => { lastEvent = name; });
    }

    function diagnostics() {
      const err = video.error ? ` mediaError=${MEDIA_ERROR_NAMES[video.error.code] || video.error.code}` : '';
      return `lastEvent=${lastEvent} readyState=${video.readyState} networkState=${video.networkState}${err} fileType=${file.type || '(none)'} fileSize=${file.size}`;
    }

    // Belt-and-suspenders: if something else entirely stalls this (a file
    // the browser just can't decode, some other platform quirk), fail
    // loudly after a while instead of leaving the admin staring at
    // "Preparing…" forever with nothing to go on.
    const timeoutId = setTimeout(() => cleanupAndReject(new Error(`Timed out reading video (${diagnostics()})`)), 15000);

    function cleanupAndResolve(result) {
      clearTimeout(timeoutId);
      URL.revokeObjectURL(video.src);
      video.remove();
      resolve(result);
    }
    function cleanupAndReject(err) {
      clearTimeout(timeoutId);
      URL.revokeObjectURL(video.src);
      video.remove();
      reject(err);
    }

    video.src = URL.createObjectURL(file);

    // preload="auto" + seeking to currentTime 0 (the previous approach)
    // still stalled indefinitely on iOS even once the element was attached
    // to the DOM -- iOS Safari just doesn't reliably buffer real frame data
    // from `preload` alone. Muted autoplay is the one thing every browser
    // (iOS included -- this is precisely the muted+playsInline exemption)
    // actually honors without a user gesture, and it's the same signal
    // reel.html's poster-hiding fix already relies on for "a real frame is
    // now on screen" on mobile. So: briefly play, starting from the moment
    // `playing` fires (see below for why that doesn't mean pausing immediately).
    video.addEventListener('playing', async () => {
      try {
        // Keep playing (silently, already muted) across a few short delays
        // instead of grabbing frame 0 and pausing immediately -- a seek
        // would reopen the exact iOS stall this muted-autoplay approach was
        // built to avoid (see the block comment above), so this samples
        // further into the same uninterrupted playback instead. Stops as
        // soon as a frame isn't black; if every attempt is, keeps the
        // brightest one rather than erroring the upload out over it.
        let bestCanvas = null;
        let bestBrightness = -1;
        for (const delay of [0, 300, 600, 1000]) {
          if (delay > 0) await sleep(delay);
          const canvas = grabCanvasFrame(video);
          const brightness = frameBrightness(canvas);
          if (brightness > bestBrightness) {
            bestCanvas = canvas;
            bestBrightness = brightness;
          }
          if (brightness >= BLACK_MEAN_THRESHOLD) break;
        }
        video.pause();
        const thumbBlob = await canvasToJpegBlob(bestCanvas);
        cleanupAndResolve({
          thumbBlob,
          width: video.videoWidth,
          height: video.videoHeight,
          durationSeconds: Number.isFinite(video.duration) ? video.duration : null,
        });
      } catch (err) {
        cleanupAndReject(new Error(`${err.message} (${diagnostics()})`));
      }
    }, { once: true });
    video.addEventListener('error', () => cleanupAndReject(new Error(`Could not read video (${diagnostics()})`)));
    // NotAllowedError etc. surfaces immediately, with the real reason,
    // instead of being swallowed and left to the generic timeout.
    video.play().catch((err) => cleanupAndReject(new Error(`play() rejected: ${err.name}: ${err.message} (${diagnostics()})`)));
  });
}

// Real EXIF/QuickTime date wins (exifr reads both); file.lastModified (iOS
// generally preserves this as the capture/export time) is the fallback,
// then "now" as the last resort — always SOME date, never a blocked upload
// over a missing one. Returns `source` too so upload.html can flag a guess
// for the admin to check/correct rather than silently trusting it — a file
// with no real EXIF (a screenshot, a downloaded image) can land on a
// misleading date otherwise (see build_status: "redheart.png" landing on
// its download date instead of anything meaningful).
async function resolveDateTaken(file) {
  try {
    const tags = await exifr.parse(file, ['DateTimeOriginal', 'CreateDate']);
    const raw = tags?.DateTimeOriginal || tags?.CreateDate;
    if (raw instanceof Date && !isNaN(raw)) return { date: raw, source: 'exif' };
  } catch {
    // Not every file has parseable metadata (exifr throws on some
    // containers it doesn't fully understand) — fall through to the file's
    // own timestamp instead of failing the whole upload over this.
  }
  if (file.lastModified) return { date: new Date(file.lastModified), source: 'file' };
  return { date: new Date(), source: 'none' };
}

// Every upload here comes from an iPhone, which records raw H.264/HEVC at
// 10-24 Mbps with zero transcoding anywhere downstream -- a 20s clip can be
// 50+ MB, which is what was turning reel.html's feed into a slideshow of
// multi-second stalls. Shrinking that before it ever leaves the phone is a
// much bigger win than anything the feed's own preloading logic can do.
//
// Built on mediabunny (https://mediabunny.dev), not a hand-rolled
// <video>+<canvas>+MediaRecorder capture: Safari has never implemented
// HTMLMediaElement.captureStream() on iOS (confirmed still true as of
// iOS 26, open WebKit bug since 2024) -- there is no way to pull real
// decoded audio out of a playing <video> element on an iPhone at all,
// which ruled out that whole approach regardless of iOS version.
// mediabunny re-encodes the video track through WebCodecs (VideoEncoder,
// supported on iOS since 16.4) while copying the audio track's original
// encoded bytes straight through -- no AudioEncoder/AudioDecoder
// involved, so it doesn't hit WebCodecs' audio gap (Safari 26+ only)
// either. Runs well under real-time too, since it's not tied to
// playback speed the way a captureStream-based recording would be.
// Never blocks an upload: any unsupported codec, decode error, or
// timeout just resolves null, and the caller uploads the original file
// untouched -- same as today.
const COMPRESS_SHORT_SIDE = 720;
const COMPRESS_VIDEO_BITRATE = 5_000_000;
const COMPRESS_TIMEOUT_MS = 120_000;

// Debugging aid for test-compress.html — compressVideo() itself just
// resolves null on any failure (by design, so a real upload never blocks
// on this), which gives no way to tell WHY a given phone failed without
// this. WebCodecs (VideoEncoder/VideoDecoder) is the one hard
// requirement mediabunny's video transcode step depends on here.
export function compressVideoDiagnostics() {
  return {
    userAgent: navigator.userAgent,
    hasVideoEncoder: typeof VideoEncoder !== 'undefined',
    hasVideoDecoder: typeof VideoDecoder !== 'undefined',
  };
}

// Keeps the short side at/under 720 (so a 1080x1920 phone video becomes
// 720x1280) without ever upscaling something already smaller than that.
function compressTargetSize(width, height) {
  const shortSide = Math.min(width, height);
  if (shortSide <= COMPRESS_SHORT_SIDE) return { width, height };
  const scale = COMPRESS_SHORT_SIDE / shortSide;
  return {
    width: Math.round((width * scale) / 2) * 2,
    height: Math.round((height * scale) / 2) * 2,
  };
}

// bitrate is an optional override, used by pipeline/test-recompress.js to
// try different targets against real already-uploaded videos without
// needing to edit this file each time -- the real upload page always
// calls this with just (file, onProgress), getting COMPRESS_VIDEO_BITRATE.
export async function compressVideo(file, onProgress, bitrate = COMPRESS_VIDEO_BITRATE) {
  try {
    const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) return null; // no video track to re-encode -- let the caller upload the original

    // Forcing every file up to the target bitrate would actually INFLATE
    // one that's already more efficient than that (a screen recording, an
    // already-compressed download, anything not fresh off an iPhone
    // sensor) -- re-encoding only makes sense when the source is above
    // the target in the first place.
    const durationSeconds = await input.computeDuration();
    if (durationSeconds > 0 && (file.size * 8) / durationSeconds <= bitrate) return null;

    const { width, height } = compressTargetSize(await videoTrack.getDisplayWidth(), await videoTrack.getDisplayHeight());
    const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });

    const conversion = await Conversion.init({
      input,
      output,
      video: { width, height, fit: 'contain', quality: new Quality({ bitrate }) },
      // audio deliberately left unset -- mediabunny copies the original
      // encoded audio untouched whenever the output container can hold
      // it, which an MP4 container always can for the AAC/ALAC an iPhone
      // actually records.
    });
    if (!conversion.isValid) return null;
    if (onProgress) conversion.onProgress = onProgress;

    const timeoutId = setTimeout(() => conversion.cancel(), COMPRESS_TIMEOUT_MS);
    try {
      await conversion.execute();
    } finally {
      clearTimeout(timeoutId);
    }

    return output.target.buffer ? new Blob([output.target.buffer], { type: 'video/mp4' }) : null;
  } catch {
    return null;
  }
}

// The one entry point upload.html calls per file — returns everything
// needed to ask get-upload-url for two upload slots (media + thumbnail) and
// then insert the media row directly, or throws with a message safe to
// show the admin as-is.
export async function prepareUpload(file) {
  const mediaType = classifyFile(file);
  if (!mediaType) throw new Error(`Unsupported file type: ${file.name}`);

  if (mediaType === 'photo') {
    const [{ blob, contentType, ext, bitmap }, { date: dateTaken, source: dateSource }] = await Promise.all([
      toUniversalPhoto(file),
      resolveDateTaken(file),
    ]);
    const thumbBlob = await makePhotoThumbnail(bitmap);
    return {
      mediaType, blob, contentType, ext, thumbBlob, dateTaken, dateSource,
      width: bitmap.width, height: bitmap.height, durationSeconds: null,
    };
  }

  const [{ thumbBlob, width, height, durationSeconds }, { date: dateTaken, source: dateSource }] = await Promise.all([
    makeVideoThumbnailAndMeta(file),
    resolveDateTaken(file),
  ]);
  const ext = `.${(file.name.split('.').pop() || 'mp4').toLowerCase()}`;
  return {
    mediaType, blob: file, contentType: file.type || 'video/mp4', ext, thumbBlob, dateTaken, dateSource,
    width, height, durationSeconds,
  };
}
