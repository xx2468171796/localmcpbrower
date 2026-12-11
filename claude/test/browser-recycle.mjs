// 老化回收(BrowserManager.recycleWorn)端到端:浏览器跑满时长后原地重启,会话 cookie 与标签页网址带过去。
// 用法(claude/ 下,先 build):node test/browser-recycle.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const profile = await mkdtemp(path.join(os.tmpdir(), 'mcp-recycle-'));
process.env.USER_DATA_DIR = profile;
process.env.HEADLESS = 'true';
process.env.BROWSER_MAX_AGE_HOURS = '0.0005';   // 1.8 秒
process.env.BROWSER_RECYCLE_QUIET_SEC = '0';
const server = http.createServer((req, res) => {
  // 不带过期时间 = 会话 cookie,不落盘;重启后还在说明是 restartInPlace 补回去的
  res.setHeader('Set-Cookie', 'sid=abc; Path=/');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<title>page ${req.url}</title>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const { getBrowserManager } = await import('../dist/browser.js');
const manager = getBrowserManager();
try {
  const page = await manager.getPage();
  await page.goto(`${base}/kept`);
  const { page: second } = await manager.openTab();
  await second.goto(`${base}/second`);
  const before = await manager.getContext();
  const m = (await manager.metrics()).spaces.find((s) => s.name === 'default');
  assert.ok(m && m.rssBytes > 0 && m.processes > 1, `process-tree memory measured: ${JSON.stringify(m)}`);
  assert.deepEqual(await manager.recycleWorn(), [], 'young browser is left alone');
  await new Promise((r) => setTimeout(r, 2000));
  const recycling = manager.recycleWorn();
  // 新浏览器起来了、标签页还在恢复时来一个调用:必须等恢复完,拿到的是恢复后的当前标签页(第二张)
  let sawDown = false;
  for (let i = 0; i < 2000; i++) {
    const alive = manager.isAlive();
    if (!alive) sawDown = true;
    if (sawDown && alive) break;
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.ok(sawDown, 'restart observed');
  const mid = await manager.getPage();
  assert.equal(mid.url(), `${base}/second`, 'a call during restore waits and gets the restored active tab');
  assert.deepEqual(await recycling, ['default'], 'old browser is restarted');
  assert.equal(manager.consumeRecycled('__stdio__'), true, 'session told its pages were rebuilt');
  const after = await manager.getContext();
  assert.notEqual(after, before, 'a new browser context');
  const urls = (await manager.getSessionPages()).map((p) => p.url());
  assert.deepEqual(urls, [`${base}/kept`, `${base}/second`], 'tabs reopened in order');
  const cookies = await after.cookies(base);
  assert.ok(cookies.some((c) => c.name === 'sid' && c.value === 'abc'), 'session cookie carried over');
  console.log('Aged browser recycled in place, tabs + session cookie kept: PASS');
} finally {
  await manager.close();
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
