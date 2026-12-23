#!/usr/bin/env node
/*
Node.js recorder (poll /capture and pipe JPEGs to ffmpeg)

Usage:
  node record_stream.js --url http://192.168.1.23/capture --output out.mp4 --duration 30 --fps 15

No external dependencies required (uses built-in http/https and child_process).
Requires ffmpeg on PATH.
*/

const { spawn } = require('child_process');
const { URL } = require('url');
const http = require('http');
const https = require('https');

function parseArgs() {
  const args = process.argv.slice(2);
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--url') out.url = args[++i];
    else if (a === '--output') out.output = args[++i];
    else if (a === '--duration') out.duration = Number(args[++i]);
    else if (a === '--fps') out.fps = Number(args[++i]);
    else if (a === '--retries') out.retries = Number(args[++i]);
  }
  out.url = out.url || 'http://192.168.1.23/capture';
  out.output = out.output || 'node_record.mp4';
  out.duration = out.duration || 30;
  out.fps = out.fps || 15;
  out.retries = out.retries || 3;
  return out;
}

function check_ffmpeg() {
  return new Promise((resolve) => {
    const p = spawn('ffmpeg', ['-version']);
    p.on('error', () => resolve(false));
    p.on('exit', (code) => resolve(code === 0));
  });
}

function fetchJPEG(url, timeout = 5000) {
  return new Promise((resolve, reject) => {
    try {
      const parsed = new URL(url);
      const lib = parsed.protocol === 'https:' ? https : http;
      const opts = { timeout };
      const req = lib.get(url, opts, (res) => {
        const { statusCode, headers } = res;
        if (statusCode !== 200) {
          res.resume();
          return reject(new Error('HTTP ' + statusCode));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          // basic validation for JPEG
          if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
            return reject(new Error('Not a JPEG or empty response'));
          }
          resolve(buf);
        });
      });
      req.on('error', (err) => reject(err));
      req.on('timeout', () => {
        req.destroy(new Error('timeout'));
      });
    } catch (e) {
      reject(e);
    }
  });
}

async function main() {
  const args = parseArgs();
  console.log('📡 URL:', args.url);
  console.log('💾 Output:', args.output);
  console.log('⏱ Duration:', args.duration, 's @', args.fps, 'FPS');

  const hasFfmpeg = await check_ffmpeg();
  if (!hasFfmpeg) {
    console.error('❌ ffmpeg not found on PATH. Install ffmpeg and try again.');
    process.exit(1);
  }

  const ff = spawn('ffmpeg', [
    '-y',
    '-hide_banner',
    '-loglevel', 'warning',
    '-f', 'image2pipe',
    '-r', String(args.fps),
    '-i', '-',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-pix_fmt', 'yuv420p',
    args.output
  ], {
    stdio: ['pipe', 'inherit', 'inherit'],
    detached: true // so Ctrl-C only stops this script, which then lets ffmpeg finish the file
  });

  // ffmpeg may quit early, for example when it can't write the output file
  let stopped = false;
  ff.stdin.on('error', () => {});
  const finished = new Promise((resolve) => ff.on('exit', (code) => {
    stopped = true;
    resolve(code);
  }));

  process.on('SIGINT', () => {
    console.log('\n✋ Interrupted. Finalizing...');
    stopped = true;
  });

  const start = Date.now();
  const frameInterval = 1000 / args.fps;
  let frames = 0;

  while (!stopped && (Date.now() - start) < args.duration * 1000) {
    const t0 = Date.now();
    try {
      const buf = await fetchJPEG(args.url);
      // Write the raw JPEG to ffmpeg stdin
      ff.stdin.write(buf);
      frames += 1;
      process.stdout.write('\rframes: ' + frames);
    } catch (err) {
      console.warn('\n⚠️ fetchJPEG failed:', err.message);
      // small backoff on failures
      await new Promise(r => setTimeout(r, 500));
    }
    const elapsed = Date.now() - t0;
    const wait = frameInterval - elapsed;
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
  }

  // end ffmpeg stdin
  ff.stdin.end();
  const code = await finished;
  if (frames === 0) throw new Error('No frames received from ' + args.url);
  if (code !== 0) throw new Error('ffmpeg exited with code ' + code);
  console.log('\n✅ Recording saved to', args.output);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
