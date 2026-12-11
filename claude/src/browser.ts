/**
 * BrowserManager - 跨平台 Playwright 浏览器管理器(Task Spaces + 每会话独立标签页)
 * 支持 macOS / Linux (Debian/Ubuntu) / Windows 无头模式
 * Claude Code 版本
 *
 * 三层资源模型(一个 chromium 进程被所有会话共享,替代原来每个客户端窗口一份):
 *   Chromium ×1
 *   └── BrowserContext = Space   独立 userDataDir → 独立 cookie/登录态,显式 space_new 才新建
 *       ├── Page ← Session A     每个 MCP 会话自动分到自己的标签页,互不抢占
 *       └── Page ← Session B
 *
 * 两级隔离各司其职:
 *   - Session → Page:自动分配,成本极低,多窗口并行互不干扰且**共享登录态**
 *   - Space → Context:显式 space_new,成本高,用于多账号/需要隔离 cookie 的场景
 *
 * 会话隔离要点:console/network 缓冲挂在**会话级**而非 space 级 —— 否则 HTTP 多会话
 * 下 A 窗口会读到 B 窗口的日志。sessionSpace 也是每会话独立,space_switch 只影响调用方。
 *
 * 向后兼容:stdio 下 currentSessionId() 恒为 __stdio__,全服务只有一个会话,
 * 行为与改造前的「单 space 单 page」完全一致。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { cleanDisk, killOrphanBrowsers } from './reclaim.js';
import { SCREENSHOT_DIR, adoptLegacy, legacyOf, profileDir, removeLegacyLeftover, useServiceTmp } from './paths.js';
import { chromium, type BrowserContext, type Cookie, type Page, type Route } from 'patchright';
import * as path from 'path';
import * as fs from 'fs';
import * as http from 'http';
import type { ConsoleLogEntry, NetworkRequestEntry, BrowserConfig } from './types.js';
import { consoleCaptureEnabled, drainSrc, mainWorldSrc, newConsoleEvent } from './inject.js';
import { buildDocumentGate } from './document-gate.js';
import { contextOptions, effectiveTimezone, fitWindow, identityArgs, identityEnv, loadIdentity, maskProxy, needsGeo, patchIdentity, proxyAllowedForTool, saveIdentity, type Identity } from './identity.js';
import { lookupGeo } from './geoip.js';
import { humanizeFromEnv, setHumanizeResolver } from './humanize/index.js';
import { browserEnv } from './browser-env.js';
import { currentSessionId } from './context.js';
import { killProcessTreeSync } from './portkill.js';
import { deskConfig } from './desk/config.js';
import { maximizeAllWindows } from './desk/window-fit.js';
import { extensionLaunchPatch } from './control/extension-launch.js';
import { treesMemory } from './proc-tree.js';
import { deskGate, deskRing } from './desk/runtime.js';
import { READ_UA_DEFAULTS_SRC, bundledChromiumVersion, cachedUaDefaults, headfulMetadata, majorOf, platformUserAgent, saveUaDefaults, uaVersionToken, type UaDefaults, type UaMetadata } from './user-agent.js';
import {
  RSS_CHECK_INTERVAL_MS, RSS_RECYCLE_MIN_AGE_MS, RecycledSessions, idleLimitMinutes, maxOpenSpaces, needsSentinel, recycleLimits, recycleReason,
} from './space-policy.js';
import { FingerprintCore, toCoreProxy } from './fingerprint-core.js';

const IS_LINUX = process.platform === 'linux';
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

// UA 不再写死版本(原来写死 148,内核早已是 153,指纹自相矛盾):版本从真实浏览器读,见 user-agent.ts。
// UA_CHROME_VERSION 只作显式覆盖。
const UA_VERSION_OVERRIDE = (process.env['UA_CHROME_VERSION'] ?? '').trim() || undefined;

/** 启动后读 pid / 默认 Client Hints 的 CDP 调用最多等多久;超时就跳过,不拖住启动 */
const LAUNCH_PROBE_TIMEOUT_MS = 3_000;
/** 经代理查出口时区失败后,隔多久再查 */
const GEO_RETRY_MS = 6 * 60 * 60 * 1000;
/** get_console_logs 认的日志类型(页面伪造的应答里别的一律当 log) */const CONSOLE_TYPES: ReadonlySet<string> = new Set(['log', 'info', 'warn', 'error', 'debug']);
/** 首次启动读原生 Client Hints(开回环小页面)的期限;只在每个内核版本第一次启动时发生,给宽一点 */
const UA_PROBE_TIMEOUT_MS = 10_000;

/** snapshotState 读单个标签页标题最多等多久(页面卡在弹窗里时 title() 会一直等) */
const TITLE_TIMEOUT_MS = 1_000;

/** promise 超时就给 fallback(原 promise 的拒绝被吞掉,不产生未处理拒绝) */
function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); timer.unref?.(); });
  return Promise.race([p.catch(() => fallback), t]).finally(() => { if (timer) clearTimeout(timer); });
}

/** 无头工作区要下发到每个页面的 UA 覆盖(有头不覆盖) */
interface UaOverride {
  userAgent: string;
  userAgentMetadata: UaMetadata;
}

/** snapshotState 里一个标签页 */
export interface TabSnapshot {
  index: number;
  url: string;
  title: string;
  active: boolean;
}

/** snapshotState 里一个会话 */
export interface SessionSnapshot {
  id: string;
  tabs: TabSnapshot[];
}

/** snapshotState 里一个工作区 */
export interface SpaceSnapshot {
  name: string;
  headed: boolean;
  alive: boolean;
  chromiumPid: number | null;
  inflight: number;
  lastUsed: number;
  sessions: SessionSnapshot[];
}

/** 只读状态快照(/admin/state 用);取它**绝不**拉起浏览器、不改 lastUsed */
export interface BrowserStateSnapshot {
  spaces: SpaceSnapshot[];
}

const DEFAULT_SPACE = 'default';

/** Linux 上有没有能用的 GPU 渲染节点(/dev/dri/renderD*);读不了目录按没有算 */
function hasGpuRenderNode(): boolean {
  try {
    return fs.readdirSync('/dev/dri').some((n) => n.startsWith('renderD'));
  } catch {
    return false;
  }
}

/**
 * 这台机能不能弹出可见窗口;不能就返回原因(给人看的中文),能就返回 null。
 * 只有 Linux 能可靠判断(没有 DISPLAY / WAYLAND_DISPLAY 就没有图形会话)。
 * Windows / macOS 恒有显示服务;但服务若被装成 Windows 系统服务(Session 0),窗口照样看不见 ——
 * 那属于装错了(README 里禁止),这里查不出来。
 */
function noDisplayReason(): string | null {
  if (IS_LINUX && !process.env['DISPLAY'] && !process.env['WAYLAND_DISPLAY']) {
    return '这台 Linux 没有图形界面(未检测到 DISPLAY / WAYLAND_DISPLAY),弹不出可见窗口;需要人工处理请配 Xvfb + VNC 或换桌面机';
  }
  return null;
}

/** 换形态后重开网址的超时;页面慢也不能把等人工的调用卡死 */
const RESTORE_NAV_TIMEOUT_MS = 30_000;

/**
 * 服务安装根目录(dist/ 的上一级)。
 * 默认 userDataDir 必须相对**安装目录**解析而不是 process.cwd():
 * 按 CWD 解析会导致每个项目目录各落一份 profile —— 登录态不共享、storage/ 散落各处。
 * 跨平台一律走 path 模块,不假设分隔符。
 */
const DEFAULT_CONFIG: BrowserConfig = {
  // headless 默认开启；Mac 调试时设 HEADLESS=false
  headless: process.env['HEADLESS'] !== 'false',
  // 落在哪个盘 / 目录见 paths.ts(Windows 不放 C:,Linux 不放 /tmp)
  userDataDir: profileDir(process.env['USER_DATA_DIR']),
  viewportWidth: parseInt(process.env['VIEWPORT_WIDTH'] ?? '1280', 10),
  viewportHeight: parseInt(process.env['VIEWPORT_HEIGHT'] ?? '800', 10),
  devtools: process.env['DEVTOOLS'] === 'true',
  slowMo: parseInt(process.env['SLOW_MO'] ?? '0', 10)
};

/** 单个 MCP 会话在某个 space 内的运行态 —— 自己的标签页集合与自己的日志缓冲 */
interface SessionState {
  /** 该会话拥有的标签页(new_tab/switch_tab/close_tab 只在这个集合内操作) */
  pages: Page[];
  activeIndex: number;
  consoleLogs: ConsoleLogEntry[];
  networkRequests: NetworkRequestEntry[];
  /**
   * set_block_rules 的拦截 handler —— 挂在**本会话的每张标签页**上,而不是整个 context。
   * 挂 context 会连带影响同 space 的其它会话(A 开屏蔽图片 → B 的 take_screenshot 缺图)。
   * 存下来是为了给本会话**后开**的标签页补挂,语义与原来的 context.route 保持一致。
   */
  blockRoute: ((route: Route) => void) | null;
}

/** 单个工作区(space)的运行态 —— 一个 space 一份浏览器上下文,内含多个会话 */
interface Space {
  name: string;
  userDataDir: string;
  context: BrowserContext | null;
  /** sessionId → 该会话在本 space 内的状态 */
  sessions: Map<string, SessionState>;
  listenedPages: WeakSet<Page>;
  chromiumPid: number | null;
  /** 正在启动中的 promise —— 用于合并并发启动请求,见 launchSpace */
  launching: Promise<BrowserContext> | null;
  /** 最近一次有工具调用的时间;空闲回收按它算 */
  lastUsed: number;
  /** 正在执行的工具调用数;>0 时绝不回收(等人工登录这类长调用可能跑几十分钟) */
  inflight: number;
  /** 这次浏览器起来的时间(老化回收按它算);没开着为 0 */
  launchedAt: number;
  /** 上次量进程树内存的时间(老化回收控制量的频率) */
  rssCheckedAt: number;
  /** 工具已返回但还在后台跑的活(下载存盘)个数;>0 时老化回收不动 */
  background: number;
  /**
   * 原地重启(换形态 / 换代理 / 老化回收)正在恢复标签页:新浏览器已经起来(context 有了),标签页还没开回来。
   * 这期间外面的调用在 launchSpace 里等它,否则会拿到半恢复的标签页、和恢复中的 goto 抢导航。
   */
  restoring: Promise<unknown> | null;
  /**
   * 这个工作区的浏览器**现在**是不是有窗口的。
   * 以前有头 / 无头是整个服务进程一个开关(HEADLESS),桌面机只好跑两个服务、注册两个 MCP,
   * AI 分不清该用哪个。现在挂在工作区上:平时无头,要人过验证码 / 扫码时 ensureHeaded 原地换成有窗口的。
   */
  headed: boolean;
  /** 服务配置给的默认形态(HEADLESS);空闲回收、人手动关窗之后回到它 */
  baseHeaded: boolean;
  /** 无头时每个页面要补的 UA / Client Hints 覆盖;有头或还没启动为 null */
  uaOverride: UaOverride | null;
  /** 哪些页面已经(或正在)做过准备(console 捕获 + UA 覆盖,见 preparePage)—— openPage 要等它做完才把页面交出去 */
  prepared: WeakMap<Page, Promise<void>>;
  /** openPage 的排队链(见 openPage) */
  pageChain: Promise<void>;
  /** 这次启动用的身份(identity.ts);还没启动过为 null */
  identity: Identity | null;
  /**
   * 指纹环境工作区(space_new { fingerprint: true }):浏览器不是本服务启动的,而是浏览器核心
   * (fingerprint-core.ts)按这个环境 ID 打开、我们经调试端口接管。null = 普通工作区。
   */
  fingerprint: { profileId: string } | null;
}

/** ensureHeaded / ensureHeadless 的结果 */
export interface ModeSwitchResult {
  /** 切换后(或本来就)是不是有窗口 */
  headed: boolean;
  /** 这一次调用是否真的换了形态(本来就是目标形态时为 false) */
  switched: boolean;
  /** 换形态后重新打开的网址(按会话、按标签页顺序) */
  restored: string[];
  /** 没换成 / 有部分没恢复时的原因(给人看的中文) */
  reason?: string;
}

/** 换形态前记下的一个会话的标签页,换完按原顺序重开 */
interface TabMemo {
  sessionId: string;
  urls: string[];
  activeIndex: number;
}

