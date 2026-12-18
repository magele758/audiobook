import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { beforeEach, test } from 'node:test';
import { clearReferenceUploadCache, synthesizeIndexTts } from '../src/indextts.js';

const referenceWav = Buffer.from('RIFF-shared-reference');
const audio = Buffer.from('RIFF-fake-wav');

beforeEach(() => clearReferenceUploadCache());

function uploadName(count) {
  if (count === 1) return 'old.wav';
  if (count === 2) return 'new.wav';
  return `ref-${count}.wav`;
}

function startGradio({ stalePath } = {}) {
  const seen = [];
  const genBodies = [];
  let uploads = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    seen.push({
      method: req.method,
      path: url.pathname,
      host: req.headers.host || '',
    });

    if (req.method === 'POST' && url.pathname === '/gradio_api/upload') {
      uploads += 1;
      const body = JSON.stringify(uploadName(uploads));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/gradio_api/call/gen_single') {
      const json = JSON.parse(raw.toString('utf8'));
      genBodies.push(json);
      if (Object.hasOwn(json, 'session_hash')) {
        res.writeHead(500);
        res.end('session_hash');
        return;
      }
      const path = json?.data?.[1]?.path;
      if (stalePath != null && path === stalePath) {
        res.writeHead(404);
        res.end('missing');
        return;
      }
      const body = JSON.stringify({ event_id: `evt-${seen.length}` });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/gradio_api/call/gen_single/')) {
      const body = 'event: complete\ndata: [{"url":"/file/out.wav"}]\n\n';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(body);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/file/out.wav') {
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': audio.length });
      res.end(audio);
      return;
    }

    res.writeHead(500);
    res.end('unexpected');
  });

  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('fake Gradio did not bind a TCP port'));
        return;
      }
      resolve({
        server,
        port: address.port,
        seen,
        genBodies,
        uploadCount: () => uploads,
      });
    });
  });
}

async function closeServer(server) {
  server.closeIdleConnections?.();
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function assertNoSessionHash(bodies) {
  assert.ok(bodies.length > 0);
  for (const body of bodies) {
    assert.equal(Object.hasOwn(body, 'session_hash'), false);
    assert.equal(body.session_hash, undefined);
  }
}

test('[AC:incremental-synthesis#AC-2] 五段连续合成只上传一次参考音', async () => {
  const fake = await startGradio();
  try {
    assert.notEqual(fake.server.address().port, 7860);
    const baseUrl = `http://127.0.0.1:${fake.port}/gradio_api/`;
    const texts = ['one', 'two', 'three', 'four', 'five'];
    for (const text of texts) {
      const result = await synthesizeIndexTts({ baseUrl, text, referenceWav });
      assert.deepEqual(result, audio);
    }
    assert.equal(fake.uploadCount(), 1);
    assert.equal(fake.seen.filter((hit) => hit.path === '/upload').length, 0);
    assert.equal(fake.seen.some((hit) => hit.host.endsWith(':7860') || hit.path.includes('7860')), false);
    assertNoSessionHash(fake.genBodies);
  } finally {
    await closeServer(fake.server);
  }
});

test('[AC:incremental-synthesis#AC-2] 第一次合成返回 404 时清缓存并再上传一次', async () => {
  const fake = await startGradio({ stalePath: 'old.wav' });
  try {
    assert.notEqual(fake.server.address().port, 7860);
    const baseUrl = `http://127.0.0.1:${fake.port}/gradio_api/`;
    for (let i = 0; i < 5; i += 1) {
      const result = await synthesizeIndexTts({
        baseUrl,
        text: `line-${i}`,
        referenceWav,
      });
      assert.deepEqual(result, audio);
      assert.equal(fake.uploadCount(), 2);
    }
    assert.equal(fake.uploadCount(), 2);
    assert.equal(fake.seen.filter((hit) => hit.method === 'POST' && hit.path === '/gradio_api/upload').length, 2);
    assert.equal(fake.seen.filter((hit) => hit.path === '/upload').length, 0);
    assertNoSessionHash(fake.genBodies);
  } finally {
    await closeServer(fake.server);
  }
});

test('two concurrent syntheses share one in-flight reference upload', async () => {
  const fake = await startGradio();
  try {
    assert.notEqual(fake.server.address().port, 7860);
    const baseUrl = `http://127.0.0.1:${fake.port}/gradio_api/`;
    const results = await Promise.all([
      synthesizeIndexTts({ baseUrl, text: 'left', referenceWav }),
      synthesizeIndexTts({ baseUrl, text: 'right', referenceWav }),
    ]);
    assert.deepEqual(results[0], audio);
    assert.deepEqual(results[1], audio);
    assert.equal(fake.uploadCount(), 1);
    assertNoSessionHash(fake.genBodies);
  } finally {
    await closeServer(fake.server);
  }
});
