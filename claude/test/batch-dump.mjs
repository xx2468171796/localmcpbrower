// batch_fetch 的 dump(text / markdown / links)与 lite 轻量模式端到端。
// 用法(claude/ 下,先 build):node test/batch-dump.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const profile = await mkdtemp(path.join(os.tmpdir(), 'mcp-batch-dump-'));
process.env.USER_DATA_DIR = profile;
process.env.HEADLESS = 'true';

const hits = new Map();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const para = 'Obscura 风格的批量抓取应该一次拿回整页正文，而不是只拿标题。'.repeat(6);
const server = http.createServer((req, res) => {
  hits.set(req.url, (hits.get(req.url) ?? 0) + 1);
  if (req.url.startsWith('/img/')) { res.setHeader('Content-Type', 'image/png'); res.end(PNG); return; }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><html><head><title>Doc ${req.url}</title></head><body>
    <nav><a href="/home">首页</a> <a href="/home">重复链接</a> <a href="javascript:void 0">假链接</a></nav>
    <article><h1>标题 ${req.url}</h1><p>${para}</p><p>${para}</p><p>${para}</p></article>
    <img src="/img${req.url}.png"><footer><a href="https://example.com/out">外链</a></footer></body></html>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const { getBrowserManager } = await import('../dist/browser.js');
const tools = await import('../dist/tools.js');
const manager = getBrowserManager();
try {
  const urls = [`${base}/a`, `${base}/b`];

  const text = await tools.batchFetch({ urls, dump: 'text', delay: 0, maxChars: 200 });
  assert.equal(text.success, true, JSON.stringify(text));
  for (const r of text.data.results) {
    assert.equal(r.body.length, 200, 'text body cut to maxChars');
    assert.equal(r.truncated, true);
    assert.match(r.body, /标题/);
  }

  const md = await tools.batchFetch({ urls: [`${base}/a`], dump: 'markdown', delay: 0, maxChars: 20000 });
  const body = md.data.results[0].body;
  assert.match(body, /批量抓取/, 'markdown has the article text');
  assert.doesNotMatch(body, /外链/, 'markdown drops footer boilerplate');
  assert.equal(md.data.results[0].truncated, undefined);

  const links = await tools.batchFetch({ urls: [`${base}/a`], dump: 'links', delay: 0 });
  assert.deepEqual(links.data.results[0].links.map((l) => l.href), [`${base}/home`, 'https://example.com/out'], 'links deduped, http(s) only');

  const imgBefore = hits.get('/img/c.png') ?? 0;
  const lite = await tools.batchFetch({ urls: [`${base}/c`, `${base}/d`], lite: true, concurrency: 2, delay: 0 });
  assert.deepEqual(lite.data.results.map((r) => r.title), ['Doc /c', 'Doc /d']);
  assert.equal(hits.get('/img/c.png') ?? 0, imgBefore, 'lite: images never reach the server');
  assert.equal(hits.get('/img/d.png') ?? 0, 0, 'lite: worker tab blocks images too');

  const page = await manager.getPage();
  await page.goto(`${base}/e`, { waitUntil: 'load' });
  assert.equal(hits.get('/img/e.png'), 1, 'lite rules removed from the main tab after the batch');
  assert.equal((await manager.getSessionPages()).length, 1, 'worker tabs closed');
  console.log('batch_fetch dump text / markdown / links + lite: PASS');
} finally {
  await manager.close();
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