class BrowserManager {
  private static instance: BrowserManager | null = null;
  private config: BrowserConfig;
  private spaces = new Map<string, Space>();
  /** sessionId → 该会话当前所处的 space 名(space_switch 只改这里,不再是全局状态) */
  private sessionSpace = new Map<string, string>();
  /**
   * 已回收的会话 ID(墓碑)。
   * 会话回收与在途工具调用有竞态:closeSession() 是异步的,而 SDK 关闭 transport 只 abort
   * 请求的 AbortSignal(工具函数并不检查)。一个 30s 的 navigate 若在 DELETE 之后才跑到
   * getPage(),ALS 里仍是旧 sessionId → 会**重新建出** SessionState 并再开一张标签页;
   * 此时 transports 里已无该 sid,TTL 清理和 onclose 都不会再命中它 → 页面与状态永久驻留。
   * 记墓碑后这类迟到调用直接抛错,由工具既有的 catch 转成 ToolResult 错误形状。
   */
  private retired = new Set<string>();
  /** 墓碑集合自身也要有界,超限按插入序淘汰最旧的(Set 保持插入序) */
  private static readonly RETIRED_MAX = 1000;
  /**
   * 当前这次工具调用落在哪个工作区(track 里设)。
   * ensureHeaded 要判断「除了我自己,这个工作区还有没有别的调用在跑」:
   * inflight 里本来就算着调用方自己,靠它把自己那 1 次减掉。
   */
  private callSpace = new AsyncLocalStorage<Space>();
  /** 正在为哪个工作区原地重启、恢复标签页(launchSpace 据此放行恢复流程自己,挡住外面的调用) */
  private restoreScope = new AsyncLocalStorage<Space>();
  /** 标签页被系统清掉过(空闲回收 / 崩溃 / 管理员重启)的会话;下一次工具结果带 recycled: true */
  private recycled = new RecycledSessions();
  /** 「工作区 profile + 代理」→ 上次查出口时区失败的时刻(adoptProxyGeo 隔 GEO_RETRY_MS 再试) */
  private geoFailedAt = new Map<string, number>();
  /** 每个页面 console 捕获用的事件名(preparePage 生成,drainPageLogs 用) */
  private consoleEvents = new WeakMap<Page, string>();

  private constructor(config: BrowserConfig) {
    this.config = config;
    this.spaces.set(DEFAULT_SPACE, this.newSpaceState(DEFAULT_SPACE, config.userDataDir));
    // 拟人开关按调用方会话所在工作区的身份(space_new { humanize });身份里没设就跟环境变量 BROWSER_HUMANIZE
    setHumanizeResolver(() => this.humanizeForCurrentSession() ?? humanizeFromEnv());
  }

  public static getInstance(config: BrowserConfig = DEFAULT_CONFIG): BrowserManager {
    if (!BrowserManager.instance) {
      BrowserManager.instance = new BrowserManager(config);
    }
    return BrowserManager.instance;
  }

  private newSpaceState(name: string, userDataDir: string): Space {
    return {
      name,
      userDataDir,
      context: null,
      sessions: new Map<string, SessionState>(),
      listenedPages: new WeakSet<Page>(),
      chromiumPid: null,
      launching: null,
      lastUsed: Date.now(),
      inflight: 0,
      launchedAt: 0,
      rssCheckedAt: 0,
      background: 0,
      restoring: null,
      headed: !this.config.headless,
      baseHeaded: !this.config.headless,
      uaOverride: null,
      prepared: new WeakMap<Page, Promise<void>>(),
      pageChain: Promise.resolve(),
      identity: null,
      fingerprint: null,
    };
  }

  // ============================================================
  // 空闲回收:项目多、时间久以后,AI 开了工作区(space_new)却忘了 space_close,
  // 每个工作区都是一整个浏览器进程,越积越多把内存顶爆。这里按空闲时间自动关掉浏览器,
  // 并限制同时开着的工作区浏览器数量。登录态存在 profile 目录里,下次用到自动重开(约 1–2 秒)。
  // ============================================================

  /** 包住一次工具调用:记最近使用时间、在途计数(server.ts 的 wrap 调用) */
  public async track<R>(fn: () => Promise<R>): Promise<R> {
    const sp = this.spaceFor(currentSessionId());
    sp.inflight++;
    sp.lastUsed = Date.now();
    try {
      return await this.callSpace.run(sp, fn);
    } finally {
      sp.inflight--;
      sp.lastUsed = Date.now();
    }
  }

  /**
   * 空闲多久关浏览器:其它工作区 10 分钟;默认工作区无头 30 分钟、有头 2 小时(人可能正看着)。0 = 不回收。
   * 例外:平时无头、临时为人工弹出来的窗口(wait_for_human 等)空闲 10 分钟就收掉(HEADED_IDLE_CLOSE_MIN),
   * 下次用到按默认的无头重开 —— 人处理完、AI 又忘了 hide_window 时,窗口不会在桌面上挂两个小时。
   */
  private idleLimitMs(sp: Space): number {
    const isDefault = sp.name === DEFAULT_SPACE;
    const onDemand = sp.headed && !sp.baseHeaded;
    const env = process.env[onDemand ? 'HEADED_IDLE_CLOSE_MIN' : isDefault ? 'IDLE_CLOSE_MIN' : 'SPACE_IDLE_CLOSE_MIN'];
    const min = idleLimitMinutes(env, onDemand ? 10 : isDefault ? (sp.headed ? 120 : 30) : 10);
    return min === Infinity ? Infinity : min * 60_000;
  }

  /** 同时最多开着几个工作区浏览器(含默认),超出先关最久没用的空闲那个;MAX_OPEN_SPACES=0 = 不限 */
  private static readonly MAX_OPEN_SPACES = maxOpenSpaces(process.env['MAX_OPEN_SPACES']);
  /** 指纹环境单独算(多开账号就是要同时开着一批),默认 12 个;MAX_OPEN_FINGERPRINT_SPACES=0 = 不限 */
  private static readonly MAX_OPEN_FINGERPRINT_SPACES = maxOpenSpaces(process.env['MAX_OPEN_FINGERPRINT_SPACES'], 12);

  /**
   * 关掉一个工作区的浏览器(不删工作区,会话留着,下次调用自动重开)。
   * keepMode=false(默认,空闲回收 / 腾位置)时形态回到服务默认:临时弹出的窗口不会在下次重开时又冒出来。
   * 换形态(switchMode)自己管 headed,传 keepMode=true。
   */
  private async shutSpaceBrowser(sp: Space, reason: string, keepMode = false): Promise<void> {
    const ctx = sp.context;
    if (!keepMode) sp.headed = sp.baseHeaded;
    if (!ctx) return;
    console.log(`[BrowserManager] space '${sp.name}' ${reason},关闭浏览器(登录态在 profile 里,下次用到自动重开)`);
    sp.context = null;
    sp.chromiumPid = null;
    sp.uaOverride = null;
    // 换形态(keepMode)会把标签页原样重开,不算「被清掉」;其它情况(空闲回收 / 腾位置 / 管理员重启)要让会话知道
    this.wipeSessionPages(sp, !keepMode);
    try { await this.closeContext(sp, ctx); } catch { /* 可能已经没了 */ }
  }

  /**
   * 关一个工作区的浏览器。自己启动的直接关;指纹环境的浏览器是核心的进程:先断开我们的连接,
   * 再让核心正常关闭它(核心会等浏览器把 cookie 落盘)。
   */
  private async closeContext(sp: Space, ctx: BrowserContext | null): Promise<void> {
    if (!sp.fingerprint) {
      await ctx?.close();
      return;
    }
    // 连接断了(ctx 为空)浏览器不一定退了:它是核心的进程,照样要让核心关掉,否则窗口一直留着
    await ctx?.browser()?.close().catch(() => { /* 连接已经断了 */ });
    await this.fingerprintCore().close(sp.fingerprint.profileId);
  }

  private core: FingerprintCore | null = null;

  /** 浏览器核心(按需拉起)。数据目录跟着本服务的 profile 走:有头 / 无头两个服务各用各的,不抢锁 */
  private fingerprintCore(): FingerprintCore {
    const base = path.resolve(this.config.userDataDir);
    this.core ??= new FingerprintCore(path.join(path.dirname(base), `${path.basename(base)}-fingerprint`));
    return this.core;
  }

  /** 浏览器没了:清掉各会话失效的页面引用;markRecycled 时给原来有页面的会话打「被清掉过」标记 */
  private wipeSessionPages(sp: Space, markRecycled: boolean): void {
    for (const [id, st] of sp.sessions) {
      if (markRecycled && st.pages.length) this.recycled.mark(id);
      st.pages = [];
      st.activeIndex = 0;
    }
  }

  /** 关掉所有空闲超时的工作区浏览器,返回关了哪些(定时器每分钟调一次) */
  public async reapIdle(now = Date.now()): Promise<string[]> {
    const closed: string[] = [];
    for (const sp of [...this.spaces.values()]) {
      if (!sp.context || sp.inflight > 0 || sp.launching) continue;
      const idle = now - sp.lastUsed;
      if (idle < this.idleLimitMs(sp)) continue;
      await this.shutSpaceBrowser(sp, `空闲 ${Math.round(idle / 60_000)} 分钟`);
      closed.push(sp.name);
    }
    return closed;
  }

  private static readonly RECYCLE = recycleLimits(process.env);

