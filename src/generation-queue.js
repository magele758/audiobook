import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { countPendingSegments, generateChapter, getBook, httpError, readRegistry } from './library.js';

const HISTORY_LIMIT = 100;

function unfinished(job) {
  return job.status === 'queued' || job.status === 'running';
}

function readyCount(chapter) {
  return chapter.segments.filter((segment) => segment.audio?.status === 'ready').length;
}

function trimHistory(state) {
  let extra = state.jobs.filter((job) => job.status === 'done').length - HISTORY_LIMIT;
  if (extra <= 0) return;
  state.jobs = state.jobs.filter((job) => {
    if (job.status !== 'done' || extra <= 0) return true;
    extra -= 1;
    return false;
  });
}

export async function createGenerationQueue(dir, { synthesizer } = {}) {
  const file = path.join(dir, 'generation-queue.json');
  let state;
  try {
    state = JSON.parse(await readFile(file, 'utf8'));
    if (!state || !Array.isArray(state.jobs) || typeof state.paused !== 'boolean') {
      throw new Error('朗读队列文件格式错误');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = { paused: false, jobs: [] };
  }

  let revision = Date.now();
  let writes = Promise.resolve();
  let worker = null;
  let current = null;
  let stopping = false;

  function edit(change) {
    const run = writes.then(async () => {
      const next = structuredClone(state);
      if (await change(next) === false) return;
      const temporary = `${file}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(next));
      await rename(temporary, file);
      state = next;
      revision += 1;
    });
    writes = run.catch(() => {});
    return run;
  }

  async function snapshot() {
    const { paused, jobs } = state;
    const version = revision;
    if (!jobs.some(unfinished)) return { paused, jobs, revision: version };
    const registry = await readRegistry(dir);
    const chapters = new Map();
    for (const book of registry.books) {
      for (const chapter of book.chapters) chapters.set(chapter.id, chapter);
    }
    return {
      paused,
      revision: version,
      jobs: jobs.map((job) => {
        const chapter = chapters.get(job.chapterId);
        return unfinished(job) && chapter ? { ...job, ready: readyCount(chapter) } : job;
      }),
    };
  }

  async function drain() {
    while (!stopping && !state.paused) {
      let job;
      await edit((next) => {
        if (stopping || next.paused) return false;
        job = next.jobs.find(unfinished);
        if (!job) return false;
        job.status = 'running';
      });
      if (!job) break;

      const jobId = job.id;
      const bookId = job.bookId;
      const chapterId = job.chapterId;
      const controller = new AbortController();
      current = { id: jobId, controller };
      let error = null;
      let ready = job.ready;
      try {
        if (!stopping) {
          const book = await generateChapter(dir, bookId, chapterId, {
            synthesizer,
            signal: controller.signal,
          });
          const chapter = book.chapters.find((entry) => entry.id === chapterId);
          ready = chapter ? readyCount(chapter) : ready;
          if (!controller.signal.aborted && chapter && ready < chapter.segments.length) {
            error = chapter.segments.find((segment) => segment.audio.status === 'failed')?.audio.error
              || '仍有段落未生成，请重试';
          }
        }
      } catch (cause) {
        if (cause?.name !== 'AbortError' && !controller.signal.aborted) {
          error = cause.message || String(cause);
        }
      } finally {
        current = null;
      }
      await edit((next) => {
        const entry = next.jobs.find((item) => item.id === jobId);
        if (!entry || entry.status !== 'running') return false;
        entry.ready = ready;
        if (stopping || controller.signal.aborted) {
          entry.status = 'queued';
          entry.error = null;
        } else {
          entry.status = error ? 'failed' : 'done';
          entry.error = error;
          trimHistory(next);
        }
      });
    }
  }

  function kick() {
    if (worker || stopping || state.paused || !state.jobs.some(unfinished)) return;
    worker = drain().catch((error) => {
      console.error('无法更新朗读队列', error);
    }).finally(() => {
      worker = null;
      kick();
    });
  }

  async function enqueue({ bookId, chapterIds } = {}) {
    if (typeof bookId !== 'string' || !bookId) throw httpError(400, '请选择书籍');
    if (chapterIds !== undefined && (!Array.isArray(chapterIds) || chapterIds.length === 0
      || chapterIds.some((id) => typeof id !== 'string' || !id))) {
      throw httpError(400, '请选择要加入队列的章节');
    }
    let added = 0;
    await edit(async (next) => {
      const book = await getBook(dir, bookId);
      if (!book) throw httpError(404, 'book not found');
      const ids = chapterIds ? new Set(chapterIds) : null;
      const chapters = ids ? book.chapters.filter((chapter) => ids.has(chapter.id)) : book.chapters;
      if (ids && chapters.length !== ids.size) throw httpError(404, 'chapter not found');
      const active = new Set(next.jobs.filter(unfinished).map((job) => job.chapterId));
      const newJobs = [];
      for (const chapter of chapters) {
        if (active.has(chapter.id)) continue;
        const pending = await countPendingSegments(dir, [chapter]);
        const total = chapter.segments.length;
        if (pending > 0) {
          newJobs.push({
            id: crypto.randomUUID(),
            bookId,
            chapterId: chapter.id,
            bookTitle: book.title,
            chapterTitle: chapter.title,
            status: 'queued',
            ready: total - pending,
            total,
            error: null,
          });
        }
      }
      added = newJobs.length;
      if (!added) return false;
      const replaced = new Set(newJobs.map((job) => job.chapterId));
      next.jobs = next.jobs.filter((job) => !replaced.has(job.chapterId)).concat(newJobs);
    });
    kick();
    return { ...await snapshot(), added };
  }

  async function close() {
    stopping = true;
    current?.controller.abort();
    await worker;
    await writes;
  }

  if (state.jobs.some((job) => job.status === 'running')) {
    await edit((next) => {
      for (const job of next.jobs) {
        if (job.status === 'running') job.status = 'queued';
      }
    });
  }

  return { start: kick, snapshot, enqueue, close };
}
