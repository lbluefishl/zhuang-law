import sharp from 'sharp';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const execFileAsync = promisify(execFile);
const THUMB_WIDTH = 480;

export async function makeImageThumbnail(filePath) {
  // .rotate() with no args auto-orients from EXIF so sideways phone photos come out upright.
  return sharp(filePath)
    .rotate()
    .resize({ width: THUMB_WIDTH, withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer();
}

async function grabFrame(filePath, tmpFile, seekTime) {
  await execFileAsync(ffmpegPath, [
    '-y', '-ss', seekTime, '-i', filePath, '-frames:v', '1', '-vf', `scale=${THUMB_WIDTH}:-1`, tmpFile,
  ]);
}

// Many phone cameras (and some camera apps' black-frame-while-focusing
// behavior) leave the true first frame solid or near-black -- grabbing frame
// 0 unconditionally (as this used to) reliably reproduced that as the
// thumbnail. A mean channel value this low is "basically black"; anything
// legitimately that dark as a real first frame is rare enough that falling
// forward a bit is the better bet.
const BLACK_MEAN_THRESHOLD = 12;
// Frame 0 is tried first and preferred when it isn't black -- it's exactly
// the frame a <video> shows the instant playback starts (currentTime 0), so
// the thumbnail/poster overlay (reel.html) hands off to real playback with
// no visible content jump. Only moves on to a later timestamp when frame 0
// itself fails to grab or comes back black.
const SEEK_ATTEMPTS = ['00:00:00.0', '00:00:00.5', '00:00:01.5'];

async function meanBrightness(buffer) {
  const { channels } = await sharp(buffer).stats();
  return channels.slice(0, 3).reduce((sum, c) => sum + c.mean, 0) / Math.min(3, channels.length);
}

export async function makeVideoThumbnail(filePath) {
  const tmpFile = path.join(os.tmpdir(), `thumb-${crypto.randomUUID()}.jpg`);
  try {
    let bestBuffer = null;
    let bestBrightness = -1;
    for (const seekTime of SEEK_ATTEMPTS) {
      try {
        await grabFrame(filePath, tmpFile, seekTime);
      } catch {
        continue; // this timestamp didn't exist in the stream -- try the next one
      }
      const buffer = await fs.readFile(tmpFile);
      const brightness = await meanBrightness(buffer);
      if (brightness > bestBrightness) {
        bestBuffer = buffer;
        bestBrightness = brightness;
      }
      if (brightness >= BLACK_MEAN_THRESHOLD) break; // good enough -- stop here rather than drifting further from frame 0
    }
    // Every attempt came back black (or failed to grab) -- still use
    // whichever frame was brightest rather than erroring the whole upload
    // out over a thumbnail.
    if (!bestBuffer) throw new Error('Could not grab any frame from video');
    return sharp(bestBuffer).jpeg({ quality: 80 }).toBuffer();
  } finally {
    await fs.rm(tmpFile, { force: true });
  }
}
