// BrowserManager 的纯判断(src/space-policy.ts)与 UA 计算(src/user-agent.ts)的单测,跑 dist
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecycledSessions, idleLimitMinutes, maxOpenSpaces, needsSentinel, recycleLimits, recycleReason } from '../../dist/space-policy.js';
import { parsePs, treeStats } from '../../dist/proc-tree.js';
import { bundledChromiumVersion, greaseBrand, headfulMetadata, majorOf, platformUserAgent, uaVersionToken } from '../../dist/user-agent.js';

test('idleLimitMinutes: unset = default, 0 / negative = never, junk = default', () => {
  assert.equal(idleLimitMinutes(undefined, 30), 30);
  assert.equal(idleLimitMinutes('', 30), 30);
  assert.equal(idleLimitMinutes('0', 30), Infinity);
  assert.equal(idleLimitMinutes('-1', 30), Infinity);
  assert.equal(idleLimitMinutes('abc', 30), 30);
  assert.equal(idleLimitMinutes('2.5', 30), 2.5);
});

test('maxOpenSpaces: default 4, 0 = unlimited, floor and at least 1', () => {
  assert.equal(maxOpenSpaces(undefined), 4);
  assert.equal(maxOpenSpaces('x'), 4);
  assert.equal(maxOpenSpaces('-3'), 4);
  assert.equal(maxOpenSpaces('0'), Infinity);
  assert.equal(maxOpenSpaces('0.5'), 1);
  assert.equal(maxOpenSpaces('7.9'), 7);
});

const pg = (closed = false) => ({ isClosed: () => closed });

test('needsSentinel: only when closing would leave no live page', () => {
  const a = pg(); const b = pg(); const dead = pg(true);
  assert.equal(needsSentinel([a], [a]), true);
  assert.equal(needsSentinel([a, dead], [a]), true);
  assert.equal(needsSentinel([a, b], [a]), false);       // 还有别的会话 / 无主页
  assert.equal(needsSentinel([a, b], [a, b]), true);
  assert.equal(needsSentinel([a], []), false);            // 什么都不关
  assert.equal(needsSentinel([], []), false);
});

test('RecycledSessions: consume once, forget, bounded', () => {
  const r = new RecycledSessions(2);
  r.mark('a');
  assert.equal(r.consume('a'), true);
  assert.equal(r.consume('a'), false);
  r.mark('b'); r.forget('b');
  assert.equal(r.consume('b'), false);
  r.mark('x'); r.mark('y'); r.mark('z');
  assert.equal(r.size, 2);
  assert.equal(r.consume('x'), false);                    // 最旧的被淘汰
  assert.equal(r.consume('z'), true);
});

test('uaVersionToken: explicit override wins, otherwise reduced <major>.0.0.0', () => {
  assert.equal(uaVersionToken('148.0.0.0', '153.0.8010.12'), '148.0.0.0');
  assert.equal(uaVersionToken(undefined, '153.0.8010.12'), '153.0.0.0');
  assert.equal(uaVersionToken(' ', null), null);
  assert.equal(majorOf('153.0.8010.12'), '153');
  assert.equal(majorOf('x'), null);
});

test('platformUserAgent: per-OS shape, never HeadlessChrome', () => {
  assert.match(platformUserAgent('win32', '153.0.0.0'), /\(Windows NT 10\.0; Win64; x64\).*Chrome\/153\.0\.0\.0 Safari/);
  assert.match(platformUserAgent('darwin', '153.0.0.0'), /Macintosh; Intel Mac OS X 10_15_7/);
  assert.match(platformUserAgent('linux', '153.0.0.0'), /X11; Linux x86_64/);
  assert.doesNotMatch(platformUserAgent('linux', '1'), /Headless/);
});

