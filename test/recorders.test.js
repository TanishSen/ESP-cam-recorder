// Runs every recorder against a pretend camera that answers like the sketch in firmware/esp32cam.
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32cam-'));
const python = process.env.PYTHON || 'python3';
const running = [];
const made = [];
let camera, cameraUrl;
let streaming = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=1', `${dir}/%02d.jpg`]);
  const frames = fs.readdirSync(dir).sort().map((name) => fs.readFileSync(path.join(dir, name)));
  let next = 0;
  const frame = () => frames[next++ % frames.length];
  camera = http.createServer(async (req, res) => {
    // The sketch serves one request at a time, so there are no snapshots during a stream
    while (streaming) await sleep(50);
    if (req.url === '/capture') return res.setHeader('Content-Type', 'image/jpeg').end(frame());
    if (req.url !== '/stream') return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame' });
    streaming = true;
    res.on('close', () => (streaming = false));
    while (!res.destroyed) {
      const jpeg = frame();
      res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
      res.write(jpeg);
      res.write('\r\n');
      await sleep(100); // 10 frames a second
    }
  });
  await new Promise((resolve) => camera.listen(0, '127.0.0.1', resolve));
  cameraUrl = `http://127.0.0.1:${camera.address().port}`;
});

after(() => {
  for (const child of running) child.kill();
  camera.closeAllConnections();
  camera.close();
  for (const file of made) fs.rmSync(file, { force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: root });
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    child.on('close', (code) => resolve({ code, output }));
  });
}

/** Decodes the whole file, so a video without its ending fails. */
function seconds(file) {
  execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-']);
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]));
}

async function serve(script, port, env = {}) {
  const child = spawn(process.execPath, [script], { cwd: root, env: { ...process.env, PORT: port, ...env } });
  running.push(child);
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('exit', () => reject(new Error(`${script} did not start`)));
  });
  return `http://127.0.0.1:${port}`;
}

const post = async (url, body) => {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return response.json();
};

test('record_stream.js saves a video', async () => {
  const file = path.join(dir, 'node.mp4');
  const { code, output } = await run(process.execPath, ['record_stream.js', '--url', `${cameraUrl}/capture`, '--output', file, '--duration', '2', '--fps', '10']);
  assert.equal(code, 0, output);
  assert.ok(seconds(file) > 1);
});

test('record_stream.js saves the video when you press Ctrl-C', async () => {
  const file = path.join(dir, 'stopped.mp4');
  const child = spawn(process.execPath, ['record_stream.js', '--url', `${cameraUrl}/capture`, '--output', file, '--duration', '30', '--fps', '10'], { cwd: root, detached: true, stdio: 'ignore' });
  await sleep(1500);
  process.kill(-child.pid, 'SIGINT'); // a terminal sends it to the whole group
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 0);
  assert.ok(seconds(file) > 0.5);
});

test('record_stream.js fails when the camera sends nothing', async () => {
  const { code, output } = await run(process.execPath, ['record_stream.js', '--url', `${cameraUrl}/nothing`, '--output', path.join(dir, 'none.mp4'), '--duration', '1']);
  assert.equal(code, 1);
  assert.match(output, /No frames received/);
});

for (const mode of ['--poll-capture', '--use-ffmpeg', '--overlay-timestamp']) {
  test(`espcam32.py ${mode} saves a video and finishes cleanly`, async () => {
    const file = path.join(dir, `python${mode}.mp4`);
    const { code, output } = await run(python, ['espcam32.py', mode, '--url', `${cameraUrl}/stream`, '--output', file, '--duration', '2', '--fps', '10']);
    assert.equal(code, 0, output);
    assert.doesNotMatch(output, /Traceback/);
    assert.ok(seconds(file) > 0.8, output);
  });
}

test('the recorder page starts and stops a recording', async () => {
  const server = await serve('esp32cam_recorder_server.js', 4391, { CAMERA_URL: cameraUrl });
  assert.match(await (await fetch(server)).text(), /Start Recording/);
  assert.equal((await fetch(`${server}/stream`, { redirect: 'manual' })).headers.get('location'), `${cameraUrl}/stream`);

  const { id } = await post(`${server}/api/start-record`, {});
  await sleep(2500);
  assert.equal((await post(`${server}/api/start-record`, {})).error, 'Recording already in progress');
  const { success, file } = await post(`${server}/api/stop-record`, { id });
  assert.ok(success);
  made.push(path.join(root, file));
  const length = seconds(path.join(root, file));
  assert.ok(length > 1.5 && length < 3.5, `${length} seconds`);
  assert.equal((await fetch(server + file)).status, 200);
});

test('the recorder server only gives out recordings', async () => {
  for (const address of ['/package.json', '/..%2f..%2f..%2f..%2fetc%2fpasswd', '/recordings/..%2fpackage.json']) {
    assert.notEqual((await fetch('http://127.0.0.1:4391' + address)).status, 200, address);
  }
});

test('the recorder page says why a recording failed', async () => {
  const server = await serve('esp32cam_recorder_server.js', 4392, { CAMERA_URL: 'http://127.0.0.1:1' });
  const { id } = await post(`${server}/api/start-record`, {});
  await sleep(500);
  const { success, error } = await post(`${server}/api/stop-record`, { id });
  assert.equal(success, false);
  assert.match(error, /refused/i);
});

test('record_server.js converts an uploaded recording', async () => {
  const server = await serve('record_server.js', 4393);
  assert.match(await (await fetch(server)).text(), /Start recording/);

  const webm = path.join(dir, 'browser.webm');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=1', '-c:v', 'libvpx', webm]);
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(webm)]), 'browser.webm');
  const { mp4 } = await (await fetch(`${server}/upload`, { method: 'POST', body: form })).json();
  made.push(path.join(root, mp4));
  assert.ok(seconds(path.join(root, mp4)) > 0.8);

  const snapshot = (address) => fetch(`${server}/proxy?url=${encodeURIComponent(address)}`);
  assert.equal((await snapshot(`${cameraUrl}/capture`)).headers.get('content-type'), 'image/jpeg');
  assert.equal((await snapshot(`${cameraUrl}/admin`)).status, 400);
});