  /**
   * 老化回收(space-policy.ts recycleReason):跑满时长或内存超限、安静了一会儿的无头浏览器原地重启,
   * cookie 和标签页带过去。和空闲回收一起由定时器每分钟调;返回重启了哪些工作区。
   */
  public async recycleWorn(): Promise<string[]> {
    const L = BrowserManager.RECYCLE;
    const live = (sp: Space): boolean => !!sp.context && !sp.launching && sp.inflight === 0;
    // 每次都按「此刻」重算:量内存要等几百毫秒,期间可能来过调用、弹过窗口
    const reasonOf = (sp: Space, rssBytes: number | null): string | null => {
      const now = Date.now();
      return recycleReason({ ageMs: now - sp.launchedAt, quietMs: now - sp.lastUsed, headed: sp.headed, background: sp.background, rssBytes }, L);
    };
    const spaces = [...this.spaces.values()].filter(live);
    // 该量内存的工作区一次列完进程(Windows 上每列一次要起一个 PowerShell)
    const now = Date.now();
    const toMeasure = Number.isFinite(L.maxRssBytes)
      ? spaces.filter((sp) => sp.chromiumPid && !reasonOf(sp, null) && now - sp.rssCheckedAt >= RSS_CHECK_INTERVAL_MS
        && now - sp.lastUsed >= L.quietMs && now - sp.launchedAt >= RSS_RECYCLE_MIN_AGE_MS)
      : [];
    for (const sp of toMeasure) sp.rssCheckedAt = now;
    const trees = await treesMemory(toMeasure.map((sp) => sp.chromiumPid as number));
    const done: string[] = [];
    for (const sp of spaces) {
      const rss = sp.chromiumPid ? trees.get(sp.chromiumPid)?.rss ?? null : null;
      const reason = live(sp) ? reasonOf(sp, rss) : null;
      if (!reason) continue;
      // 恢复标签页在 restoreScope 里跑,不碰 lastUsed:定期重启不算「有人用过」,空闲回收照常按原来的时间算
      try {
        await this.restartInPlace(sp, sp.headed, '定期重启浏览器', `${reason},原地重启释放内存`, true);
        done.push(sp.name);
      } catch (e) {
        console.error(`[BrowserManager] space '${sp.name}' 定期重启失败:${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return done;
  }

  /**
   * 工具已经返回、但浏览器里还有活在跑(下载在后台存盘):期间老化回收不动这个工作区。
   * 返回释放函数,活干完调一次(多调无害)。
   */
  public holdBackground(): () => void {
    const sp = this.spaceFor(currentSessionId());
    sp.background++;
    let released = false;
    return () => { if (!released) { released = true; sp.background--; } };
  }

  private reaper: NodeJS.Timeout | null = null;
  /** 本服务的临时目录(killOrphans 里设好);没设好就不清,绝不去清系统临时目录 */
  private tmpDir: string | null = null;
  /** 服务启动时调用:每分钟回收空闲浏览器;启动时和之后每天清一次磁盘 */
  public startReaper(): void {
    if (this.reaper) return;
    this.reaper = setInterval(() => {
      void this.reapIdle().then(() => this.recycleWorn()).catch(() => { /* 下一轮再试 */ });
    }, 60_000);
    this.reaper.unref();
    const clean = () => {
      try {
        const inUse = new Set([...this.spaces.values()].filter((s) => s.context || s.launching).map((s) => s.name));
        this.removeLeftovers();
        cleanDisk({ userDataDir: path.resolve(this.config.userDataDir), screenshotDir: SCREENSHOT_DIR, inUse, ...(this.tmpDir ? { tmpDir: this.tmpDir } : {}) });
      } catch { /* 下次再清 */ }
    };
    clean();
    setInterval(clean, 24 * 3600_000).unref();
  }

  /**
   * 服务启动、开浏览器之前调用:
   *   1. 杀掉上次服务异常退出留下的孤儿浏览器(占着内存,还锁着 profile);
   *   2. profile 和工作区还在老位置(安装目录 storage/)的,搬到 paths.ts 选定的数据目录;
   *   3. 本服务的临时文件改写到数据目录下自己的 tmp,并清掉上次留下的(这时本服务还没开浏览器,不会误删)。
   */
  public async killOrphans(): Promise<number[]> {
    const target = path.resolve(this.config.userDataDir);
    const old = legacyOf(target);
    const kill = (dir: string) => killOrphanBrowsers(dir).catch((e) => {
      console.error(`[Reclaim] 扫描孤儿浏览器失败(不影响启动):${e instanceof Error ? e.message : String(e)}`);
      return [] as number[];
    });
    // 老位置上的孤儿也要先杀:它们锁着 profile,不杀搬不动
    const killed = [...(await kill(target)), ...(old ? await kill(old) : [])];
    const dir = adoptLegacy(target);
    if (dir === target) adoptLegacy(`${target}-spaces`);
    else {
      // 没搬成:这次整套(profile + 工作区)继续用老位置
      this.config.userDataDir = dir;
      const sp = this.spaces.get(DEFAULT_SPACE);
      if (sp && !sp.context && !sp.launching) sp.userDataDir = dir;
    }
    adoptLegacy(SCREENSHOT_DIR);
    this.removeLeftovers();
    try {
      const tmp = useServiceTmp(this.config.userDataDir);
      this.tmpDir = tmp;
      for (const name of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, name), { recursive: true, force: true });
    } catch (e) {
      console.error(`[Storage] 准备临时目录失败:${e instanceof Error ? e.message : String(e)}`);
    }
    return killed;
  }

  /** 搬家后老位置删不掉的残留(别的窗口的老式浏览器占着),能删了就删;启动时和每日清理各试一次 */
  private removeLeftovers(): void {
    const target = path.resolve(this.config.userDataDir);
    for (const dir of [target, `${target}-spaces`, SCREENSHOT_DIR]) removeLegacyLeftover(dir);
  }

  /** 新开一个工作区浏览器之前:已开的够数了,就关掉最久没用、且没有在途调用的那个 */
  private async makeRoomFor(sp: Space): Promise<void> {
    // 普通工作区和指纹环境各算各的上限:开一批指纹环境不会把默认工作区挤掉,反过来也一样
    const kind = Boolean(sp.fingerprint);
    const limit = kind ? BrowserManager.MAX_OPEN_FINGERPRINT_SPACES : BrowserManager.MAX_OPEN_SPACES;
    const open = [...this.spaces.values()].filter((s) => s !== sp && Boolean(s.fingerprint) === kind && (s.context || s.launching));
    if (open.length < limit) return;
    const victim = open.filter((s) => s.context && s.inflight === 0 && !s.launching).sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (victim) await this.shutSpaceBrowser(victim, `同时开着的${kind ? '指纹环境' : '工作区浏览器'}已达上限 ${limit} 个,它最久没用`);
  }

  private newSessionState(): SessionState {
    return { pages: [], activeIndex: 0, consoleLogs: [], networkRequests: [], blockRoute: null };
  }

  // ============================================================
  // 会话 → space 解析
  // ============================================================

  /**
   * 身份 → space 的**单一映射点**(设计文档 §8.2)。
   * V1 恒返回 default:本机单人场景就是要共享登录态。
   * 终局跨机多用户时改成按身份返回各自 space,即可让每人独立 profile、cookie 不互串,
   * 调用方无需改动 —— 架构上先把口子留在这里。
   */
  private resolveSpace(_sessionId: string): string {
    return DEFAULT_SPACE;
  }

  /** 会话当前所处的 space 名:space_switch/space_new 设置过就用它,否则回落映射默认值 */
  private spaceNameFor(sessionId: string): string {
    const picked = this.sessionSpace.get(sessionId);
    if (picked) {
      if (this.spaces.has(picked)) return picked;
      // 指向的 space 已被 space_close 销毁,残留映射失效,回落默认
      this.sessionSpace.delete(sessionId);
    }
    return this.resolveSpace(sessionId);
  }

  /** 会话当前所处的 space(default 被意外删除时按需重建) */
  private spaceFor(sessionId: string): Space {
    const name = this.spaceNameFor(sessionId);
    let sp = this.spaces.get(name);
    if (!sp) {
      sp = this.newSpaceState(DEFAULT_SPACE, this.config.userDataDir);
      this.spaces.set(DEFAULT_SPACE, sp);
    }
    return sp;
  }

  /** 取(必要时创建)会话在该 space 内的状态;已回收的会话拒绝重建,防止泄漏游离标签页 */
  private sessionState(sp: Space, sessionId: string): SessionState {
    let st = sp.sessions.get(sessionId);
    if (!st) {
      if (this.retired.has(sessionId)) {
        throw new Error(`MCP session ${sessionId} already closed`);
      }
      st = this.newSessionState();
      sp.sessions.set(sessionId, st);
    }
    return st;
  }

  /** 只读地取当前会话状态,不创建 —— 供日志/网络读取类接口使用,避免空连接白占资源 */
  private peekSession(): SessionState | undefined {
    const sessionId = currentSessionId();
    const name = this.spaceNameFor(sessionId);
    return this.spaces.get(name)?.sessions.get(sessionId);
  }

  /**
   * 摘掉已关闭的标签页,并把焦点**钉在原来那张页面对象上**。
   *
   * 只做「越界就收缩」是不够的:移除下标 < activeIndex 的页会让后面的页整体左移,
   * activeIndex 不变 = 焦点静默漂到隔壁页,后续 navigate/click 全打到错误页面
   * (关掉活跃页之前的标签、或站点自己 window.close() 都会触发)。
   * 所以先记住活跃页对象,过滤后按对象身份重新定位。
   */
  private pruneClosed(st: SessionState): void {
    if (!st.pages.some((p) => p.isClosed())) {
      if (st.activeIndex >= st.pages.length) {
        st.activeIndex = Math.max(0, st.pages.length - 1);
      }
      return;
    }
    const active = st.pages[st.activeIndex];
    st.pages = st.pages.filter((p) => !p.isClosed());
    const j = active && !active.isClosed() ? st.pages.indexOf(active) : -1;
    // 活跃页自己被关掉时,焦点顺延到同位置(或最后一个),与关闭前的直觉一致
    st.activeIndex = j >= 0 ? j : Math.min(st.activeIndex, Math.max(0, st.pages.length - 1));
  }

  private ensureUserDataDir(dir: string): void {
    const resolved = path.resolve(dir);
    if (!fs.existsSync(resolved)) {
      fs.mkdirSync(resolved, { recursive: true });
    }
  }

  /** space 是否有可用的浏览器上下文(页面级存活由各会话自行懒建,不影响这里) */
  private isSpaceAlive(sp: Space): boolean {
    return sp.context !== null;
  }

  /**
   * 启动某个 space 的浏览器上下文(幂等:已存活直接返回)。
   * HTTP 下多个会话可能同时打进来触发首次启动,同一 userDataDir 被并发启动两次会
   * 因 profile 目录被锁而失败,所以用 in-flight promise 把并发请求合并成一次启动。
   */
  private async launchSpace(sp: Space): Promise<BrowserContext> {
    const restoringItself = this.restoreScope.getStore() === sp;
    if (!restoringItself) sp.lastUsed = Date.now();
    if (sp.context) {
      // 原地重启还在恢复标签页:等它恢复完(恢复流程自己开页时直接放行)
      if (sp.restoring && !restoringItself) {
        await sp.restoring.catch(() => { /* 恢复失败由重启方报;这里按现状继续 */ });
        return this.launchSpace(sp);
      }
      return sp.context;
    }
    if (!sp.launching) {
      sp.launching = this.makeRoomFor(sp).then(() => this.doLaunchSpace(sp)).finally(() => { sp.launching = null; });
    }
    return sp.launching;
  }

  /**
   * relaunched:已经按查到的代理出口时区重启过一次,不再查(防止接口时区来回变时反复重启)
   */
  private async doLaunchSpace(sp: Space, relaunched = false): Promise<BrowserContext> {
    if (sp.context) {
      return sp.context;
    }
    this.ensureUserDataDir(sp.userDataDir);
    if (sp.fingerprint) return this.launchFingerprintSpace(sp, sp.fingerprint.profileId);

    // 无显示环境自动降级为无头并告警,而不是启动失败(设计文档 §8.3)。
    // Linux 服务器上 HEADLESS=false 会因为找不到 X11/Wayland 直接 launch 失败,
    // 常驻服务下这等于整个服务起不来。Windows/macOS 恒有显示服务,不受影响。
    // 有没有窗口按工作区自己的形态(sp.headed),不再是整个服务一个开关
    let headless = !sp.headed;
    if (!headless && noDisplayReason()) {
      console.warn(`[BrowserManager] ${noDisplayReason()},space '${sp.name}' 自动降级为无头模式`);
      headless = true;
      sp.headed = false;   // 如实记成无头:space_list / ensureHeaded 不能把降级后的浏览器报成有窗口
    }

    // 通用参数（macOS + Linux）
    const commonArgs = [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-dev-shm-usage',
      '--disable-breakpad',
      '--disable-hang-monitor',
      '--disable-ipc-flooding-protection',
      // 不再限制页面 JS 堆(原 --max-old-space-size=512):重的后台 / 开发版 SPA 超过 512MB 就崩页。
      // 2026-09-25 实测:同一页分配约 800MB 对象,带限制崩页,不带正常。
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-component-extensions-with-background-pages',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-extensions',
      '--disable-sync',
      '--disable-translate',
      '--disable-features=TranslateUI,BlinkGenPropertyTrees',
      '--enable-features=NetworkService,NetworkServiceInProcess',
      '--aggressive-cache-discard',
      '--force-color-profile=srgb',
      '--metrics-recording-only',
      '--password-store=basic',
      '--disable-popup-blocking',
      '--disable-prompt-on-repost',
    ];
    // macOS 专属（Metal GPU 加速）
    const macArgs = ['--enable-gpu-rasterization', '--enable-zero-copy', '--use-mock-keychain'];
    // Linux 专属(服务器沙箱兼容)。不再 --disable-gpu / --disable-software-rasterizer:那样 WebGL 整个没有,
    // 比软件渲染更像机器人(2026-10-17 ubuntu-244 体检);有显卡的桌面用真显卡,没显卡的回落 SwiftShader(H5 游戏也要 WebGL)。
    // 不用 --single-process:整个浏览器挤在一个进程里,任何一个标签页崩溃都会带走整个浏览器(所有标签页和登录态)。
    // 2026-09-25 在 ubuntu-244 实测:带它时一页 chrome://crash 整个浏览器关闭;去掉后只坏那一页,其余照常。
    // 没有 GPU 渲染节点(虚拟机 / 服务器)时有头窗口(Xvfb)默认连 WebGL 都起不来,要显式走 SwiftShader(ubuntu-244 + Xvfb 实测)
    const linuxArgs = ['--disable-setuid-sandbox', '--no-zygote', ...(hasGpuRenderNode() ? [] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'])];
    // Windows 专属：无需额外启动参数，通用参数已足够
    const winArgs: string[] = [];
    const platformArgs = IS_LINUX ? linuxArgs : IS_MAC ? macArgs : IS_WIN ? winArgs : [];
    // 自带扩展(录制 / 浏览器内网络规则 / 全标签页):默认只在有头窗口里加载,见 control/extension.ts
    const ext = extensionLaunchPatch(headless);
    // 工作区身份(屏幕 / 语言 / 代理 / 时区),每次启动都一样,见 identity.ts
    const identity = loadIdentity(sp.userDataDir, sp.name === DEFAULT_SPACE);
    sp.identity = identity;
    const win = fitWindow(this.config.viewportWidth, this.config.viewportHeight, identity.screen, headless);
    const launchArgs = [
      ...commonArgs.filter((a) => !ext?.removeArgs.includes(a)),
      ...platformArgs,
      ...(ext?.args ?? []),
      ...identityArgs(identity, headless),
      // 托管工位有头:不给窗口大小、启动即最大化(viewport: null,页面跟着窗口走),切分辨率时 openbox 会把最大化窗口撑满新屏幕。
      // --window-size 会盖过 --start-maximized(实测 2560x1440 屏上窗口仍是 1920x1080),所以二选一
      ...(deskConfig.managed && !headless ? ['--start-maximized'] : [`--window-size=${win.width},${win.height}`]),
    ];

    if (this.config.devtools) launchArgs.push('--auto-open-devtools-for-tabs');
    // 调试端口:DEVTOOLS_PORT 显式给了就开(托管工位按工位分配,不撞);否则沿用 DEVTOOLS=true 时的 9222。
    // 只给默认工作区开:同一个进程里多个工作区浏览器抢同一个端口,后起的绑不上。
    const devtoolsPort = deskConfig.devtoolsPort ?? (this.config.devtools ? 9222 : null);
    if (devtoolsPort !== null && sp.name === DEFAULT_SPACE) launchArgs.push(`--remote-debugging-port=${devtoolsPort}`);

    // 无头才改 UA(去掉 HeadlessChrome);有头的真 Chromium UA 和 Client Hints 本来就自洽,不碰。
    // 用启动参数改(Worker 里也生效),但只在已经缓存过这个内核原生 Client Hints 时 —— 第一次启动先不改,读原生值。见 user-agent.ts
    const bundled = bundledChromiumVersion();
    const cachedUa = headless ? cachedUaDefaults(bundled) : null;
    const uaToken = cachedUa ? uaVersionToken(UA_VERSION_OVERRIDE, bundled) : null;
    const launchUa = uaToken ? platformUserAgent(process.platform, uaToken) : null;
    if (launchUa) launchArgs.push(`--user-agent=${launchUa}`);

    const context = await chromium.launchPersistentContext(
      path.resolve(sp.userDataDir),
      {
        headless,
        // 一律用完整版 Chromium(有头 = 窗口,无头 = 新无头模式)。不用 chrome-headless-shell:
        // 它没有 GPU(WebGL 是 SwiftShader)、没有完整的 window.chrome、mimeTypes 为空,一眼就是机器人;
        // 有头时不显式指定 channel,patchright 还可能悄悄选中它导致不弹窗。
        channel: 'chromium',
        slowMo: this.config.slowMo,
        viewport: null,
        args: launchArgs,
        ignoreDefaultArgs: ['--enable-automation', ...(ext?.ignoreDefaultArgs ?? [])],
        // 不再 bypassCSP:它让站点的 CSP 整个失效(页面能察觉,也降低了被访问页面的安全边界)。
        // (console 捕获脚本按页面经 CDP 装,本来就不受 CSP 限制)
        // 本机单用忽略 HTTPS 错误(内网自签站点照常打开);托管工位不忽略:证书有问题的页面上,
        // fill_secret 的站点核对就没有意义(中间人能冒充任何站点)。fill_secret 自己另有证书校验(secrets/tls-check.ts),
        // 但它是本进程直连验的;挂了代理的工作区浏览器走代理,代理可以冒充站点 —— 所以有代理时也不忽略,由浏览器自己拒
        ignoreHTTPSErrors: !deskConfig.managed && !identity.proxy,
        // 浏览器只拿去掉了令牌 / 密码类变量的环境副本(browser-env.ts)
        env: { ...browserEnv(), ...identityEnv(identity) },
        // 托管工位禁用 Service Worker:它能拦下导航直接回一个跳转,不经过工位白名单的 route
        ...(deskConfig.managed ? { serviceWorkers: 'block' as const } : {}),
        javaScriptEnabled: true,
        acceptDownloads: true,
        // 代理、跟出口走的时区(身份,见 identity.ts)。语言走启动参数,不再用 extraHTTPHeaders 改请求头
        // (以前写死的 Accept-Encoding 少了真 Chrome 会发的 zstd,反而是破绽)
        ...contextOptions(identity),
      }
    );

    // console 捕获脚本按页面经 CDP 装(preparePage);指纹伪装已经删掉:完整版 Chromium 原生就像真浏览器,
    // JS 改出来的值反而是破绽(docs/architecture.md §12)。

    // 这个内核还没缓存过原生 Client Hints(这次没改 UA 启动):趁还没装路由读一次存起来,下次就能用启动参数改 UA
    let uaDefaults = cachedUa;
    if (headless && !cachedUa) {
      // 不在外面套超时:readUaDefaults 自己每步都有期限,并且返回前一定关掉探测页(否则超时后它可能被会话当成孤儿页接管,又被关掉)
      uaDefaults = await this.readUaDefaults(context).catch(() => null);
      // 缓存键用查缓存时用的同一个版本(patchright 记录的内核版本),两者对不上时也不会每次都重读
      const key = bundled ?? context.browser()?.version();
      if (uaDefaults && key) saveUaDefaults(key, uaDefaults);
      // 存好了(而且就是这次要用的内核)就按启动参数改 UA 马上重启一次,否则这一回 Shared / Service Worker 里还是 HeadlessChrome。
      // 下次启动读得到缓存,不会再走到这里(缓存写不进去时 cachedUaDefaults 仍是 null,也就不重启,不会循环)
      if (cachedUaDefaults(bundled)) {
        await context.close().catch(() => { /* 已经关了 */ });
        return this.doLaunchSpace(sp, relaunched);
      }
    }

    const closedEarly = await this.adoptContext(sp, context, headless, uaDefaults, cachedUa !== null);
    if (closedEarly()) throw new Error(`space '${sp.name}' 浏览器启动后立刻退出了`);
    if (!relaunched && await this.adoptProxyGeo(sp, context, identity)) {
      await context.close().catch(() => { /* 已经关了 */ });
      return this.doLaunchSpace(sp, true);
    }
    if (closedEarly()) throw new Error(`space '${sp.name}' 浏览器在查代理出口期间退出了`);
    sp.context = context;
    sp.launchedAt = Date.now();
    sp.rssCheckedAt = sp.launchedAt;
    // 托管工位有头:profile 里记着上次的窗口位置时 --start-maximized 也可能不生效,启动后再经 CDP 设一次最大化(不等它)
    if (deskConfig.managed && !headless) void maximizeAllWindows([context]).catch(() => { /* 尽力而为 */ });
    return context;
  }

  /**
   * 拿到浏览器上下文之后的事(自己启动的和接管指纹环境的都走这里):装工位白名单路由、挂关闭处理、做启动后准备。
   * 返回一个函数:这期间浏览器是不是已经没了(启动即崩)。
   */
  private async adoptContext(
    sp: Space, context: BrowserContext, headless: boolean, uaDefaults: UaDefaults | null, uaByFlag: boolean,
  ): Promise<() => boolean> {
    // ── 本服务地址与工位白名单。文档请求白名单为空时原样交回浏览器自己发(不再 Node 代取,见 document-gate.ts)。
    // 装在 **context** 级:页面级 route(set_block_rules)优先匹配,放行时调 route.fallback()
    // 就会落到这里,两者互不冲突。若改成页面级,两个 '**/*' handler 的优先级会打架。
    // 先过工位白名单:点链接 / 页面脚本跳到名单外的站点(含 iframe)在这里拦下,不只拦工具参数里的网址
    const documentGate = buildDocumentGate({
      allows: (url) => deskGate.allows(url),
      restricting: () => deskGate.status().allowlist.length > 0,
      onBlocked: (url) => { deskRing.push({ kind: 'gate', space: sp.name, url, detail: 'blocked_by_allowlist' }); },
    });
    await context.route('**/*', async (route) => {
      const req = route.request();
      // 本服务自己的地址:任何类型的请求都拦(页面落到本服务来源上就能同源调 /admin)
      const self = deskGate.isSelf(req.url());
      if (self || (req.resourceType() === 'document' && !deskGate.allows(req.url()))) {
        deskRing.push({ kind: 'gate', space: sp.name, url: req.url(), detail: self ? 'blocked_self' : 'blocked_by_allowlist' });
        await route.abort('blockedbyclient').catch(() => { /* 已被别处处理 */ });
        return;
      }
      await documentGate(route);
    });

    // 浏览器被外部关掉(用户点 X / 崩溃)时把 space 打回未启动态,
    // 下次请求自动重建;各会话的日志缓冲保留,只清失效的页面引用(并标记「被清掉过」)。
    // 人把临时弹出的窗口关了 = 处理完了,下次按服务默认形态(通常是无头)重开,不再弹窗。
    context.on('close', () => {
      if (sp.context !== context) return;
      console.log(`[BrowserManager] space '${sp.name}' 浏览器上下文已关闭,将在下次请求时重建`);
      sp.context = null;
      sp.headed = sp.baseHeaded;
      sp.chromiumPid = null;
      sp.uaOverride = null;
      this.wipeSessionPages(sp, true);
    });

    // afterLaunch 期间浏览器就没了(启动即崩):上面的 close 处理看 sp.context 还不是它会忽略,这里自己兜住
    let closedEarly = false;
    context.once('close', () => { closedEarly = true; });
    await this.afterLaunch(sp, context, headless, uaDefaults, uaByFlag);
    return () => closedEarly;
  }

  /**
   * 指纹环境工作区:让浏览器核心按环境 ID 打开(指纹内核 + 这个环境自己的代理),再经调试端口接管。
   * 一定是有窗口的(无头会改掉指纹);身份(屏幕 / 语言 / 时区 / 代理)全归核心管,这里不加任何启动参数。
   */
  private async launchFingerprintSpace(sp: Space, profileId: string): Promise<BrowserContext> {
    // 指纹内核不走无头:没有图形界面的 Linux 先说清楚,别等内核启动失败才报一个看不懂的错
    const noDisplay = noDisplayReason();
    if (noDisplay) throw new Error(`指纹环境一定有窗口。${noDisplay}`);
    const opened = await this.fingerprintCore().open(profileId);
    const browser = await chromium.connectOverCDP(opened.cdpHttp, { timeout: 20_000 });
    const context = browser.contexts()[0];
    if (!context) {
      await browser.close().catch(() => { /* noop */ });
      throw new Error(`space '${sp.name}' 的指纹环境打开了,但没拿到浏览器上下文`);
    }
    sp.headed = true;
    sp.identity = loadIdentity(sp.userDataDir, false);   // 只用里面的拟人开关
    const closedEarly = await this.adoptContext(sp, context, false, null, false);
    if (closedEarly()) throw new Error(`space '${sp.name}' 的指纹环境启动后立刻退出了`);
    sp.context = context;
    sp.launchedAt = Date.now();
    sp.rssCheckedAt = sp.launchedAt;
    return context;
  }

  /**
   * 启动后的事(都尽力而为,失败 / 超时不影响启动):
   *   1. 记下浏览器主进程 pid(退出钩子 killChromiumSync 按它收整棵进程树)。
   *      原实现读 `browser._process.pid` —— 那是服务端对象上的字段,客户端拿到的 Browser 上**根本没有**,
   *      实测恒为 undefined,所以 pid 一直是 null,退出钩子从来没杀到过浏览器。改用 CDP SystemInfo.getProcessInfo,
   *      三平台一致。
   *   2. 无头:按原生 Client Hints(缓存或刚读到的)算出要给每个页面补的 UA 覆盖。
   *   3. 给已有 / 以后的每个页面做准备(console 捕获脚本 + 无头的 UA 覆盖),见 preparePage。
   */
  private async afterLaunch(sp: Space, context: BrowserContext, headless: boolean, defaults: UaDefaults | null, uaByFlag: boolean): Promise<void> {
    sp.chromiumPid = await within(this.readChromiumPid(context), LAUNCH_PROBE_TIMEOUT_MS, null);
    sp.uaOverride = headless ? this.uaOverrideFor(context, defaults, uaByFlag) : null;
    // window.open 弹出的页、人手动开的页也要做;openPage 自己会等做完
    context.on('page', (page) => { void this.preparePage(sp, page); });
    await Promise.all(context.pages().map((p) => this.preparePage(sp, p)));
  }

  /** 无头时每个页面要补的 UA / Client Hints;读不到真实版本返回 null(不覆盖) */
  private uaOverrideFor(context: BrowserContext, defaults: UaDefaults | null, uaByFlag: boolean): UaOverride | null {
    const real = context.browser()?.version() ?? null;
    const token = uaVersionToken(UA_VERSION_OVERRIDE, real);
    if (!real || !token) return null;
    if (uaByFlag && !UA_VERSION_OVERRIDE && majorOf(bundledChromiumVersion()) !== majorOf(real)) {
      console.warn(`[BrowserManager] patchright 记录的内核版本和实际启动的(${real})对不上,页面 UA 以实际为准`);
    }
    return {
      userAgent: platformUserAgent(process.platform, token),
      userAgentMetadata: headfulMetadata(defaults, real, UA_VERSION_OVERRIDE),
    };
  }

  /**
   * 挂了代理、还没查过出口(或换了代理)时:经浏览器自己查一次出口 IP 和时区,记进身份。
   * 返回 true = 时区和这次启动用的不一样,要按新身份重启一次(只在第一次 / 换代理后发生)。
   * 查不到不影响启动,只是时区不跟出口,打一条日志。
   */
  private async adoptProxyGeo(sp: Space, context: BrowserContext, identity: Identity): Promise<boolean> {
    if (!needsGeo(identity) || !identity.proxy) return false;
    // 查不到的(代理挡了查询接口等)隔一阵再试,别让每次启动(含空闲回收后重开)都白等最多 20 秒
    const key = `${sp.userDataDir}\n${identity.proxy}`;
    if ((this.geoFailedAt.get(key) ?? 0) > Date.now() - GEO_RETRY_MS) return false;
    const geo = await lookupGeo(context);
    if (!geo) {
      this.geoFailedAt.set(key, Date.now());
      console.warn(`[BrowserManager] space '${sp.name}' 经代理 ${maskProxy(identity.proxy)} 查不到出口时区,时区先跟系统(6 小时后再查)`);
      return false;
    }
    const next: Identity = { ...identity, geo: { ...geo, proxy: identity.proxy, at: Date.now() } };
    saveIdentity(sp.userDataDir, next);
    return effectiveTimezone(next) !== effectiveTimezone(identity);
  }

  /** 当前会话所在工作区挂没挂代理(按这次启动用的身份;还没启动按磁盘上的,读不了按挂了算 —— 宁可多拒) */
  public currentSpaceProxied(): boolean {
    const sp = this.spaceFor(currentSessionId());
    if (sp.identity) return !!sp.identity.proxy;
    try { return !!loadIdentity(sp.userDataDir, sp.name === DEFAULT_SPACE).proxy; } catch { return true; }
  }

  /** 当前会话所在工作区的拟人开关;null = 身份里没设,跟环境变量 */
  public humanizeForCurrentSession(): boolean | null {
    return this.spaceFor(currentSessionId()).identity?.humanize ?? null;
  }

  private async readChromiumPid(context: BrowserContext): Promise<number | null> {
    const browser = context.browser();
    if (!browser) return null;
    const s = await browser.newBrowserCDPSession();
    try {
      const info = await s.send('SystemInfo.getProcessInfo');
      const pid = info.processInfo.find((p) => p.type === 'browser')?.id;
      return typeof pid === 'number' && pid > 0 ? pid : null;
    } finally {
      await s.detach().catch(() => { /* 浏览器可能已经没了 */ });
    }
  }

  /**
   * 读浏览器原生的 Client Hints。navigator.userAgentData 只在安全上下文里有,启动自带的 about:blank 不是
   * (新无头实测读到 null —— 以前组出来的 platformVersion 一直是空的),所以临时起一个回环小页面
   * (127.0.0.1 算安全上下文),开个标签页读完就关。只在某个内核版本第一次启动时做(结果缓存,见 user-agent.ts),
   * 在装路由之前做(工位白名单会拦这个地址)。读不到返回 null。
   */
  private async readUaDefaults(context: BrowserContext): Promise<UaDefaults | null> {
    const srv = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>ua</title>'); });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const page = await context.newPage();
    try {
      if (!addr || typeof addr === 'string') return null;
      await page.goto(`http://127.0.0.1:${addr.port}/`, { timeout: UA_PROBE_TIMEOUT_MS });
      const s = await context.newCDPSession(page);
      const r = await within(s.send('Runtime.evaluate', { expression: READ_UA_DEFAULTS_SRC, awaitPromise: true, returnByValue: true }), UA_PROBE_TIMEOUT_MS, null);
      if (!r) return null;
      const v: unknown = r.result.value;
      return v && typeof v === 'object' ? (v as UaDefaults) : null;
    } finally {
      await page.close().catch(() => { /* 浏览器可能已经没了 */ });
      srv.close();
    }
  }

  /**
   * 给一个页面做准备(幂等,每页只做一次),用一条不 detach 的 CDP 会话(覆盖跟着会话走,页面关闭时会话自动结束):
   *   - console 捕获脚本:Page.addScriptToEvaluateOnNewDocument(要先 Page.enable,否则不执行)。只作用于这个页面
   *     及同进程的 iframe;跨站 iframe(独立进程)不受影响。不用 context.addInitScript:patchright 1.63 下它会让
   *     跨站 iframe 加载失败(chrome-error,2026-10-17 实测,Turnstile / 支付组件都是跨站 iframe)。
   *     window.open 弹出页的第一个文档来不及装,之后的导航都有。
   *   - 无头的 UA / Client Hints 覆盖(sp.uaOverride)。
   */
  private preparePage(sp: Space, page: Page): Promise<void> {
    if (page.isClosed()) return Promise.resolve();
    const done = sp.prepared.get(page);
    if (done) return done;
    const ov = sp.uaOverride;
    const run = (async () => {
      const s = await page.context().newCDPSession(page);
      await s.send('Page.enable');
      if (consoleCaptureEnabled()) {
        const evt = newConsoleEvent();
        await s.send('Page.addScriptToEvaluateOnNewDocument', { source: mainWorldSrc(evt) });
        this.consoleEvents.set(page, evt);
      }
      if (ov) await s.send('Emulation.setUserAgentOverride', { userAgent: ov.userAgent, userAgentMetadata: ov.userAgentMetadata });
    })();
    const p = within(run.catch(() => { /* 页面可能刚被关掉 */ }), LAUNCH_PROBE_TIMEOUT_MS, undefined);
    sp.prepared.set(page, p);
    return p;
  }

  // ============================================================
  // 按需弹窗:平时无头,要人工处理时同一个工作区原地换成有窗口的,处理完再换回去。
  //
  // 换形态 = 关掉这个工作区的浏览器、用**同一个 userDataDir** 按新形态重开,
  // 所以 profile 里的登录态 / localStorage 自然带过去;会话 cookie(没有过期时间、不落盘的那种)
  // 关浏览器会丢,先取出来、重开后补回去。各会话的标签页记下网址,重开后按原顺序打开、焦点不变。
  // 带不过去的:sessionStorage、表单里没提交的输入、页面内存里的 JS 状态 —— 所以要在
  // **把页面导航到需要人工那一步之后、开始填之前**弹窗(wait_for_human 一进来就弹正是这个时机)。
  // ============================================================

  /** 当前会话所在工作区换成有窗口的(已经是就什么都不做) */
  public async ensureHeaded(): Promise<ModeSwitchResult> {
    return this.switchMode(this.spaceFor(currentSessionId()), true);
  }

  /** 当前会话所在工作区换回无头(已经是就什么都不做);人工处理完收窗口用 */
  public async ensureHeadless(): Promise<ModeSwitchResult> {
    return this.switchMode(this.spaceFor(currentSessionId()), false);
  }

  private async switchMode(sp: Space, headed: boolean): Promise<ModeSwitchResult> {
    // 正在启动 / 正在被别的调用换形态:等它落定再判断,不并发重开同一个 profile(会抢 SingletonLock)
    while (sp.launching) await sp.launching.catch(() => { /* 启动失败也往下走,由下面重开 */ });
    // 指纹环境一直是有窗口的(无头会改掉指纹),不换形态
    if (sp.fingerprint) return { headed: true, switched: false, restored: [] };
    if (sp.headed === headed) return { headed, switched: false, restored: [] };
    if (headed) {
      const why = noDisplayReason();
      if (why) return { headed: false, switched: false, restored: [], reason: why };
    }
    // 还没开浏览器(刚启动 / 被空闲回收了):只改形态,下次用到按新形态开,不用关什么
    if (!sp.context) {
      sp.headed = headed;
      return { headed, switched: true, restored: [] };
    }
    return this.restartInPlace(sp, headed, headed ? '弹出窗口' : '收起窗口', headed ? '要人工处理,换成有窗口的' : '人工处理完,收起窗口换回无头');
  }

  /**
   * 关掉正开着的浏览器、按目标形态和当前身份(identity.json)原地重开:换形态、换代理都走这里。
   * 会话 cookie 和各会话的标签页带过去(doSwitchMode)。action 给报错用,why 给日志用。
   */
  private restartInPlace(sp: Space, headed: boolean, action: string, why: string, markSessions = false): Promise<ModeSwitchResult> {
    // 别的调用正在用这个浏览器(另一个窗口在跑 navigate / 批量抓取…):关掉它等于把别人的活掐断。
    // 宁可明确拒绝,让 AI 等那边跑完再来。inflight 里含调用方自己这一次,先减掉。
    const self = this.callSpace.getStore() === sp ? 1 : 0;
    const others = sp.inflight - self;
    if (others > 0) {
      throw new Error(
        `工作区 '${sp.name}' 还有 ${others} 个别的调用正在用浏览器,现在${action}会打断它们。`
        + '等那些调用结束后再试;或用 space_new 开一个单独的工作区。');
    }
    // 整个重开过程挂在 launching 上:这期间进来的 getPage / launchSpace 都等它,
    // 不会有人趁浏览器关着另起一个,也不会被空闲回收、makeRoomFor 挑中
    // 恢复流程整个跑在 restoreScope 里;sp.restoring 让外面的调用等到标签页全部开回来
    const run = this.restoreScope.run(sp, () => this.doSwitchMode(sp, headed, why, markSessions));
    const restoring = run.finally(() => { if (sp.restoring === restoring) sp.restoring = null; });
    restoring.catch(() => { /* 错误由 run 交给调用方 */ });
    sp.restoring = restoring;
    const launching = run.then(() => {
      if (!sp.context) throw new Error(`space '${sp.name}' 换形态后浏览器没起来`);
      return sp.context;
    }).finally(() => { if (sp.launching === launching) sp.launching = null; });
    launching.catch(() => { /* 错误由 run 交给调用方;这里只防未处理拒绝 */ });
    sp.launching = launching;
    return run;
  }

  /**
   * markSessions:不是这些会话自己要求的重启(老化回收),给有标签页的会话打「被清掉过」标记,
   * 下一次结果带 recycled: true —— 页面重载了,sessionStorage、没提交的输入、intercept_requests / set_viewport 这类按页设置都没了。
   */
  private async doSwitchMode(sp: Space, headed: boolean, why: string, markSessions = false): Promise<ModeSwitchResult> {
    const old = sp.context!;
    // 1. 记下每个会话的标签页和焦点
    const memos: TabMemo[] = [];
    for (const [sessionId, st] of sp.sessions) {
      this.pruneClosed(st);
      const urls = st.pages.filter((p) => !p.isClosed()).map((p) => p.url());
      if (urls.length) memos.push({ sessionId, urls, activeIndex: st.activeIndex });
    }
    // 先打标记:重开失败时这些会话的页也已经没了,同样要让它们知道
    if (markSessions) for (const m of memos) this.recycled.mark(m.sessionId);
    // 2. 会话 cookie 不落盘,关浏览器就没了 —— 先取出来(持久 cookie 也一并取,补回去无害)
    let cookies: Cookie[] = [];
    try { cookies = await old.cookies(); } catch { /* 取不到就只靠 profile */ }

    // 3. 关掉、按新形态重开(同一个 userDataDir)
    await this.shutSpaceBrowser(sp, why, true);
    sp.headed = headed;
    let reason: string | undefined;
    try {
      await this.relaunch(sp);
    } catch (e) {
      // 有窗口的起不来(例如完整版 Chromium 没装):退回无头,别让工作区直接没了浏览器
      if (!headed) throw e;
      const msg = e instanceof Error ? (e.message.split('\n')[0] ?? e.message) : String(e);
      reason = `有窗口的浏览器启动失败,已退回无头:${msg}`;
      console.error(`[BrowserManager] space '${sp.name}' ${reason}`);
      sp.headed = false;
      await this.relaunch(sp);
    }
    const ctx = sp.context!;
    if (cookies.length) {
      try { await ctx.addCookies(cookies); } catch (e) {
        console.error(`[BrowserManager] space '${sp.name}' 补回 cookie 失败:${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // 4. 各会话按原顺序重开标签页、恢复焦点
    const restored: string[] = [];
    const failed: string[] = [];
    let adopt = true;   // 第一张页接管 launchPersistentContext 自带的空白页,不多留一个游离标签
    for (const m of memos) {
      const st = sp.sessions.get(m.sessionId);
      if (!st) continue;   // 换形态期间这个会话已经下线
      for (const url of m.urls) {
        const page = await this.openPage(sp, m.sessionId, st, adopt);
        adopt = false;
        if (!url || url === 'about:blank') continue;
        try {
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: RESTORE_NAV_TIMEOUT_MS });
          restored.push(url);
        } catch {
          failed.push(url);
        }
      }
      st.activeIndex = Math.min(m.activeIndex, Math.max(0, st.pages.length - 1));
    }
    if (failed.length) {
      const note = `有 ${failed.length} 个标签页没能重新打开:${failed.join(' , ')}`;
      reason = reason ? `${reason};${note}` : note;
    }
    return { headed: sp.headed, switched: sp.headed === headed, restored, ...(reason ? { reason } : {}) };
  }

  /** 关掉后立刻用同一个 profile 重开;Chromium 退出后 profile 锁偶尔晚一拍释放,失败等一下再试一次 */
  private async relaunch(sp: Space): Promise<void> {
    try {
      await this.doLaunchSpace(sp);
    } catch {
      await new Promise((r) => setTimeout(r, 1500));
      await this.doLaunchSpace(sp);
    }
  }

  /** 找出某个 page 属于哪个会话(console/network 事件回流时用) */
  private ownerOfPage(sp: Space, page: Page): SessionState | undefined {
    for (const st of sp.sessions.values()) {
      if (st.pages.includes(page)) return st;
    }
    return undefined;
  }

  /**
   * 为会话开一个新标签页。
   * 首个会话优先接管 launchPersistentContext 自带的空白页(以及无主的孤儿页),
   * 否则每次启动都会多出一个没人用的游离标签页。
   */
  private async openPage(sp: Space, sessionId: string, st: SessionState, adoptOrphan: boolean): Promise<Page> {
    const context = await this.launchSpace(sp);
    // 「找无主页 / 新开 → 记到本会话」在同一个工作区里排队做:
    // 不排队时 A 会话 newPage() 还没返回、页还没记到 A 名下,B 会话的「接管无主页」就会把它认领走,两个会话共用一张页
    const pick = async (): Promise<Page> => {
      let page: Page | undefined;
      if (adoptOrphan) {
        const owned = new Set<Page>();
        for (const s of sp.sessions.values()) {
          for (const p of s.pages) owned.add(p);
        }
        page = context.pages().find((p) => !p.isClosed() && !owned.has(p));
      }
      if (!page) page = await context.newPage();
      st.pages.push(page);
      st.activeIndex = st.pages.length - 1;
      return page;
    };
    const run = sp.pageChain.then(pick);
    sp.pageChain = run.then(() => undefined, () => undefined);
    const page = await run;
    this.setupPageListeners(sp, sessionId, page);
    // 先把页面准备做完再交出去,否则第一次导航没有 console 捕获、无头时带的还是 HeadlessChrome
    await this.preparePage(sp, page);
    // 本会话若开着屏蔽规则,新标签页要补挂 —— 原来挂 context 时新页自动生效,语义要保持一致
    if (st.blockRoute) {
      await page.route('**/*', st.blockRoute).catch(() => { /* 页面可能刚被关掉 */ });
    }
    return page;
  }

  public async getContext(): Promise<BrowserContext> {
    return this.launchSpace(this.spaceFor(currentSessionId()));
  }

  /** 返回当前会话所在 space 的 chromium 进程 PID（无活跃浏览器则 null）— stdio 退出钩子用 */
  public getChromiumPid(): number | null {
    return this.spaceFor(currentSessionId()).chromiumPid;
  }

  /**
   * 同步杀掉所有 space 的 chromium **进程树** — 用于 process.on('exit') / 超时兜底,无 await。
   *
   * 原来这里是 `process.kill(pid, 'SIGKILL')`,只干掉浏览器主进程一个。chromium 会 fork 出
   * renderer / GPU / network / zygote 一大串子进程,主进程被硬杀后它们不保证跟着走 ——
   * 活下来的孤儿仍然握着 userDataDir 的 profile 锁,下次启动直接失败。这个钩子存在的
   * 全部意义就是「别留孤儿」,只杀一个进程等于没做干净。
   * 现在统一交给 portkill 的跨平台实现(Windows: taskkill /F /T;POSIX: 杀进程组),
   * 三平台语义一致。幂等:pid 先置空再杀,重复调用不会重复发信号,也永远不抛异常。
   */
  public killChromiumSync(): void {
    this.core?.stopSync();
    for (const sp of this.spaces.values()) {
      const pid = sp.chromiumPid;
      sp.chromiumPid = null;
      if (!pid) continue;
      killProcessTreeSync(pid);
    }
  }

  /** 当前会话的活跃标签页;没有(或已关闭)则在其 space 里懒建一个 */
  public async getPage(): Promise<Page> {
    const sessionId = currentSessionId();
    const sp = this.spaceFor(sessionId);
    await this.launchSpace(sp);
    const st = this.sessionState(sp, sessionId);
    this.pruneClosed(st);
    const page = st.pages[st.activeIndex];
    if (page && !page.isClosed()) return page;
    return this.openPage(sp, sessionId, st, true);
  }

  private setupPageListeners(sp: Space, sessionId: string, page: Page): void {
    if (sp.listenedPages.has(page)) return;
    sp.listenedPages.add(page);

    // 事件回调不在 ALS 上下文里,会话归属靠闭包捕获的 sessionId,
    // 且每次都重新 get —— 会话被回收后事件自然丢弃,不会写进已释放的缓冲。
    page.on('console', (msg) => {
      const st = sp.sessions.get(sessionId);
      if (!st) return;
      const type = msg.type() as ConsoleLogEntry['type'];
      st.consoleLogs.push({ type, text: msg.text(), timestamp: Date.now() });
      if (st.consoleLogs.length > 2000) {
        st.consoleLogs = st.consoleLogs.slice(-1000);
      }
    });

    page.on('response', (response) => {
      const st = sp.sessions.get(sessionId);
      if (!st) return;
      const request = response.request();
      st.networkRequests.push({
        url: request.url(),
        method: request.method(),
        status: response.status(),
        resourceType: request.resourceType(),
        timestamp: Date.now()
      });
      if (st.networkRequests.length > 500) {
        st.networkRequests = st.networkRequests.slice(-250);
      }
    });

    // 按下标补偿:移除活跃页**之前**的标签会让后面整体左移,activeIndex 必须跟着减 1,
    // 否则焦点会静默漂到隔壁页(页面被站点自身 window.close() 关闭时同样会走到这里)。
    const drop = (): void => {
      const st = sp.sessions.get(sessionId);
      if (!st) return;
      const i = st.pages.indexOf(page);
      if (i < 0) return;
      st.pages.splice(i, 1);
      if (i < st.activeIndex) st.activeIndex--;
      if (st.activeIndex >= st.pages.length) {
        st.activeIndex = Math.max(0, st.pages.length - 1);
      }
    };
    page.on('close', drop);
    page.on('crash', () => {
      console.error(`[BrowserManager] space '${sp.name}' 会话 ${sessionId} 页面崩溃，将在下次请求时重建`);
      const st = sp.sessions.get(sessionId);
      // 崩的是会话正在用的页:下次调用拿到的是新开的空白页,要让调用方知道
      if (st && st.pages[st.activeIndex] === page) this.recycled.mark(sessionId);
      drop();
      // 崩溃的页并不会自己关:不关的话它还挂在 context 里,下次 openPage 的「接管无主页」会把这具尸体捡回来,
      // 之后每个操作都失败。关掉它,下次请求就开一张干净的新页。
      // 有头时它若是最后一张页,先补哨兵页,否则关它 = 整个浏览器退出
      void this.keepAlive(sp, [page])
        .then(() => page.close())
        .catch(() => { /* 可能已随浏览器一起没了 */ });
    });

    // window.open 弹出的新页归属**开它的那个会话**,否则会变成孤儿页被别的会话认领
    page.on('popup', (popup) => {
      const st = sp.sessions.get(sessionId);
      if (!st) return;
      st.pages.push(popup);
      this.setupPageListeners(sp, sessionId, popup);
      if (st.blockRoute) {
        void popup.route('**/*', st.blockRoute).catch(() => { /* noop */ });
      }
    });
  }

  public getConsoleLogs(): ConsoleLogEntry[] {
    const st = this.peekSession();
    return st ? [...st.consoleLogs] : [];
  }

  /**
   * 把页面里攒着的 console 日志取回本会话缓冲。
   *
   * 主世界的 console 捕获把日志攒在页面闭包里;这里从**隔离世界**派发随机名字的事件取走(事件跨世界共享,
   * 字符串 detail 能跨世界传)。详见 src/inject.ts。
   *
   * 取走即删除,重复调用不会重复上报。只扫本会话自己的页面,不会串台。
   * 单页失败(已关闭/跨域限制)只跳过该页,不影响其它页 —— 读日志失败绝不该让工具失败。
   */
  public async drainPageLogs(): Promise<void> {
    const sessionId = currentSessionId();
    const sp = this.spaceFor(sessionId);
    const st = sp.sessions.get(sessionId);
    if (!st) return;
    this.pruneClosed(st);
    for (const p of st.pages) {
      if (p.isClosed()) continue;
      const evt = this.consoleEvents.get(p);
      if (!evt) continue;
      try {
        // 应答页面能伪造(抢先拦下我们的监听再自己回):条数、长度、类型都按我们的上限收
        const rows: unknown = await p.evaluate(drainSrc(evt));
        if (!Array.isArray(rows) || rows.length === 0) continue;
        for (const r of rows.slice(0, 500)) {
          const row = (r && typeof r === 'object' ? r : {}) as { type?: unknown; text?: unknown };
          st.consoleLogs.push({
            type: CONSOLE_TYPES.has(String(row.type)) ? (row.type as ConsoleLogEntry['type']) : 'log',
            text: String(row.text ?? '').slice(0, 5000),
            timestamp: Date.now(),
          });
        }
        if (st.consoleLogs.length > 2000) st.consoleLogs = st.consoleLogs.slice(-1000);
      } catch { /* 该页读不到就跳过 */ }
    }
  }

  public clearConsoleLogs(): void {
    const st = this.peekSession();
    if (st) st.consoleLogs = [];
  }

  public getNetworkRequests(): NetworkRequestEntry[] {
    const st = this.peekSession();
    return st ? [...st.networkRequests] : [];
  }

  public clearNetworkRequests(): void {
    const st = this.peekSession();
    if (st) st.networkRequests = [];
  }

  /** 当前会话所在工作区现在是不是有窗口 */
  public isHeaded(): boolean {
    return this.spaceFor(currentSessionId()).headed;
  }

  /** 把某个页面设为当前会话的活跃页(不属于本会话则先纳入本会话) */
  public setActivePage(page: Page): void {
    const sessionId = currentSessionId();
    const sp = this.spaceFor(sessionId);
    const st = this.sessionState(sp, sessionId);
    const i = st.pages.indexOf(page);
    if (i >= 0) {
      st.activeIndex = i;
      return;
    }
    st.pages.push(page);
    st.activeIndex = st.pages.length - 1;
    this.setupPageListeners(sp, sessionId, page);
    if (st.blockRoute) {
      void page.route('**/*', st.blockRoute).catch(() => { /* noop */ });
    }
  }

  /**
   * 设置(或清除)当前会话的请求屏蔽规则 —— set_block_rules 的落地点。
   * 挂在**本会话自己的每张标签页**上而不是 context 上:多会话共享同一个 default space 的
   * context,挂 context 会让 A 会话的屏蔽规则连带作用到 B 会话的所有标签页
   * (B 的 take_screenshot 会拿到缺图页面),与「多会话互不干扰」的总目标冲突。
   * 本会话之后新开的标签页在 openPage/popup 里自动补挂,行为与原来的 context.route 一致。
   */
  public async setBlockRoute(handler: ((route: Route) => void) | null): Promise<void> {
    const sessionId = currentSessionId();
    const sp = this.spaceFor(sessionId);
    await this.launchSpace(sp);
    const st = this.sessionState(sp, sessionId);
    this.pruneClosed(st);
    const prev = st.blockRoute;
    if (prev) {
      for (const p of st.pages) {
        if (!p.isClosed()) await p.unroute('**/*', prev).catch(() => { /* noop */ });
      }
    }
    st.blockRoute = handler;
    if (handler) {
      for (const p of st.pages) {
        if (!p.isClosed()) await p.route('**/*', handler).catch(() => { /* noop */ });
      }
    }
  }

  // ============================================================
  // 多标签页(收敛到当前会话自己的标签页,不再枚举整个 context)
  // ============================================================

  /** 当前会话的标签页列表(保证至少有一个) */
  public async getSessionPages(): Promise<Page[]> {
    await this.getPage();
    const sessionId = currentSessionId();
    const st = this.sessionState(this.spaceFor(sessionId), sessionId);
    this.pruneClosed(st);
    return [...st.pages];
  }

  /** 当前会话活跃标签页的下标 */
  public getActiveTabIndex(): number {
    const st = this.peekSession();
    return st ? st.activeIndex : 0;
  }

  /** 给当前会话开一个新标签页并设为活跃 */
  public async openTab(): Promise<{ page: Page; index: number }> {
    const sessionId = currentSessionId();
    const sp = this.spaceFor(sessionId);
    await this.launchSpace(sp);
    const st = this.sessionState(sp, sessionId);
    this.pruneClosed(st);
    // 会话还没有任何标签页时允许接管自带空白页,避免留下游离标签
    const page = await this.openPage(sp, sessionId, st, st.pages.length === 0);
    return { page, index: st.activeIndex };
  }

  /**
   * 批量任务用的临时标签页:挂上本会话的屏蔽规则(openPage 负责),但不抢焦点 ——
   * 用户 / AI 当前看的那页保持不变。用完直接 page.close(),close 事件会把它从会话里摘掉。
   */
  public async openWorkerTab(): Promise<Page> {
    const sessionId = currentSessionId();
    const sp = this.spaceFor(sessionId);
    await this.launchSpace(sp);
    const st = this.sessionState(sp, sessionId);
    this.pruneClosed(st);
    const keep = st.activeIndex;
    const page = await this.openPage(sp, sessionId, st, false);
    st.activeIndex = keep;
    return page;
  }

  /** 切换当前会话的活跃标签页 */
  public async activateTab(index: number): Promise<Page> {
    const pages = await this.getSessionPages();
    if (index < 0 || index >= pages.length) {
      throw new Error(`Tab index ${index} out of range (0-${pages.length - 1})`);
    }
    const sessionId = currentSessionId();
    const st = this.sessionState(this.spaceFor(sessionId), sessionId);
    st.activeIndex = index;
    return pages[index]!;
  }

  /** 关闭当前会话的某个标签页,返回剩余数量 */
  public async closeTabAt(index: number): Promise<number> {
    const pages = await this.getSessionPages();
    if (index < 0 || index >= pages.length) {
      throw new Error(`Tab index ${index} out of range (0-${pages.length - 1})`);
    }
    if (pages.length <= 1) {
      throw new Error('Cannot close the last tab');
    }
    const sessionId = currentSessionId();
    const st = this.sessionState(this.spaceFor(sessionId), sessionId);
    // 先记住活跃页**对象**:关掉它之前的标签后下标会左移,只有按对象身份才能把焦点钉住
    const active = st.pages[st.activeIndex];
    await pages[index]!.close();
    this.pruneClosed(st);   // page.on('close') 里的 drop 可能已经摘过,pruneClosed 幂等
    const j = active && !active.isClosed() ? st.pages.indexOf(active) : -1;
    // 关的就是活跃页时才顺延焦点(同位置或最后一个);关别的页则焦点不动
    st.activeIndex = j >= 0 ? j : Math.min(index, Math.max(0, st.pages.length - 1));
    return st.pages.length;
  }

  // ============================================================
  // 会话生命周期
  // ============================================================

  /**
   * 回收一个会话:关闭它的全部标签页、清空缓冲、丢弃 space 映射。
   * 故意**不关 context** —— 最后一个会话退出后保留浏览器进程,下次连上秒开(热启动)。
   */
  public async closeSession(sessionId: string): Promise<void> {
    this.recycled.forget(sessionId);
    for (const sp of this.spaces.values()) {
      const st = sp.sessions.get(sessionId);
      if (!st) continue;
      sp.sessions.delete(sessionId);
      // 有头时这些若是浏览器里最后的页,先补一张无主空白页(哨兵),否则关完 Chrome 直接退出,
      // 同工作区别的会话、人开着的窗口全没了。哨兵无主,下一个会话 getPage 时会被「接管无主页」认领,不会越积越多。
      await this.keepAlive(sp, st.pages);
      for (const page of st.pages) {
        try {
          if (!page.isClosed()) await page.close();
        } catch { /* 页面可能已随浏览器一起消失 */ }
      }
      st.pages = [];
      st.consoleLogs = [];
      st.networkRequests = [];
      st.blockRoute = null;
    }
    this.sessionSpace.delete(sessionId);
    // 立墓碑:在途工具调用晚于本次回收到达时,不许再把会话状态建回来(见 retired 注释)
    this.retired.add(sessionId);
    while (this.retired.size > BrowserManager.RETIRED_MAX) {
      const oldest = this.retired.values().next().value;
      if (oldest === undefined) break;
      this.retired.delete(oldest);
    }
  }

  /**
   * 哨兵页:有头工作区要关掉 closing 这些页、而关完浏览器里一张活页都不剩时,先开一张无主的 about:blank。
   * 无头不需要(无头 Chromium 没有窗口,关最后一页不会退出),不开,免得改变无头的行为。
   */
  private async keepAlive(sp: Space, closing: readonly Page[]): Promise<void> {
    const ctx = sp.context;
    if (!ctx || !sp.headed) return;
    if (!needsSentinel(ctx.pages(), closing)) return;
    try {
      await ctx.newPage();
    } catch (e) {
      console.error(`[BrowserManager] space '${sp.name}' 开哨兵页失败:${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ============================================================
  // 管理接口用(/livez、/admin/*):只读快照、重启、「被清掉过」标记。这些方法**绝不**拉起浏览器。
  // ============================================================

  /**
   * 下一次工具结果要不要带 recycled: true(取一次就清)。
   * 会话的标签页被空闲回收 / 浏览器崩溃 / 管理员重启清掉过时为 true。
   */
  public consumeRecycled(sessionId: string): boolean {
    return this.recycled.consume(sessionId);
  }

  /**
   * 关掉某个工作区的浏览器(不删工作区;下次调用自动按服务默认形态重开)。
   * 浏览器卡死、close 10 秒没回来时按 pid 直接收整棵进程树。返回关之前它是不是开着的。
   */
  public async restartSpace(name: string): Promise<{ restarted: boolean }> {
    const sp = this.spaces.get(name.trim());
    if (!sp) throw new Error(`space '${name.trim()}' 不存在`);
    while (sp.launching) await sp.launching.catch(() => { /* 启动失败也往下走 */ });
    if (!sp.context) return { restarted: false };
    const pid = sp.chromiumPid;
    const closed = await within(this.shutSpaceBrowser(sp, '被管理员重启').then(() => true), 10_000, false);
    if (!closed && pid) killProcessTreeSync(pid);
    return { restarted: true };
  }

  /** 当前开着的有头浏览器(切分辨率后调整窗口用);不拉起 */
  public headedContexts(): BrowserContext[] {
    return [...this.spaces.values()].flatMap((sp) => (sp.context && sp.headed ? [sp.context] : []));
  }

  /**
   * 不拉起浏览器的存活判断。不给工作区名 = 当前会话所在的工作区;给了名字但没有这个工作区 = false。
   * (/health 要「死了就拉起」的语义,仍用 getContext;/livez、/admin/state 用这个。)
   */
  public isAlive(space?: string): boolean {
    if (space !== undefined) return this.spaces.get(space)?.context != null;
    return this.isSpaceAlive(this.spaceFor(currentSessionId()));
  }

  /** 全量只读快照:各工作区形态、存活、pid、在途调用、最近使用时间、各会话标签页。不拉起、不改 lastUsed */
  public async snapshotState(): Promise<BrowserStateSnapshot> {
    const spaces = await Promise.all([...this.spaces.values()].map(async (sp): Promise<SpaceSnapshot> => {
      const sessions = await Promise.all([...sp.sessions].map(async ([id, st]): Promise<SessionSnapshot> => {
        const live = sp.context ? st.pages.filter((p) => !p.isClosed()) : [];
        const active = st.pages[st.activeIndex];
        const tabs = await Promise.all(live.map(async (p, index): Promise<TabSnapshot> => ({
          index,
          url: p.url(),
          title: await within(p.title(), TITLE_TIMEOUT_MS, ''),
          active: p === active,
        })));
        return { id, tabs };
      }));
      return {
        name: sp.name,
        headed: sp.headed,
        alive: sp.context !== null,
        chromiumPid: sp.chromiumPid,
        inflight: sp.inflight,
        lastUsed: sp.lastUsed,
        sessions,
      };
    }));
    return { spaces };
  }

  /**
   * 管理员看一眼:截工作区里当前活动的那一页(PNG)。浏览器没开着返回 null,不拉起、不改 lastUsed。
   * 活动页 = 最后一个会话的活动标签页;没有会话归属时取 context 里最后一页。
   */
  public async screenshotActive(space = DEFAULT_SPACE): Promise<Buffer | null> {
    const sp = this.spaces.get(space);
    if (!sp?.context) return null;
    const owned = [...sp.sessions.values()].map((st) => st.pages[st.activeIndex]).filter((p): p is Page => p !== undefined && !p.isClosed());
    const page = owned[owned.length - 1] ?? sp.context.pages().filter((p) => !p.isClosed()).pop();
    if (!page) return null;
    return page.screenshot({ type: 'png', timeout: 10_000 });
  }

  /** 资源指标:各工作区 Chromium 进程树常驻内存(列不出进程时报 null)+ 本进程内存 */
  public async metrics(): Promise<{ node: NodeJS.MemoryUsage; spaces: Array<{ name: string; alive: boolean; chromiumPid: number | null; rssBytes: number | null; processes: number | null }> }> {
    const all = [...this.spaces.values()];
    const trees = await treesMemory(all.flatMap((sp) => (sp.chromiumPid ? [sp.chromiumPid] : [])));
    const spaces = all.map((sp) => {
      const tree = sp.chromiumPid ? trees.get(sp.chromiumPid) : null;
      return { name: sp.name, alive: sp.context !== null, chromiumPid: sp.chromiumPid, rssBytes: tree?.rss ?? null, processes: tree?.count ?? null };
    });
    return { node: process.memoryUsage(), spaces };
  }

  /** 当前存活的会话数(跨所有 space 去重) */
  public countSessions(): number {
    const ids = new Set<string>();
    for (const sp of this.spaces.values()) {
      for (const id of sp.sessions.keys()) ids.add(id);
    }
    return ids.size;
  }

  // ============================================================
  // Task Spaces 管理(只影响调用方会话)
  // ============================================================

  /** 当前会话所处的 space 名 */
  public getActiveSpace(): string {
    return this.spaceNameFor(currentSessionId());
  }

  /** 列出所有 space 及状态(active/url 按**调用方会话**的视角给) */
  public listSpaces(): { name: string; active: boolean; alive: boolean; headed: boolean; url: string | null; fingerprint?: true }[] {
    const sessionId = currentSessionId();
    const activeName = this.spaceNameFor(sessionId);
    return [...this.spaces.values()].map((sp) => {
      const st = sp.sessions.get(sessionId);
      const page = st?.pages[st.activeIndex];
      return {
        name: sp.name,
        active: sp.name === activeName,
        alive: this.isSpaceAlive(sp),
        headed: sp.headed,
        url: page && !page.isClosed() ? page.url() : null,
        ...(sp.fingerprint ? { fingerprint: true as const } : {}),
      };
    });
  }

  /**
   * 计算某个 space 的独立 userDataDir。
   *
   * 必须**从属于本服务自己的 userDataDir**,而不是它的父目录:
   * 有头(3213)与无头(3215)的默认 profile 是 storage/ 下的**同级**目录
   * (user_data_headed / user_data),父目录都是 storage/。若按 dirname(userDataDir)/spaces/<name>
   * 算,两个服务用同名 space(例如都 space_new('job1'))就会落到同一个 profile 目录,
   * 两个 Chromium 抢同一把 SingletonLock —— 与默认 profile 撞车是同一类上线阻断级 bug,只是换了入口。
   *
   * 取 <userDataDir>-spaces/<name>:天然带上本服务 profile 的目录名,
   * 有头 → storage/user_data_headed-spaces/job1,无头 → storage/user_data-spaces/job1,永不相交。
   * 显式设了 USER_DATA_DIR 的部署同理(每个 USER_DATA_DIR 各带一棵 space 树)。
   * 全程走 path 模块拼接,不硬编码分隔符,Windows / macOS / Linux 一致。
   */
  private spaceDirFor(name: string): string {
    const base = path.resolve(this.config.userDataDir);
    return path.join(path.dirname(base), `${path.basename(base)}-spaces`, name);
  }

  /**
   * 新建并切换到一个 space(隔离的 userDataDir → 独立 cookie/登录态)。
   * 已存在同名 space 则直接切过去,不重复创建。切换只作用于调用方会话。
   * headed:这个工作区要不要可见窗口(新建时直接按它开;已存在且形态不同则原地换)。
   * 不给就按服务默认(通常无头;要人工时 wait_for_human 会自动弹窗)。
   * identity:改这个工作区的身份(代理 / 拟人),记进 identity.json,以后每次启动都用;
   * 代理变了而浏览器正开着 → 关掉按新代理重开(登录态在 profile 里,不丢)。
   */
  public async createSpace(
    name: string, headed?: boolean, identity: { proxy?: string; humanize?: boolean } = {}, fingerprint?: boolean,
  ): Promise<{ name: string; created: boolean; headed: boolean; reason?: string; proxy: string | null; humanize: boolean | null; restarted?: boolean; fingerprint?: true }> {
    const clean = name.trim();
    if (!clean) throw new Error('space 名不能为空');
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(clean)) {
      throw new Error('space 名仅允许字母/数字/下划线/连字符,长度 1-40');
    }
    // 经工具挂代理有限制(被网页诱导的 AI 一次调用就能把工作区永久挂到攻击者的代理上,明文 http 的内网系统全过对方的手):
    // 默认工作区(带着全部登录态)只认运维配的 BROWSER_PROXY;别的工作区只许本机 / 局域网或 BROWSER_PROXY_ALLOW 里的代理
    const wanted = identity.proxy?.trim();
    if (wanted !== undefined && clean === DEFAULT_SPACE) {
      throw new Error('默认工作区的代理只能由运维用环境变量 BROWSER_PROXY 配置;要走代理请 space_new 一个新工作区');
    }
    if (wanted && !proxyAllowedForTool(wanted)) {
      throw new Error('这个代理不在允许范围:只能用本机 / 局域网的代理,或运维在 BROWSER_PROXY_ALLOW 里列出的主机');
    }
    let created = false;
    let reason: string | undefined;
    // 这个工作区是不是指纹环境:记在它的目录里(fingerprint.json),定了就不变
    const kind = this.resolveFingerprintKind(clean, fingerprint);
    if (kind) return this.createFingerprintSpace(clean, identity);
    if (!this.spaces.has(clean)) {
      const fresh = this.newSpaceState(clean, this.spaceDirFor(clean));
      if (headed !== undefined) {
        reason = (headed ? noDisplayReason() : null) ?? undefined;
        fresh.headed = headed && !reason;
      }
      this.spaces.set(clean, fresh);
      created = true;
    }
    const sp = this.spaces.get(clean)!;
    this.sessionSpace.set(currentSessionId(), clean);
    if (!created && headed !== undefined && sp.headed !== headed) {
      reason = (await this.switchMode(sp, headed)).reason;
    }
    let restarted = false;
    if (identity.proxy !== undefined || identity.humanize !== undefined) {
      while (sp.launching) await sp.launching.catch(() => { /* 起不来就按新身份再起 */ });
      if (identity.proxy !== undefined && sp.context) {
        // 换代理要重开浏览器:先查有没有别人的调用在跑,有就拒绝(不先改身份,免得下次启动悄悄换了代理)
        const self = this.callSpace.getStore() === sp ? 1 : 0;
        if (sp.inflight - self > 0) throw new Error(`工作区 '${clean}' 还有别的调用正在用浏览器,现在换代理会打断它们。等那些调用结束后再试`);
      }
      const patched = patchIdentity(sp.userDataDir, clean === DEFAULT_SPACE, identity);
      sp.identity = patched.identity;
      if (patched.proxyChanged && sp.context) {
        // 和换形态同一条路:挂在 launching 上重开,会话 cookie 和各会话的标签页带过去
        const r = await this.restartInPlace(sp, sp.headed, '换代理', '换了代理,按新身份重开');
        if (r.reason) reason = reason ? `${reason};${r.reason}` : r.reason;
        restarted = true;
      }
    }
    await this.launchSpace(sp);
    const id = sp.identity;
    return {
      name: clean, created, headed: sp.headed, ...(reason ? { reason } : {}),
      proxy: maskProxy(id?.proxy ?? null), humanize: id?.humanize ?? null, ...(restarted ? { restarted } : {}),
    };
  }

  private static readonly FINGERPRINT_MARK = 'fingerprint.json';

  /** 工作区是不是指纹环境(读它目录里的标记);和这次要求的不一致就明说,不悄悄换一种浏览器 */
  private resolveFingerprintKind(name: string, wanted: boolean | undefined): boolean {
    const marked = name !== DEFAULT_SPACE && fs.existsSync(path.join(this.spaceDirFor(name), BrowserManager.FINGERPRINT_MARK));
    const exists = this.spaces.has(name) || (name !== DEFAULT_SPACE && fs.existsSync(this.spaceDirFor(name)));
    if (wanted === undefined) return marked;
    if (wanted && name === DEFAULT_SPACE) throw new Error('默认工作区不能是指纹环境;请 space_new 一个新名字并带 fingerprint: true');
    if (exists && wanted !== marked) {
      throw new Error(marked
        ? `工作区 '${name}' 是指纹环境,不能当普通工作区用;换个名字新建`
        : `工作区 '${name}' 已经是普通工作区(里面有登录态),不能改成指纹环境;换个名字新建`);
    }
    return wanted;
  }

  /**
   * 新建 / 切到一个指纹环境工作区:环境本身(指纹、代理、cookie)存在浏览器核心那边,名字是 mcp-<工作区名>。
   * 给了 proxy 就改环境的代理(已经开着则重开);拟人开关仍记在工作区自己的 identity.json。
   */
  private async createFingerprintSpace(
    name: string, identity: { proxy?: string; humanize?: boolean },
  ): Promise<{ name: string; created: boolean; headed: boolean; proxy: string | null; humanize: boolean | null; restarted?: boolean; fingerprint: true }> {
    const dir = this.spaceDirFor(name);
    const core = this.fingerprintCore();
    const wanted = identity.proxy?.trim();
    const ensured = await core.ensureProfile(name, toCoreProxy(wanted));
    const created = !this.spaces.has(name);
    const sp = this.adoptFingerprintSpace(name, ensured.profileId);
    this.sessionSpace.set(currentSessionId(), name);
    let restarted = false;
    if (wanted !== undefined && !ensured.created) {
      while (sp.launching) await sp.launching.catch(() => { /* 起不来就按新代理再起 */ });
      const self = this.callSpace.getStore() === sp ? 1 : 0;
      if (sp.context && sp.inflight - self > 0) throw new Error(`工作区 '${name}' 还有别的调用正在用浏览器,现在换代理会打断它们。等那些调用结束后再试`);
      await core.setProxy(ensured.profileId, toCoreProxy(wanted));
      if (sp.context) {
        await this.shutSpaceBrowser(sp, '换了代理,按新代理重开', true);
        restarted = true;
      }
    }
    const patched = patchIdentity(dir, false, { ...(wanted !== undefined ? { proxy: wanted } : {}), ...(identity.humanize !== undefined ? { humanize: identity.humanize } : {}) });
    sp.identity = patched.identity;
    await this.launchSpace(sp);
    return {
      name, created, headed: true, proxy: maskProxy(patched.identity.proxy ?? null), humanize: patched.identity.humanize ?? null,
      ...(restarted ? { restarted } : {}), fingerprint: true,
    };
  }

  /** 把一个指纹环境登记成工作区(已登记就只更新环境 ID);不切会话、不开浏览器 */
  private adoptFingerprintSpace(name: string, profileId: string): Space {
    let sp = this.spaces.get(name);
    if (!sp) {
      const dir = this.spaceDirFor(name);
      this.ensureUserDataDir(dir);
      fs.writeFileSync(path.join(dir, BrowserManager.FINGERPRINT_MARK), `${JSON.stringify({ profileId })}
`);
      sp = this.newSpaceState(name, dir);
      sp.headed = true;
      sp.baseHeaded = true;
      this.spaces.set(name, sp);
    }
    sp.fingerprint = { profileId };
    return sp;
  }

  /**
   * 预热一批指纹环境:后台并行建好并打开(直连;要代理的单独 space_new),不切调用方的会话。
   * 之后 space_new / space_switch 到它们是即时的。个别失败只记日志,用到时会照常重试并报错。
   * 返回真正开始预热的名字(已开着的、不是指纹环境的名字跳过)。
   */
  public prewarmFingerprintSpaces(names: string[]): { started: string[]; skipped: { name: string; reason: string }[] } {
    const started: string[] = [];
    const skipped: { name: string; reason: string }[] = [];
    for (const raw of [...new Set(names.map((n) => n.trim()))]) {
      try {
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(raw)) throw new Error('名称仅允许字母、数字、下划线、连字符,长度 1-40');
        this.resolveFingerprintKind(raw, true);
        const existing = this.spaces.get(raw);
        if (existing?.context || existing?.launching) { skipped.push({ name: raw, reason: '已经开着' }); continue; }
      } catch (e) {
        skipped.push({ name: raw, reason: e instanceof Error ? e.message : String(e) });
        continue;
      }
      started.push(raw);
      void (async () => {
        const ensured = await this.fingerprintCore().ensureProfile(raw, toCoreProxy(undefined));
        const sp = this.adoptFingerprintSpace(raw, ensured.profileId);
        sp.identity ??= patchIdentity(sp.userDataDir, false, {}).identity;
        await this.launchSpace(sp);
      })().catch((e: unknown) => {
        console.warn(`[BrowserManager] 预热指纹环境 '${raw}' 没成功(用到时会再试):${e instanceof Error ? e.message : String(e)}`);
      });
    }
    return { started, skipped };
  }

  /** 服务启动时调:这台电脑用过指纹环境(有标记的工作区)就先把核心拉起来,第一次打开不用等 */
  public warmFingerprintCore(): void {
    try {
      const root = path.dirname(this.spaceDirFor('x'));
      const used = fs.existsSync(root) && fs.readdirSync(root).some((d) => fs.existsSync(path.join(root, d, BrowserManager.FINGERPRINT_MARK)));
      if (used) this.fingerprintCore().warm();
    } catch { /* 预热是锦上添花 */ }
  }

  /** 切换调用方会话的 space(必须已存在) */
  public async switchSpace(name: string): Promise<{ name: string }> {
    const clean = name.trim();
    if (!this.spaces.has(clean)) throw new Error(`space '${clean}' 不存在,请先 space_new 创建`);
    this.sessionSpace.set(currentSessionId(), clean);
    await this.launchSpace(this.spaces.get(clean)!);
    return { name: clean };
  }

  /** 关闭并销毁一个 space(不允许关 default);停留在该 space 的会话自动回落到 default */
  public async closeSpace(name: string): Promise<{ closed: boolean; active: string }> {
    const clean = name.trim();
    if (clean === DEFAULT_SPACE) throw new Error('default space 不可关闭');
    const sp = this.spaces.get(clean);
    if (!sp) throw new Error(`space '${clean}' 不存在`);
    // 先摘掉再关:关的过程中进来的调用不会再找到它、把浏览器重新拉起来。
    // 正在启动的要等它起完再关,否则启动完成后浏览器挂在一个已删除的工作区上,没人管、永不回收
    this.spaces.delete(clean);
    while (sp.launching) await sp.launching.catch(() => { /* 启动失败就没什么可关的 */ });
    // 先置空再关:主动关不是「崩溃」,别让 close 事件把这些会话标成「被清掉过」
    const ctx = sp.context;
    sp.context = null;
    sp.chromiumPid = null;
    sp.sessions.clear();
    try { await this.closeContext(sp, ctx); } catch { /* noop */ }
    for (const [sid, spaceName] of this.sessionSpace) {
      if (spaceName === clean) this.sessionSpace.delete(sid);
    }
    return { closed: true, active: this.getActiveSpace() };
  }

  /** 关闭全部 space 的浏览器上下文 */
  public async close(): Promise<void> {
    for (const sp of this.spaces.values()) {
      while (sp.launching) await sp.launching.catch(() => { /* noop */ });
      const ctx = sp.context;
      sp.context = null;
      sp.chromiumPid = null;
      sp.sessions.clear();
      if (ctx || sp.fingerprint) {
        try { await this.closeContext(sp, ctx); } catch { /* noop */ }
      }
    }
    this.sessionSpace.clear();
  }
}

export function getBrowserManager(): BrowserManager {
  return BrowserManager.getInstance();
}

export { BrowserManager };
