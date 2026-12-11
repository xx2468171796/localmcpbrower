/**
 * BrowserManager 里不碰浏览器的那部分判断,抽出来单测:
 * 空闲回收的时限、同时开着的工作区上限、哨兵页要不要开、「被回收过」标记。
 */

/**
 * 空闲回收时限(分钟)的环境变量解析。
 * 没设 / 空串 → 默认;0 或负数 → 不回收(Infinity);看不懂的值 → 默认(而不是悄悄变成「永不回收」)。
 */
export function idleLimitMinutes(raw: string | undefined, def: number): number {
  const s = (raw ?? '').trim();
  if (!s) return def;
  const n = Number(s);
  if (!Number.isFinite(n)) return def;
  return n > 0 ? n : Infinity;
}

/** MAX_OPEN_SPACES:没设 / 看不懂 → def(普通工作区 4);0 → 不限;其它取整且至少 1 */
export function maxOpenSpaces(raw: string | undefined, def = 4): number {
  const s = (raw ?? '').trim();
  if (!s) return def;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return def;
  if (n === 0) return Infinity;
  return Math.max(1, Math.floor(n));
}

/**
 * 浏览器老化回收(参考 Obscura 的 worker 按年龄 / 内存回收):一直有人在用的浏览器永远等不到空闲回收,
 * 跑上一整天内存只涨不跌。跑满时长或进程树内存超限、且安静了一会儿(没有在途调用),就原地重启,
 * 会话 cookie 和各会话标签页带过去(BrowserManager.restartInPlace,与换形态同一条路)。
 *   BROWSER_MAX_AGE_HOURS   默认 12;0 = 不按时长
 *   BROWSER_MAX_RSS_MB      默认 4096;0 = 不按内存
 *   BROWSER_RECYCLE_QUIET_SEC 默认 180:最后一次调用结束后至少这么久才动(AI 两步之间思考的空档不打断)
 */
export interface RecycleLimits { maxAgeMs: number; maxRssBytes: number; quietMs: number }

export function recycleLimits(env: Record<string, string | undefined>): RecycleLimits {
  const hours = idleLimitMinutes(env['BROWSER_MAX_AGE_HOURS'], 12);
  const mb = idleLimitMinutes(env['BROWSER_MAX_RSS_MB'], 4096);
  const quiet = Number((env['BROWSER_RECYCLE_QUIET_SEC'] ?? '').trim() || 180);
  return {
    maxAgeMs: hours * 3_600_000,
    maxRssBytes: mb * 1024 * 1024,
    quietMs: Number.isFinite(quiet) && quiet >= 0 ? quiet * 1000 : 180_000,
  };
}

/** 进程树内存多久量一次:Windows 上要起一次 PowerShell,不必每分钟都量 */
export const RSS_CHECK_INTERVAL_MS = 5 * 60_000;

/**
 * 按内存重启前浏览器至少要跑这么久:标签页多的工作区重开后内存可能马上又超,
 * 没有这道下限就会每 5 分钟把所有标签页重载一遍(流量、风控都受不了)。
 */
export const RSS_RECYCLE_MIN_AGE_MS = 3_600_000;

/**
 * 该不该现在原地重启,该的话给出原因(日志用)。
 * 有窗口的一律不动:人可能正在里面操作,而人的操作不算在途调用。
 * background > 0 = 还有后台活没干完(下载还在存盘),不动。rssBytes 为 null = 这轮没量 / 量不出来。
 */
export function recycleReason(
  s: { ageMs: number; quietMs: number; headed: boolean; background: number; rssBytes: number | null }, limits: RecycleLimits,
): string | null {
  if (s.headed || s.background > 0 || s.quietMs < limits.quietMs) return null;
  if (s.ageMs >= limits.maxAgeMs) {
    const h = s.ageMs / 3_600_000;
    return `已连续运行 ${h >= 1 ? `${Math.round(h)} 小时` : `${Math.round(s.ageMs / 60_000)} 分钟`}`;
  }
  if (s.rssBytes !== null && s.rssBytes >= limits.maxRssBytes && s.ageMs >= RSS_RECYCLE_MIN_AGE_MS) {
    return `内存占用 ${Math.round(s.rssBytes / 1024 / 1024)} MB`;
  }
  return null;
}

/** 只要求 isClosed(),方便单测用假对象 */
export interface ClosablePage { isClosed(): boolean }

/**
 * 要关掉 closing 这些页时,是否得先开一张哨兵页(无主的 about:blank)。
 * 有头 Chromium 关掉最后一个标签页 = 整个浏览器退出(连带这个工作区所有会话);
 * 所以「关完之后 context 里一张活页都不剩」时先补一张。还有别的页(包括别的会话的、无主的)就不用。
 */
export function needsSentinel(allPages: readonly ClosablePage[], closing: readonly ClosablePage[]): boolean {
  if (closing.length === 0) return false;
  const gone = new Set(closing);
  return !allPages.some((p) => !p.isClosed() && !gone.has(p));
}

/**
 * 「这个会话的标签页被系统清掉过」标记(空闲回收、浏览器崩溃、管理员重启)。
 * 下一次工具结果带上 recycled: true,让 AI / 编排知道页面已经不是原来那张,别把空白页当成数据。
 * 取一次就清(consume);会话结束时 forget。有上限,防止会话 id 越攒越多。
 */
export class RecycledSessions {
  private ids = new Set<string>();
  constructor(private readonly max = 1000) {}

  mark(sessionId: string): void {
    this.ids.delete(sessionId);
    this.ids.add(sessionId);
    while (this.ids.size > this.max) {
      const oldest = this.ids.values().next().value;
      if (oldest === undefined) break;
      this.ids.delete(oldest);
    }
  }

  consume(sessionId: string): boolean {
    return this.ids.delete(sessionId);
  }

  forget(sessionId: string): void {
    this.ids.delete(sessionId);
  }

  get size(): number {
    return this.ids.size;
  }
}