test('headfulMetadata: drops HeadlessChrome, keeps GREASE and real platform values', () => {
  const defaults = {
    brands: [{ brand: 'HeadlessChrome', version: '153' }, { brand: 'Not_A Brand', version: '8' }, { brand: 'Chromium', version: '153' }],
    fullVersionList: [{ brand: 'HeadlessChrome', version: '153.0.8010.12' }, { brand: 'Not_A Brand', version: '8.0.0.0' }, { brand: 'Chromium', version: '153.0.8010.12' }],
    platform: 'Windows', platformVersion: '20.0.0', architecture: 'x86', model: '', mobile: false, bitness: '64', wow64: false,
  };
  const m = headfulMetadata(defaults, '153.0.8010.12');
  assert.deepEqual(m.brands, [{ brand: 'Chromium', version: '153' }, { brand: 'Not_A Brand', version: '8' }]);
  assert.deepEqual(m.fullVersionList, [{ brand: 'Chromium', version: '153.0.8010.12' }, { brand: 'Not_A Brand', version: '8.0.0.0' }]);
  assert.equal(m.fullVersion, '153.0.8010.12');
  assert.equal(m.platformVersion, '20.0.0');
  assert.equal(m.bitness, '64');
  // 显式覆盖版本:品牌和 fullVersion 跟着走
  const o = headfulMetadata(defaults, '153.0.8010.12', '148.0.0.0');
  assert.deepEqual(o.brands[0], { brand: 'Chromium', version: '148' });
  assert.equal(o.fullVersion, '148.0.0.0');
});

test('headfulMetadata: no defaults falls back to computed GREASE', () => {
  const m = headfulMetadata(null, '153.0.8010.12');
  assert.deepEqual(m.brands, [{ brand: 'Chromium', version: '153' }, { brand: 'Not_A Brand', version: '8' }]);
  assert.deepEqual(greaseBrand(153, false), { brand: 'Not_A Brand', version: '8.0.0.0' });
});

test('bundledChromiumVersion: read from the installed patchright', () => {
  const v = bundledChromiumVersion();
  assert.ok(v === null || /^\d+\.\d+/.test(v), String(v));
});

test('recycleLimits: defaults, 0 = off, junk quiet = default', () => {
  const d = recycleLimits({});
  assert.deepEqual(d, { maxAgeMs: 12 * 3_600_000, maxRssBytes: 4096 * 1024 * 1024, quietMs: 180_000 });
  const off = recycleLimits({ BROWSER_MAX_AGE_HOURS: '0', BROWSER_MAX_RSS_MB: '0', BROWSER_RECYCLE_QUIET_SEC: '0' });
  assert.equal(off.maxAgeMs, Infinity);
  assert.equal(off.maxRssBytes, Infinity);
  assert.equal(off.quietMs, 0);
  assert.equal(recycleLimits({ BROWSER_RECYCLE_QUIET_SEC: 'soon' }).quietMs, 180_000);
});

test('recycleReason: only quiet headless browsers that are old or too big', () => {
  const L = { maxAgeMs: 100 * 3_600_000, maxRssBytes: 1000, quietMs: 100 };
  const ok = { ageMs: 0, quietMs: 500, headed: false, background: 0, rssBytes: null };
  const hour = 3_600_000;
  assert.equal(recycleReason(ok, L), null);
  assert.match(recycleReason({ ...ok, ageMs: 100 * hour }, L), /连续运行 100 小时/);
  assert.match(recycleReason({ ...ok, ageMs: hour, rssBytes: 1000 }, L), /内存占用/);
  assert.equal(recycleReason({ ...ok, ageMs: hour - 1, rssBytes: 5000 }, L), null, 'fresh browser over the memory limit: no restart loop');
  assert.equal(recycleReason({ ...ok, ageMs: 100 * hour, quietMs: 50 }, L), null, 'not quiet long enough');
  assert.equal(recycleReason({ ...ok, ageMs: 100 * hour, headed: true }, L), null, 'a human may be using the window');
  assert.equal(recycleReason({ ...ok, ageMs: 100 * hour, background: 1 }, L), null, 'a download is still saving');
  assert.equal(recycleReason({ ...ok, ageMs: hour, rssBytes: 999 }, L), null);
  assert.match(recycleReason({ ...ok, ageMs: 0.5 * hour }, { ...L, maxAgeMs: 0.5 * hour }), /30 分钟/);
});

test('proc-tree: ps parsing and whole-tree memory', () => {
  const procs = parsePs(' 10 1 1000 chrome --user-data-dir=/x\n 11 10 500 chrome --type=renderer\n 12 11 250 chrome --type=gpu\n 13 1 999 node server.js\nbad line\n', true);
  assert.equal(procs.length, 4);
  assert.equal(procs[0].cmd, '--user-data-dir=/x');
  assert.deepEqual(treeStats(procs, 10), { rss: 1750 * 1024, count: 3 });
  assert.equal(treeStats(procs, 99), null);
  assert.deepEqual(parsePs('  7  1  42\n', false).map((p) => [p.pid, p.ppid, p.memBytes]), [[7, 1, 42 * 1024]]);
});
