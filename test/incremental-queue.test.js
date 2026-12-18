import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { createGenerationQueue } from '../src/generation-queue.js';
import { addBook, generateBook, readRegistry, registryPath } from '../src/library.js';
import { startServer } from '../src/server.js';
import { synthesizeToFile } from '../src/synthesize.js';

const CHAPTER_TEXT = '第一段已经可以听。\n\n第二段也已经可以听。\n\n第三段还在等待合成。';
const SEGMENT_TEXTS = [
  '第一段已经可以听。',
  '第二段也已经可以听。',
  '第三段还在等待合成。',
];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function trackSynthesizer() {
  const seen = [];
  const synthesizer = async (text, filePath) => {
    seen.push(text);
    return synthesizeToFile(text, filePath);
  };
  return { seen, synthesizer };
}

async function withLibrary(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'audiobook-incr-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedReadyPair(dir) {
  const created = await addBook(dir, {
    title: '三段夹具',
    source: { kind: 'web', label: 'fixture.html' },
    chapters: [{ title: '第一章', text: CHAPTER_TEXT }],
  });
  assert.equal(created.chapters.length, 1);
  assert.equal(created.chapters[0].segments.length, 3);
  assert.deepEqual(created.source, { kind: 'web', label: 'fixture.html' });
  assert.deepEqual(created.chapters[0].segments.map((segment) => segment.text), SEGMENT_TEXTS);

  const registry = await readRegistry(dir);
  const book = registry.books.find((item) => item.id === created.id);
  const chapter = book.chapters[0];
  const kept = [];
  for (const segment of chapter.segments.slice(0, 2)) {
    // Custom bytes, not synthesizeToFile output, so a rerun changes the hash.
    const bytes = Buffer.from(`RIFF-keep-${segment.id}`);
    await mkdir(path.dirname(path.join(dir, segment.audio.relativePath)), { recursive: true });
    await writeFile(path.join(dir, segment.audio.relativePath), bytes);
    segment.audio.status = 'ready';
    segment.audio.bytes = bytes.length;
    segment.audio.error = null;
    kept.push({
      relativePath: segment.audio.relativePath,
      sha256: sha256(bytes),
    });
  }
  await writeFile(registryPath(dir), `${JSON.stringify(registry, null, 2)}\n`);
  return { book, chapter, kept, pending: chapter.segments[2] };
}

async function assertKept(dir, kept) {
  for (const item of kept) {
    const bytes = await readFile(path.join(dir, item.relativePath));
    assert.equal(sha256(bytes), item.sha256);
  }
}

async function waitUntil(read) {
  const deadline = Date.now() + 8000;
  let last = 'missing';
  while (Date.now() <= deadline) {
    const segment = await read();
    last = segment?.audio?.status ?? 'missing';
    if (last === 'ready') return segment;
    await delay(20);
  }
  assert.equal(last, 'ready');
  return null;
}

function segmentFromBook(book, segmentId) {
  for (const chapter of book.chapters) {
    const found = chapter.segments.find((segment) => segment.id === segmentId);
    if (found) return found;
  }
  return null;
}

describe('incremental synthesis', { concurrency: false, timeout: 20000 }, () => {
  test('[AC:incremental-synthesis#AC-1] 再次生成只合成未就绪的第三段', async () => {
    await withLibrary(async (dir) => {
      const { book, kept, pending } = await seedReadyPair(dir);
      const { seen, synthesizer } = trackSynthesizer();
      await generateBook(dir, book.id, { synthesizer });
      const registry = await readRegistry(dir);
      const third = registry.books[0].chapters[0].segments.find((segment) => segment.id === pending.id);
      assert.equal(third.audio.status, 'ready');
      assert.equal(third.audio.error, null);
      assert.deepEqual(seen, [pending.text]);
      await assertKept(dir, kept);
    });
  });

  test('[AC:incremental-synthesis#AC-1] 重启把 running 改回 queued 且只合成未就绪段', async () => {
    await withLibrary(async (dir) => {
      const { book, chapter, kept, pending } = await seedReadyPair(dir);
      const queueFile = path.join(dir, 'generation-queue.json');
      await writeFile(queueFile, `${JSON.stringify({
        paused: false,
        jobs: [{
          id: crypto.randomUUID(),
          bookId: book.id,
          chapterId: chapter.id,
          bookTitle: book.title,
          chapterTitle: chapter.title,
          status: 'running',
          ready: 2,
          total: 3,
          error: null,
        }],
      }, null, 2)}\n`);
      const { seen, synthesizer } = trackSynthesizer();
      const queue = await createGenerationQueue(dir, { synthesizer });
      try {
        const snap = await queue.snapshot();
        assert.equal(snap.jobs[0].status, 'queued');
        const persisted = JSON.parse(await readFile(queueFile, 'utf8'));
        assert.equal(persisted.jobs[0].status, 'queued');
        assert.equal(persisted.jobs.some((job) => job.status === 'running'), false);
        assert.deepEqual(seen, []);
        await queue.start();
        const third = await waitUntil(async () => {
          const registry = await readRegistry(dir);
          return registry.books[0].chapters[0].segments.find((segment) => segment.id === pending.id);
        });
        assert.equal(third.audio.status, 'ready');
        assert.deepEqual(seen, [pending.text]);
        await assertKept(dir, kept);
      } finally {
        await queue.close();
      }
    });
  });

  test('[AC:incremental-synthesis#AC-1] 生成请求在合成前返回，队列能看到这本书', async () => {
    await withLibrary(async (dir) => {
      const { book, kept, pending } = await seedReadyPair(dir);
      let release = () => {};
      let server;
      const seen = [];
      let opened = false;
      const gate = new Promise((resolve) => {
        release = () => {
          if (opened) return;
          opened = true;
          resolve();
        };
      });
      try {
        server = await startServer({
          libraryDir: dir,
          synthesizer: async (text, filePath) => {
            seen.push(text);
            await gate;
            return synthesizeToFile(text, filePath);
          },
        });
        assert.notEqual(server.port, 7860);
        const posted = await fetch(`${server.url}/api/books/${book.id}/generate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(5000),
        });
        const postedBody = await posted.json();
        assert.equal(posted.status, 200);
        assert.equal(postedBody.queued, true);

        const early = await fetch(`${server.url}/api/books/${book.id}`);
        const earlyBody = await early.json();
        const earlySegment = segmentFromBook(earlyBody.book, pending.id);
        assert.ok(earlySegment);
        assert.notEqual(earlySegment.audio.status, 'ready');

        const queued = await fetch(`${server.url}/api/queue`);
        const queuedBody = await queued.json();
        assert.equal(queued.status, 200);
        assert.equal(queuedBody.jobs.some((job) => (
          job.bookId === book.id && (job.status === 'queued' || job.status === 'running')
        )), true);

        release();
        const third = await waitUntil(async () => {
          const response = await fetch(`${server.url}/api/books/${book.id}`);
          const body = await response.json();
          assert.equal(response.status, 200);
          return segmentFromBook(body.book, pending.id);
        });
        assert.equal(third.audio.status, 'ready');
        assert.deepEqual(seen, [pending.text]);
        await assertKept(dir, kept);
      } finally {
        release();
        if (server) await server.close();
      }
    });
  });
});
