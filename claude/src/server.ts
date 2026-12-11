/**
 * Express + Streamable HTTP + MCP 服务入口
 * Claude Code 版本（支持 stdio 与 Streamable HTTP 双传输）
 */

// stdio 模式必须在任何其它代码运行前，把 stdout 日志重定向到 stderr，
// 否则会污染 JSON-RPC 数据流。
const STDIO = process.argv.includes('--stdio') || process.env['MCP_TRANSPORT'] === 'stdio';
if (STDIO) {
  console.log = (...a: unknown[]) => console.error(...a);
  console.info = (...a: unknown[]) => console.error(...a);
}

import express, { type Request, type Response, type NextFunction } from 'express';
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { McpServer, isInitializeRequest } from "@modelcontextprotocol/server";
import type { ToolAnnotations } from "@modelcontextprotocol/server";
import { z } from 'zod';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { BoundedEventStore } from './eventStore.js';
import { getBrowserManager } from './browser.js';
import { mcpCtx, STDIO_SESSION_ID, type ProgressReporter } from './context.js';
import { formatResult, RAW_META_KEY } from './format.js';
import * as tools from './tools.js';
import { killPortProcess } from './portkill.js';
import { startPipeLeg } from './pipe.js';
import { buildHumanRequest, readHumanAck } from './elicit.js';
import { createToolTelemetry, RetryTracker, sampleOf, type ToolCallSample } from './telemetry.js';
import type { HealthCheckResult } from './types.js';
import { Activity, packageVersion } from './activity.js';
import { deskConfig } from './desk/config.js';
import { deskGate, deskRing } from './desk/runtime.js';
import { isForeignNavigation } from './desk/gate.js';
import { deadlineFor, errorOf, preflight, trackCall, withCode, withDeadline, type RawResult } from './desk/instrument.js';
import { registerExtraTools } from './desk/extra-tools.js';
import { createAdminRouter } from './desk/admin-routes.js';
import { createDeskDisplayControl } from './desk/display-setup.js';
import {
  NavigateSchema, ClickSchema, TypeSchema, ScreenshotSchema,
  ExecuteJsSchema, ScrollSchema, WaitForSelectorSchema,
  GetElementTextSchema, GetElementAttributeSchema, HoverSchema,
  SelectOptionSchema, FillFormSchema, GetPageContentSchema,
  PdfExportSchema, GetCookiesSchema, SetCookiesSchema,
  PageReportSchema, SetViewportSchema,
  KeyboardPressSchema, DragAndDropSchema, FileUploadSchema,
  NewTabSchema, TabIndexSchema, InterceptRequestsSchema,
  ExtractLinksSchema, ExtractDataSchema, BatchFetchSchema,
  CrawlPagesSchema, WaitAndExtractSchema, SetBlockRulesSchema,
  SnapshotSchema, ExtractArticleSchema, DiscoverUrlsSchema,
  RunScriptSchema, SpaceNameSchema, SpaceNewSchema, WaitForHumanSchema
} from './schemas.js';

const PORT = parseInt(process.env['PORT'] ?? '3211', 10);
const startTime = Date.now();
// 版本号只认 package.json(发布中心构建时写入候选版本号),见 activity.ts
const SERVER_VERSION = packageVersion();

/**
 * pipe 端点的服务名。
 *
 * 两个服务(有头 3213 / 无头 3215)必须各自一个端点,
 * 否则三份进程抢同一个管道名 —— 谁先起谁赢,后起的静默 EADDRINUSE,
 * 表现是「某个 MCP 莫名其妙连不上」,极难查。
 * 允许用 PIPE_SERVICE 显式覆盖,便于本地起多份做对比测试。
 */
const PIPE_SERVICE = (process.env['PIPE_SERVICE'] ?? '').trim()
  || (PORT === 3213 ? 'headed' : 'headless');

// ============================================================
// HTTP 安全参数
// 浏览器里存着**已登录的公司系统会话**，HTTP 端口等于把这些会话的控制权暴露出去。
// 因此默认只绑 127.0.0.1；要跨机共享必须显式设 HOST，且此时强制要求 token。
// ============================================================
// ?? 只对 null/undefined 回落：HOST 被设成空串时会绑到全部网卡，而 allowedHosts 里存的是
// ':PORT'，永远匹配不上真实 Host 头 → 所有请求 403，极难排查。用 || + trim 一并挡掉空串/空白。
const HOST = (process.env['HOST'] || '').trim() || '127.0.0.1';
const AUTH_TOKEN = (process.env['MCP_AUTH_TOKEN'] ?? '').trim();

/** 是否本机回环地址（含 IPv6 与 127.0.0.0/8 全段） */
function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  return h === 'localhost' || h === '::1' || h === '::ffff:127.0.0.1' || /^127\./.test(h);
}

/**
 * Host / Origin 白名单：同一份同时喂给 SDK 的 DNS rebinding 防护与 CORS 中间件，
 * 避免两处规则漂移。显式绑定到其它地址时把该地址也放进去，否则自己都连不上。
 */
function buildAllowLists(): { hosts: string[]; origins: string[] } {
  const hosts = new Set<string>();
  const origins = new Set<string>();
  for (const h of ['127.0.0.1', 'localhost', '[::1]']) {
    hosts.add(`${h}:${PORT}`);
    origins.add(`http://${h}:${PORT}`);
  }
  hosts.add(`${HOST}:${PORT}`);
  origins.add(`http://${HOST}:${PORT}`);
  for (const extra of (process.env['MCP_ALLOWED_HOSTS'] ?? '').split(',')) {
    const v = extra.trim();
    if (v) hosts.add(v);
  }
  for (const extra of (process.env['MCP_ALLOWED_ORIGINS'] ?? '').split(',')) {
    const v = extra.trim();
    if (v) origins.add(v);
  }
  return { hosts: [...hosts], origins: [...origins] };
}
const ALLOWED = buildAllowLists();
/** 本服务自己的来源(http://<允许的 Host>);/admin 不接受它们,被操控的页面也不许打开这些地址 */
const SELF_ORIGINS: ReadonlySet<string> = new Set(ALLOWED.hosts.map((h) => `http://${h}`));
if (!STDIO) deskGate.setSelfHosts(ALLOWED.hosts);

/** 定长比较，避免 token 校验被计时侧信道逐字节试出来 */
function tokenMatches(candidate: string): boolean {
  const a = Buffer.from(candidate);
  const b = Buffer.from(AUTH_TOKEN);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 可选 Bearer 鉴权：设了 MCP_AUTH_TOKEN 就校验，未设则跳过（本机 loopback 场景）。
 * V1 默认不开，但代码内置 —— 跨机是既定终局，retrofit 鉴权要动全部路由与客户端配置。
 */
function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!AUTH_TOKEN) { next(); return; }
  const raw = (req.headers.authorization ?? '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(raw);
  const token = m?.[1]?.trim();
  if (!token || !tokenMatches(token)) {
    res.header('WWW-Authenticate', 'Bearer');
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
    return;
  }
  next();
}

// 服务级使用说明:支持 instructions 的 MCP 客户端(Claude Code / Codex 等)会把这段
// 注入 AI 上下文,让 AI 不读文档也知道工具间的正确配合方式。保持精炼,别堆细节。
const SERVER_INSTRUCTIONS = `本地浏览器操控 MCP。工具配合要点:
- 爬取标准流程:set_block_rules(屏蔽图片/广告,提速 3-5 倍)→ navigate → 动态页先 wait_for_selector → extract_data / extract_links。
- 了解页面结构首选 snapshot(无障碍树,带 ref 编号,token 极低);take_screenshot 仅用于视觉验证。
- 操作元素优先传 snapshot 返回的 ref(免写 CSS 选择器);页面重渲染后 ref 失效,交互失败就重新 snapshot。
- 批量场景:多个不同 URL 用 batch_fetch,自动翻页用 crawl_pages,爬大站前先 discover_urls 探明地址。
- 新闻/博客/文档类页面用 extract_article 直接拿干净 Markdown 正文。
- 填 2 个以上表单字段用 fill_form;click/type 内置三级 fallback,仍失败改 execute_js 直接操作 DOM。
- 多步交互(填表→点击→等待→读结果)一次跑完省往返:同一页内用 run_script(脚本里调 __ego.click/fill/waitFor/snapshot);跨页面跳转用 run_flow(按步骤调现有工具,{{变量.路径}} 引用前面的结果)。
- 登录公司系统:用 login_with_asset / fill_secret 按堡垒机资产填账号密码和两步验证码,明文不经过你;不要 get_asset 拿明文再 type。
- 人想教你一套操作:record_start → 人在窗口里做一遍 → record_stop 拿到流程,交给 run_flow 回放。
- 现有工具做不到的浏览器能力(模拟地理位置 / 网速 / 设备、读性能指标等)用 cdp_send 直接发 CDP 命令。
- 失败结果带错误码 code:DESK_PAUSED = 人正在接管,等一会儿再试,别换别的办法硬做;DOMAIN_BLOCKED = 网站不在本工位白名单,别绕。
- snapshot/click/type/hover 已能穿透 iframe(含跨域),iframe 内元素同样带 ref、可直接操作。
- 需要并行多任务或多账号隔离时用 space_new 开独立工作区(cookie/登录态互不干扰),space_switch 切换,space_list 查看。多账号要防关联(每个账号一套独立设备指纹 + 自己的代理)时给 space_new 带 fingerprint: true。
- 自家站点的拼图滑块(页面 <html data-yz-slider="1">,或「拖动滑块完成拼图」)不用叫人:堡垒机 list_assets 搜「AI 测试通行码」取域名对得上的那条 → get_asset otp=true 拿 8 位码 → 照资产介绍用 execute_js 提交;没有这条资产或提交失败才叫人。
- 遇到验证码 / 扫码 / 登录等必须人来处理的页面:先在对话里告诉用户要做什么,再调 wait_for_human —— 浏览器平时无头,这时会自动弹出可见窗口(登录态和页面原样带过去);人处理完调 hide_window 收起窗口。`;

// Session management
const SESSION_TTL = 30 * 60 * 1000;
const MAX_SESSIONS = 20;
const transports: Map<string, { transport: NodeStreamableHTTPServerTransport; lastAccess: number }> = new Map();

/** 会话下线统一出口：关掉它名下的全部标签页并清空日志缓冲，避免死会话白占浏览器资源 */
function releaseSession(sid: string): void {
  transports.delete(sid);
  void getBrowserManager().closeSession(sid).catch((e) => {
    console.error(`[Session] 回收 ${sid} 的页面失败:`, e);
  });
}

function cleanupSessions(): void {
  const now = Date.now();
  for (const [sid, entry] of transports) {
    if (now - entry.lastAccess > SESSION_TTL) {
      entry.transport.close?.();
      releaseSession(sid);
      console.log(`[Session] Expired: ${sid}`);
    }
  }
}
// 仅 HTTP 模式需要定期清理 session；unref 避免阻止进程自然退出
if (!STDIO) setInterval(cleanupSessions, 5 * 60 * 1000).unref();

// Helper to wrap tool results
function text(result: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
}

// 同时返回文本与 structuredContent（用于设置了 outputSchema 的工具）
function structured(result: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
    structuredContent: result as Record<string, unknown>,
  };
}

// 复用的工具结果信封 outputSchema —— 对应 ToolResult<T> 形状
const ResultEnvelope = z.object({
  success: z.boolean(),
  data: z.unknown().optional(),
  error: z.string().optional(),
  /** 失败时的稳定错误码(errors.ts) */
  code: z.string().optional(),
  /** 这次调用前标签页被回收 / 重启清掉过,页面已重建 */
  recycled: z.boolean().optional(),
});

/** 工具 handler 的最宽签名 —— 只用于 wrap 的泛型约束，不参与实际类型推导 */
type ToolHandler = (...args: never[]) => unknown;

/**
 * HTTP 模式下每个会话一个独立 McpServer 实例，sessionId 直接闭包捕获。
 * 全部工具 handler 统一套一层 mcpCtx.run，让 BrowserManager 在调用链任意深度
 * 都能读到「这次调用属于哪个会话」，工具函数签名一律不动（零侵入）。
 * stdio 传入默认值 → 与改造前的单会话行为完全一致。
 */
/**
 * 所有工具的输出排成人看得懂的文本(见 format.ts):状态行 + 耗时 + 对齐的结果,代替一行 JSON。
 * 原始结果挂在 _meta['localmcp/result'](AI 和界面都不显示),测试和程序从那里读。
 * 在 registerTool 这一层统一套,所有工具的实现一行都不用动。
 */
// 工具调用遥测(见 telemetry.ts):本机配了 baolei MCP 密钥默认开,BROWSER_TELEMETRY=0 关。只发工具名和数字
const telemetry = createToolTelemetry(SERVER_VERSION, STDIO ? 'stdio' : PIPE_SERVICE);
// 工具调用活动(两条腿合计):/health 报给本机自动更新器,它只在空闲时换版本
const activity = new Activity();

type RawHandler = (...a: unknown[]) => Promise<{ content?: Array<{ type: string; text?: string }>; _meta?: Record<string, unknown>; isError?: boolean }>;

/** 本会话里每个工具的原始 handler(未排版):run_flow 按名字调它们 */
type ToolRegistry = Map<string, RawHandler>;

function rawResultOf(out: Awaited<ReturnType<RawHandler>> | undefined): { index: number; parsed: RawResult | undefined } {
  const index = out?.content?.findIndex((c) => c.type === 'text') ?? -1;
  if (index < 0 || !out?.content) return { index, parsed: undefined };
  try {
    const p = JSON.parse(out.content[index]?.text ?? '') as unknown;
    return { index, parsed: p && typeof p === 'object' && typeof (p as { success?: unknown }).success === 'boolean' ? p as RawResult : undefined };
  } catch {
    return { index, parsed: undefined };
  }
}

function humanizeOutput(server: McpServer, sessionId: string, registry: ToolRegistry): void {
  const retries = new RetryTracker(); // 每个会话一个:重试率按会话算
  const record = (sample: ToolCallSample): void => { if (telemetry) telemetry.record(retries.mark(sample)); };
  const register = server.registerTool.bind(server) as (...a: unknown[]) => unknown;
  (server as unknown as { registerTool: (...a: unknown[]) => unknown }).registerTool = (name: unknown, config: unknown, handler: unknown) => {
    const tool = String(name);
    const title = (config as { title?: string }).title ?? tool;
    const fn = handler as RawHandler;
    registry.set(tool, fn);
    return register(name, config, async (...args: unknown[]) => {
      const t0 = performance.now();
      const end = activity.begin();
      const meta = { tool, session: sessionId, args: args[0], signal: (args[1] as { mcpReq?: { signal?: AbortSignal } } | undefined)?.mcpReq?.signal };
      const done = trackCall(meta);
      let out: Awaited<ReturnType<RawHandler>>;
      // 「在忙」计数跟着底层调用真正结束才减:期限到了先回 TIMEOUT,但浏览器可能还在动,
      // 这时让自动更新器以为空闲去换版本,会把正在进行的操作掐断
      let settled: Promise<unknown> = Promise.resolve();
      try {
        // 闸门(人接管中 / 白名单)和调用期限都在这里:两条腿、所有工具一视同仁
        await preflight(meta);
        const running = fn(...args);
        settled = running.then(() => undefined, () => undefined);
        out = await withDeadline(running, tool, deadlineFor(tool, meta.args));
      } catch (e) {
        out = text(errorOf(e));
      } finally {
        void settled.then(end);
      }
      const ms = performance.now() - t0;
      const { index, parsed: raw } = rawResultOf(out);
      if (!raw || !out.content) {
        done(null, ms);
        record(sampleOf(tool, out, ms));
        return out;
      }
      const parsed = withCode(raw);
      if (getBrowserManager().consumeRecycled(sessionId)) parsed.recycled = true;
      done(parsed, ms);
      const content = [...out.content];
      content[index] = { type: 'text', text: formatResult(title, parsed, ms) };
      const result = { ...out, content, ...(parsed.success ? {} : { isError: true }), _meta: { ...(out._meta ?? {}), [RAW_META_KEY]: parsed } };
      record(sampleOf(tool, result, ms, parsed));
      return result;
    });
  };
}

function createMcpServer(sessionId: string = STDIO_SESSION_ID): McpServer {
  const server = new McpServer(
    { name: 'claudemcp-browser', title: '本地浏览器操控', version: SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS }
  );
  const registry: ToolRegistry = new Map();
  humanizeOutput(server, sessionId, registry);

  /**
   * 从 MCP 请求上下文里取出进度上报器。
   *
   * 客户端要进度时会在请求的 `_meta.progressToken` 里带一个令牌;没带就说明它不关心,
   * 此时返回 undefined,reportProgress() 自动 no-op(不白白构造通知)。
   *
   * 通知走 `ctx.mcpReq.notify` 而不是全局 server.notification —— 前者是**请求级**的,
   * 传输层才能把这条进度和当初那个 tools/call 关联起来;用全局的会丢失关联。
   */
  const progressOf = (ctx: unknown): ProgressReporter | undefined => {
    const req = (ctx as { mcpReq?: {
      _meta?: { progressToken?: string | number };
      notify?: (n: { method: string; params?: Record<string, unknown> }) => Promise<void>;
    } } | undefined)?.mcpReq;
    const progressToken = req?._meta?.progressToken;
    const notify = req?.notify;
    if (progressToken === undefined || typeof notify !== 'function') return undefined;
    return (progress, total, message) => {
      // 故意不 await:进度是旁路,不能拖慢主流程,更不能因为它失败而让工具失败
      void notify({
        method: 'notifications/progress',
        params: { progressToken, progress, ...(total !== undefined ? { total } : {}), ...(message ? { message } : {}) },
      }).catch(() => { /* 连接可能已断 —— 静默 */ });
    };
  };

  const wrap = <T extends ToolHandler>(fn: T): T =>
    ((...args: unknown[]) =>
      mcpCtx.run(
        { sessionId, progress: progressOf(args[1]), signal: (args[1] as { mcpReq?: { signal?: AbortSignal } } | undefined)?.mcpReq?.signal },
        // track:记这个工作区最近一次使用、在途调用数 —— 空闲回收据此判断能不能关浏览器
        () => getBrowserManager().track(async () => (fn as unknown as (...a: unknown[]) => unknown)(...args)),
      )) as unknown as T;

  // === Navigation ===
  server.registerTool('navigate', {
    title: '打开网页',
    description: '在当前标签页跳转到指定网址并等待加载完成。爬虫标准流程的第二步（先 set_block_rules 再 navigate）。静态页跳转后可直接操作，SPA/动态页需配合 wait_for_selector。',
    inputSchema: NavigateSchema,
    annotations: { title: '打开网页', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.navigate(args))));

  server.registerTool('set_viewport', {
    title: '设置视口',
    description: '设置浏览器窗口的宽高像素，用于测试响应式布局或模拟特定设备分辨率。',
    inputSchema: SetViewportSchema,
    annotations: { title: '设置视口', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.setViewport(args))));

  server.registerTool('go_back', {
    title: '后退',
    description: '浏览器历史后退一页，等同于点击浏览器返回按钮。',
    annotations: { title: '后退', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } satisfies ToolAnnotations,
  }, wrap(async () => text(await tools.goBack())));

  server.registerTool('go_forward', {
    title: '前进',
    description: '浏览器历史前进一页，等同于点击浏览器前进按钮。',
    annotations: { title: '前进', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } satisfies ToolAnnotations,
  }, wrap(async () => text(await tools.goForward())));

  // === Interaction ===
  server.registerTool('click', {
    title: '点击元素',
    description: '点击页面元素，内置三级 fallback（正常→force→JS），无需手动重试。若仍失败可改用 execute_js 直接操作 DOM。',
    inputSchema: ClickSchema,
    annotations: { title: '点击元素', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.click(args))));

  server.registerTool('type', {
    title: '输入文本',
    description: '在输入框中输入文本，内置三级 fallback（正常→force→JS）。批量填表请改用 fill_form，效率更高。',
    inputSchema: TypeSchema,
    annotations: { title: '输入文本', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.type(args))));

  server.registerTool('hover', {
    title: '悬停元素',
    description: '将鼠标悬停在元素上，用于触发 hover 菜单、提示框或懒加载内容。',
    inputSchema: HoverSchema,
    annotations: { title: '悬停元素', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.hover(args))));

  server.registerTool('scroll', {
    title: '滚动页面',
    description: '滚动页面到指定 x/y 坐标，或滚动到某元素可见处。用于触发滚动懒加载内容。',
    inputSchema: ScrollSchema,
    annotations: { title: '滚动页面', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.scroll(args))));

  server.registerTool('select_option', {
    title: '选择下拉项',
    description: '在 select 下拉框中按 value 或可见文本选中选项。',
    inputSchema: SelectOptionSchema,
    annotations: { title: '选择下拉项', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.selectOption(args))));

  server.registerTool('fill_form', {
    title: '批量填表',
    description: '一次性批量填写多个表单字段（文本框/下拉框/复选框）。需要填写 2 个以上字段时优先用本工具，避免多次调用 type。',
    inputSchema: FillFormSchema,
    annotations: { title: '批量填表', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.fillForm(args))));

  server.registerTool('keyboard_press', {
    title: '按键',
    description: '按下键盘按键，如 Enter、Tab、Escape、方向键。用于提交表单或键盘导航。',
    inputSchema: KeyboardPressSchema,
    annotations: { title: '按键', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.keyboardPress(args))));

  server.registerTool('drag_and_drop', {
    title: '拖拽元素',
    description: '将源元素拖拽到目标元素位置，用于排序、看板移动等交互。',
    inputSchema: DragAndDropSchema,
    annotations: { title: '拖拽元素', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.dragAndDrop(args))));

  server.registerTool('file_upload', {
    title: '上传文件',
    description: '向 input[type=file] 元素上传本地文件，需提供文件的本地绝对路径。',
    inputSchema: FileUploadSchema,
    annotations: { title: '上传文件', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.fileUpload(args))));

  // === Observation ===
  server.registerTool('take_screenshot', {
    title: '页面截图',
    description: '截取当前页面并返回 base64 图片。截图较慢（约 1 秒），仅在需要视觉验证、调试定位或返回图片给用户时使用。读取页面内容请改用 get_page_content 或 extract_data，更快。',
    inputSchema: ScreenshotSchema,
    annotations: { title: '页面截图', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => {
    const result = await tools.takeScreenshot(args);
    if (result.success && result.data.base64) {
      const mimeType = result.data.format === 'png' ? 'image/png' : 'image/jpeg';
      return { content: [
        { type: 'image' as const, data: result.data.base64, mimeType },
        { type: 'text' as const, text: JSON.stringify({ success: true, data: { path: result.data.path, fullPage: result.data.fullPage } }) }
      ] };
    }
    return text(result);
  }));

  server.registerTool('get_console_logs', {
    title: '控制台日志',
    description: '获取页面累计的 console 输出（log/warn/error 等），用于调试前端报错。',
    outputSchema: ResultEnvelope,
    annotations: { title: '控制台日志', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async () => structured(await tools.getConsoleLogs())));

  server.registerTool('get_network', {
    title: '网络请求记录',
    description: '获取页面累计的网络请求记录（URL、方法、状态码），用于排查接口或资源加载问题。',
    outputSchema: ResultEnvelope,
    annotations: { title: '网络请求记录', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async () => structured(await tools.getNetwork())));

  server.registerTool('execute_js', {
    title: '执行 JS',
    description: '在页面上下文执行自定义 JavaScript 并返回结果。当 click/type 三级 fallback 仍失败、或需要复杂 DOM 操作时使用。提取链接请优先用 extract_links。',
    inputSchema: ExecuteJsSchema,
    annotations: { title: '执行 JS', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.executeJs(args))));

  server.registerTool('run_script', {
    title: '一次跑完脚本',
    description: '在页面里一次性执行一段 JS，脚本内可直接用 __ego 助手：__ego.snapshot()/click(selOrRef)/fill(selOrRef,val)/waitFor(sel,ms)/text(sel)/attr(sel,name)/exists(sel)/check/select/sleep/$/$$。适合「填表→点击→等待→读结果」这类多步交互，把多次 MCP 往返压成一次，显著省 token 与延迟。selOrRef 同时支持 CSS 选择器和 snapshot 的 ref（如 e5）。支持顶层 await 与 return。',
    inputSchema: RunScriptSchema,
    annotations: { title: '一次跑完脚本', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.runScript(args))));

  server.registerTool('wait_for_selector', {
    title: '等待元素',
    description: '等待指定元素出现/隐藏。SPA/React/Vue 等动态页面在 navigate 后应先等待关键元素再操作，避免拿到空数据。静态页面无需调用。',
    inputSchema: WaitForSelectorSchema,
    annotations: { title: '等待元素', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.waitForSelector(args))));

  // === Content extraction ===
  server.registerTool('get_element_text', {
    title: '获取元素文本',
    description: '获取单个元素的文本内容。提取列表/表格等多条数据时请改用 extract_data，避免多次调用。',
    inputSchema: GetElementTextSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '获取元素文本', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.getElementText(args))));

  server.registerTool('get_element_attribute', {
    title: '获取元素属性',
    description: '获取单个元素的指定属性值，如 href、src、data-* 等。',
    inputSchema: GetElementAttributeSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '获取元素属性', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.getElementAttribute(args))));

  server.registerTool('get_page_content', {
    title: '获取页面内容',
    description: '获取页面 HTML 或纯文本内容，可用 selector 限定范围。读取简单页面内容的首选，比 take_screenshot 更快更省。',
    inputSchema: GetPageContentSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '获取页面内容', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.getPageContent(args))));

  server.registerTool('get_cookies', {
    title: '获取 Cookie',
    description: '获取当前页面的 Cookie，可按名称过滤。用于检查登录态或调试会话。',
    inputSchema: GetCookiesSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '获取 Cookie', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.getCookies(args))));

  server.registerTool('set_cookies', {
    title: '设置 Cookie',
    description: '向浏览器写入 Cookie，常用于注入登录态后再访问需要鉴权的页面。',
    inputSchema: SetCookiesSchema,
    annotations: { title: '设置 Cookie', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.setCookies(args))));

  // === Export & report ===
  server.registerTool('pdf_export', {
    title: '导出 PDF',
    description: '将当前页面导出为 PDF 文件并保存到指定路径。',
    inputSchema: PdfExportSchema,
    annotations: { title: '导出 PDF', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.pdfExport(args))));

  server.registerTool('generate_page_report', {
    title: '页面分析报告',
    description: '生成页面结构分析报告（链接/表单/图片清单），用于快速了解页面整体结构、规划爬虫选择器。',
    inputSchema: PageReportSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '页面分析报告', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.generatePageReport(args))));

  // === Multi-tab ===
  server.registerTool('list_tabs', {
    title: '列出标签页',
    description: '列出当前所有打开的标签页及索引，配合 switch_tab 使用。',
    annotations: { title: '列出标签页', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async () => text(await tools.listTabs())));

  server.registerTool('new_tab', {
    title: '新建标签页',
    description: '打开一个新标签页（可指定网址）。需要同时保持多个页面时用多标签页，比反复 navigate 更快。',
    inputSchema: NewTabSchema,
    annotations: { title: '新建标签页', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.newTab(args))));

  server.registerTool('switch_tab', {
    title: '切换标签页',
    description: '按索引切换当前活动标签页，后续操作都作用于该标签页。',
    inputSchema: TabIndexSchema,
    annotations: { title: '切换标签页', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.switchTab(args))));

  server.registerTool('close_tab', {
    title: '关闭标签页',
    description: '按索引关闭指定标签页，释放资源。',
    inputSchema: TabIndexSchema,
    annotations: { title: '关闭标签页', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.closeTab(args))));

  // === Task Spaces（并行隔离工作区）===
  server.registerTool('space_list', {
    title: '列出工作区',
    description: '列出所有 Task Space（并行隔离工作区）及其状态：名称、是否当前活跃、是否存活、当前 URL。default 工作区始终存在。',
    outputSchema: ResultEnvelope,
    annotations: { title: '列出工作区', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async () => structured(await tools.spaceList())));

  server.registerTool('space_new', {
    title: '新建工作区',
    description: '新建并切换到一个隔离工作区，拥有独立的 userDataDir（cookie/登录态与其它工作区完全隔离）。用于并行跑多任务或同站多账号，互不污染。已存在同名则直接切过去。headed 一般不用给：默认无头，要人工时 wait_for_human 会自动弹窗。每个工作区有固定身份（屏幕、语言；可选 proxy 代理，时区跟出口 IP；可选 humanize 拟人操作），网站看来是同一个回访用户；被反爬拦时开一个带 proxy / humanize 的工作区再试。要多账号防关联（每个账号像一台不同的电脑）就带 fingerprint: true，用公司指纹浏览器内核，可以同时开多个。',
    inputSchema: SpaceNewSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '新建工作区', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.spaceNew(args))));

  server.registerTool('space_switch', {
    title: '切换工作区',
    description: '切换当前活跃工作区，后续所有浏览器工具都作用于该工作区的页面。目标工作区须已由 space_new 创建。',
    inputSchema: SpaceNameSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '切换工作区', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.spaceSwitch(args))));

  server.registerTool('space_close', {
    title: '关闭工作区',
    description: '关闭并销毁一个工作区，释放其浏览器进程（default 不可关）。若关闭的是当前工作区，自动回落到 default。',
    inputSchema: SpaceNameSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '关闭工作区', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.spaceClose(args))));

  // === 人工接管 ===
  //
  // 可见窗口存在的**唯一**理由就是让人过验证码 / 登录。2.3.0 起不再靠单独的有头服务(3213):
  // 两个人工工具一进来就把当前工作区换成有窗口的(BrowserManager.ensureHeaded),处理完 hide_window 收回。
  // 在此之前全仓 0 处使用
  // elicitation:撞到登录墙只能返回失败,再靠 AI 在聊天里让用户去登录、登完回来说一声 ——
  // 一次人工接管要三轮对话,而且 AI 常在等待期间自作主张去干别的。
  //
  // 做成**显式工具**而不是自动检测登录墙:登录墙没有可靠特征,靠 URL/表单/文案猜误判率高,
  // 而误判是双向代价 —— 该弹不弹(用户干等)、不该弹乱弹(打断自动化,比不弹更烦)。
  // 判断交给模型(它读得到页面内容,比正则强),机制交给协议。
  //
  // 写法是 2026 纪元的返回式 inputRequired();SDK 自带 legacy shim 会在 2025 线客户端上
  // 转成真实的服务端→客户端请求,所以这一份代码两条腿都能用,不需要按纪元分叉。
  server.registerTool('request_human', {
    title: '请人工接管',
    description:
      '弹出可见浏览器窗口(当前是无头时自动换成有窗口的,登录态和页面原样带过去),'
      + '再通过客户端弹窗请用户手动处理,用户确认后继续。'
      + '用于:需要扫码/短信验证码登录、图形验证码、风控二次确认、需要人工选择的页面。'
      + '⚠️ bypassPermissions(全自主)模式下客户端弹窗会被自动拒绝 —— 那种模式请用 wait_for_human。'
      + '调用前先把页面导航到需要处理的那一步,消息里写清楚要用户做什么。',
    inputSchema: z.object({
      message: z.string().min(1).max(500)
        .describe('给用户看的说明,写清楚要他在浏览器里做什么,例如「请在已打开的窗口中扫码登录抖店,完成后确认」'),
      show: z.boolean().default(true)
        .describe('当前是无头时先弹出可见窗口,默认 true'),
    }),
    annotations: {
      title: '请人工接管', readOnlyHint: false, destructiveHint: false,
      idempotentHint: false, openWorldHint: true,
    } satisfies ToolAnnotations,
  }, wrap(async (args: unknown, ctx: unknown) => {
    const { message, show = true } = args as { message: string; show?: boolean };
    const responses = (ctx as { mcpReq?: { inputResponses?: unknown } } | undefined)?.mcpReq?.inputResponses;
    const outcome = readHumanAck(responses);
    // 先把窗口亮出来再问人。只在第一轮(还没问过)换:用户应答后本工具会被重新调用,
    // 那时窗口早已弹出,ensureHeaded 是空操作;但不能在第二轮才弹(人已经回答了)。
    let mode: Awaited<ReturnType<typeof tools.showForHuman>>;
    try {
      mode = await tools.showForHuman(outcome.state === 'ask' ? show : false);
    } catch (e) {
      return text({ success: false, error: e instanceof Error ? e.message : String(e) });
    }
    // ⚠️ 只有"从没问过"才发问。
    // 第一版把"拒绝/取消"也当成"该发问",于是用户一点拒绝就无限重问,
    // 撞上 SDK 的 maxRounds(8)后报
    //   Multi-round-trip request 'tools/call' still required input after 8 rounds
    // 用户视角是"点了拒绝然后卡住,最后一个看不懂的错"。别改回去。
    if (outcome.state === 'ask') return buildHumanRequest(message);
    if (outcome.state === 'refused') {
      // 典型是 bypassPermissions 下被客户端自动拒绝:窗口已经弹出来了,提示改用 wait_for_human 盯页面
      const hint = mode.headed ? '(可见窗口已打开,可改用 wait_for_human 盯页面变化等人处理完)' : '';
      return text({ success: false, error: `${outcome.reason}${hint}` });
    }
    const ack = outcome.ack;
    // 顺手把当前标签页状态带回去:人工操作后页面多半已经变了(登录跳转/新开窗口),
    // 让调用方少一次 list_tabs 往返就能知道现在在哪
    const tabs = await tools.listTabs();
    return text({
      success: true,
      data: { done: ack.done, note: ack.note ?? null, page: tabs.success ? tabs.data : null, headed: mode.headed },
    });
  }));


  // === 等人工在窗口里处理完 ===
  //
  // 为什么不是用 elicitation(request_human 已经做了那条路)。
  //
  // 实测(2026-08-31,Claude Code 2.1.251):在 **bypassPermissions** 权限模式下,
  // 服务端发起的 elicitation 会被客户端**自动 decline,用户界面上什么都不出现** ——
  // 用户视角是"我没点过任何东西,它却说我拒绝了"。
  // 而 bypassPermissions 恰恰是本机的常态(全自主、不弹 yes),
  // 官方相关 issue 也已关闭为 not planned。
  // 结论:**在这台机的配置下,elicitation 这条路走不通**,不是调参能解决的。
  //
  // 于是换一条不需要客户端配合的路:**有头浏览器窗口就在人面前,标签页又是共享的**,
  // 那就直接在服务端**盯着页面变化**。AI 先在对话里说明要做什么,
  // 然后调用本工具阻塞等待,人在窗口里登录/过验证码,条件一满足就自动继续。
  // 不弹任何窗、不依赖任何客户端能力。
  server.registerTool('wait_for_human', {
    title: '等人工在窗口里处理完',
    description:
      '遇到验证码/扫码/登录等必须人来处理的页面就调本工具:当前是无头时**自动弹出可见浏览器窗口**'
      + '(同一份登录态,页面原样恢复),然后阻塞等人在窗口里操作完。'
      + '判定方式三选一:等某个元素出现(appears)、等某个元素消失(disappears)、或等网址变化(urlChanges)。'
      + '⚠️ 调用前先在对话里把要做的事告诉用户,再调本工具等待;人处理完可调 hide_window 收起窗口。'
      + '与 request_human 的区别:本工具不发客户端弹窗,靠盯页面变化判断,'
      + '因此在 bypassPermissions(全自主)模式下**照样有效**。结果里 switchedToHeaded 表示这次是否新弹出了窗口。',
    inputSchema: z.object({
      appears: z.string().min(1).optional()
        .describe('等这个 CSS 选择器出现,例如登录成功后才有的头像 ".user-avatar"'),
      disappears: z.string().min(1).optional()
        .describe('等这个 CSS 选择器消失,例如二维码 ".qrcode" 消失即代表已扫码'),
      urlChanges: z.boolean().default(false)
        .describe('等网址发生变化(登录后跳转最常见)。与 appears/disappears 可同时给,任一满足即返回'),
      timeoutSec: z.number().int().min(5).max(1800).default(180)
        .describe('最长等待秒数,默认 180。人工操作要留够时间,别设太短'),
      show: z.boolean().default(true)
        .describe('当前是无头时先弹出可见窗口(默认 true);只想在无头里盯页面变化时设 false'),
    }).refine((v) => !!(v.appears || v.disappears || v.urlChanges),
      { message: 'appears / disappears / urlChanges 至少要给一个,否则无法判断人工何时完成' }),
    outputSchema: ResultEnvelope,
    annotations: {
      title: '等人工在窗口里处理完', readOnlyHint: true, destructiveHint: false,
      idempotentHint: false, openWorldHint: true,
    } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.waitForHuman(args))));

  server.registerTool('hide_window', {
    title: '收起浏览器窗口',
    description:
      '人工处理完(wait_for_human / request_human 返回后)收起可见窗口,当前工作区换回无头;'
      + '登录态和各标签页网址原样带过去。本来就是无头时什么都不做。不调也行,临时弹出的窗口空闲 10 分钟自动收掉。',
    outputSchema: ResultEnvelope,
    annotations: {
      title: '收起浏览器窗口', readOnlyHint: false, destructiveHint: false,
      idempotentHint: true, openWorldHint: false,
    } satisfies ToolAnnotations,
  }, wrap(async () => structured(await tools.hideWindow())));
  // === Network intercept ===
  server.registerTool('intercept_requests', {
    title: '拦截请求',
    description: '按 URL 模式拦截/记录/修改网络请求。需要按规则屏蔽图片/广告加速爬取时，优先用更简单的 set_block_rules。',
    inputSchema: InterceptRequestsSchema,
    annotations: { title: '拦截请求', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.interceptRequests(args))));

  // === 爬虫工具 ===
  server.registerTool('set_block_rules', {
    title: '爬虫加速屏蔽',
    // 语义已从 context 级收敛为**会话级**（挂本会话每张标签页，不再挂 BrowserContext），
    // description 必须同步说明作用域，否则 AI 会以为它能影响别的会话/整个浏览器。
    description: '爬虫加速：屏蔽图片/媒体/字体请求和广告追踪（投放、统计、录屏类主流域名，不拦验证码与登录 SDK，不拦你主动打开的网址），爬取数据前第一步调用，速度提升 3-5 倍。标准爬虫流程的起点。作用于本会话（本会话当前及之后新开的标签页），不影响其他会话。',
    inputSchema: SetBlockRulesSchema,
    annotations: { title: '爬虫加速屏蔽', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => text(await tools.setBlockRules(args))));

  server.registerTool('extract_links', {
    title: '提取链接',
    description: '提取页面所有链接，支持范围限定和 URL 关键词过滤。比手写 execute_js querySelectorAll 更可靠。批量抓取详情页前先用它收集链接。',
    inputSchema: ExtractLinksSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '提取链接', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.extractLinks(args))));

  server.registerTool('extract_data', {
    title: '提取结构化数据',
    description: '按 CSS 选择器批量提取结构化数据（列表/表格），支持多字段映射。提取多条数据的首选，胜过多次 get_element_text。动态/Ajax 页面请改用 wait_and_extract，否则可能拿到空数据。',
    inputSchema: ExtractDataSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '提取结构化数据', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.extractData(args))));

  server.registerTool('wait_and_extract', {
    title: '等待并提取',
    description: '等待动态内容加载完成后再提取，适合 SPA/懒加载/Ajax 页面。waitSelector 设为数据容器，避免直接 extract_data 拿到空数据。',
    inputSchema: WaitAndExtractSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '等待并提取', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.waitAndExtract(args))));

  server.registerTool('batch_fetch', {
    title: '批量抓取 URL',
    description: '批量抓取多个不同 URL（最多 50 个；接近调用期限时提前收尾，返回已抓到的部分并标 incomplete），支持内容提取和请求间隔。dump 可一次取回每页的可见文字 / Markdown 正文 / 链接（按 maxChars 截断）；只要文字时开 lite 屏蔽图片字体和广告追踪，快几倍。胜过循环 navigate + get_page_content。URL 分属不同站点时设 concurrency 3–5 并发抓，快几倍；同一站点保持 1–2，delay 500-1000ms 防封号。',
    inputSchema: BatchFetchSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '批量抓取 URL', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.batchFetch(args))));

  server.registerTool('crawl_pages', {
    title: '自动翻页爬取',
    description: '自动分页爬取：自动点击下一页并汇总所有数据，内置翻页等待。胜过手动循环 click + extract_data。建议 delay 设 800-1500ms 防封号。',
    inputSchema: CrawlPagesSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '自动翻页爬取', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.crawlPages(args))));

  // === ARIA 快照 & 正文提取 ===
  server.registerTool('snapshot', {
    title: '页面无障碍快照',
    description: '返回当前页面的无障碍树（accessibility tree）大纲，每个可交互元素带有 ref 编号（如 e5）。相比 take_screenshot 截图，token 消耗极低，是了解页面结构、定位元素的首选。现已能识别框架无语义可点击元素（cursor:pointer / tabindex>=0 / 扩展 role 等无标签 div）。可选 deep 参数：开启后用 CDP 事件监听深度扫描，找出仅靠 addEventListener 绑定 click 的元素（较慢，默认关闭）。标准工作流：先 snapshot 获取大纲 → 读取目标元素的 ref → 用 click/type/hover 传 ref 参数操作（无需写 CSS 选择器）。注意：ref 仅在页面未重新渲染前有效；SPA/动态页面如交互失败,请重新调用 snapshot 获取最新 ref。',
    inputSchema: SnapshotSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '页面无障碍快照', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.snapshot(args))));

  server.registerTool('discover_urls', {
    title: '站点 URL 发现',
    description: '站点 URL 发现,爬取大站前先用它探明所有页面地址(走 sitemap.xml + robots.txt + 页面链接),不抓正文,速度快。',
    inputSchema: DiscoverUrlsSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '站点 URL 发现', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.discoverUrls(args))));

  server.registerTool('extract_article', {
    title: '提取正文',
    description: '提取当前页面的主正文内容并转为干净的 Markdown，自动剥离导航栏/广告/页脚等样板。适合新闻、博客、文档类页面的内容采集，比 get_page_content 更精炼省 token。若页面不是文章则返回失败。',
    inputSchema: ExtractArticleSchema,
    outputSchema: ResultEnvelope,
    annotations: { title: '提取正文', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } satisfies ToolAnnotations,
  }, wrap(async (args: unknown) => structured(await tools.extractArticle(args))));

  // 3.0:CDP 直通、堡垒机取密钥、流程、录制、扩展(见 desk/extra-tools.ts)
  registerExtraTools(server, wrap, text, registry, sessionId);

  return server;
}

function createApp(): express.Application {
  const app = express();
  // /admin 用自己的 64kb 解析器(admin-routes.ts):全局 10mb 解析器要是先跑,那个上限就形同虚设
  const bigJson = express.json({ limit: '10mb' });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === '/admin' || req.path.startsWith('/admin/')) { next(); return; }
    bigJson(req, res, next);
  });

  // CORS：从 '*' 收紧到白名单。带 Origin 的请求一定来自浏览器页面，
  // 不在白名单直接 403（这也是 DNS rebinding 的第一道拦截）；
  // MCP 客户端（Claude Code / Codex）不带 Origin，走原路放行。
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin) {
      if (!ALLOWED.origins.includes(origin)) {
        res.status(403).json({ error: 'Origin not allowed' });
        return;
      }
      res.header('Access-Control-Allow-Origin', origin);
      res.header('Vary', 'Origin');
    }
    res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, mcp-session-id, mcp-protocol-version, last-event-id');
    // 浏览器端要读会话 ID 才能续用会话，必须显式 expose
    res.header('Access-Control-Expose-Headers', 'mcp-session-id');
    if (req.method === 'OPTIONS') { res.sendStatus(204); return; }
    next();
  });

  // 别的网站把浏览器导航 / 嵌进本服务(重定向、iframe、链接、object):一律拒绝。
  // 被操控的浏览器经重定向落到本服务地址上时,后续跳**不经过** route(实测),route 里的「本服务地址」检查管不到;
  // 而浏览器给导航请求带的 Sec-Fetch-* 头页面脚本改不了,这是唯一可靠的一道。
  // 同站也拒(同一 IP 不同端口算同站)。人在地址栏直接打开(site=none)、经网关反代的面板(same-origin)不受影响。
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (isForeignNavigation(req.headers['sec-fetch-site'], req.headers['sec-fetch-dest'])) {
      res.status(403).json({ error: 'Navigation from other sites not allowed' });
      return;
    }
    next();
  });

  // Rate limiter: 100 req/s per IP
  const requestCounts = new Map<string, { count: number; resetAt: number }>();
  setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of requestCounts) {
      if (now > entry.resetAt) requestCounts.delete(ip);
    }
  }, 60 * 1000).unref();
  app.use((req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip ?? 'unknown';
    const now = Date.now();
    const entry = requestCounts.get(ip);
    if (!entry || now > entry.resetAt) {
      requestCounts.set(ip, { count: 1, resetAt: now + 1000 });
    } else {
      entry.count++;
      if (entry.count > 100) { res.status(429).json({ error: 'Too many requests' }); return; }
    }
    next();
  });

  // 鉴权只挡 MCP 数据面；/health 留给 PM2/探活脚本，不含敏感信息
  app.use('/mcp', requireAuth);
  app.use('/connections', requireAuth);

  // 只看进程活着,绝不拉起浏览器(/health 会拉起,管理服务轮询它会让空闲回收永远不生效)
  app.get('/livez', (_req: Request, res: Response) => {
    res.json({ status: 'ok', version: SERVER_VERSION, deskId: deskConfig.deskId, uptime: Date.now() - startTime, browserAlive: getBrowserManager().isAlive(), ...activity.snapshot() });
  });

  // 管理接口(工位管理服务 / Hermes 面板 / 人):独立的 ADMIN_TOKEN;没设时只许本机访问
  app.use('/admin', createAdminRouter({
    ring: deskRing,
    gate: deskGate,
    adminToken: deskConfig.adminToken ?? '',
    allowedHosts: ALLOWED.hosts,
    // 去掉本服务自己的来源:被操控的页面一旦落到本服务的地址上,带的就是这个 Origin,不能凭它调 /admin
    allowedOrigins: ALLOWED.origins.filter((o) => !SELF_ORIGINS.has(o)),
    deskId: deskConfig.deskId ?? undefined,
    version: SERVER_VERSION,
    state: () => getBrowserManager().snapshotState(),
    screenshot: (space) => getBrowserManager().screenshotActive(space),
    restart: (space) => getBrowserManager().restartSpace(space),
    metrics: () => getBrowserManager().metrics(),
    display: createDeskDisplayControl({
      deskId: deskConfig.deskId, dataDir: deskConfig.dataDir, env: process.env, platform: process.platform,
      headedContexts: () => getBrowserManager().headedContexts(), push: (e) => { deskRing.push(e); },
    }),
  }));

  // Health
  app.get('/health', async (_req: Request, res: Response) => {
    const bm = getBrowserManager();
    // A closed browser is recoverable; use the manager's single-flight launch.
    // Readiness must verify the runtime, not only the Node process.
    try { if (!bm.isAlive()) await bm.getContext(); } catch { /* report 503 below */ }
    const result: HealthCheckResult = {
      status: bm.isAlive() ? 'ok' : 'error',
      browserAlive: bm.isAlive(),
      uptime: Date.now() - startTime,
      // sessions = MCP 传输层会话数；browserSessions = 真正持有标签页的浏览器会话数。
      // 两者对不上就说明会话回收漏了(排查资源泄漏的第一手指标)。
      sessions: transports.size,
      browserSessions: bm.countSessions(),
      version: SERVER_VERSION,
      ...activity.snapshot(),
    };
    res.status(result.browserAlive ? 200 : 503).json(result);
  });

  let requestCount = 0;
  app.get('/connections', async (_req: Request, res: Response) => {
    res.json({ mode: 'session', sessions: transports.size, requestCount, uptime: Math.floor((Date.now() - startTime) / 1000) + 's' });
  });

  // MCP POST
  app.post('/mcp', async (req: Request, res: Response) => {
    requestCount++;
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      const isInit = isInitializeRequest(req.body);
      console.log(`[MCP] POST sid=${sessionId ? sessionId.slice(0, 8) + '...' : 'none'} init=${isInit} method=${req.body?.method ?? '?'} sessions=${transports.size}`);
      let transport: NodeStreamableHTTPServerTransport;

      if (sessionId && transports.has(sessionId)) {
        // Known session
        const entry = transports.get(sessionId)!;
        entry.lastAccess = Date.now();
        transport = entry.transport;
      } else if (isInit) {
        // Initialize request (with or without stale session ID) → new session
        if (transports.size >= MAX_SESSIONS) {
          cleanupSessions();
          if (transports.size >= MAX_SESSIONS) {
            res.status(503).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Too many sessions' }, id: null });
            return;
          }
        }
        const eventStore = new BoundedEventStore();
        // 会话 ID 自己先生成：McpServer 要在 initialize 处理前就建好，
        // 提前定下 ID 才能让所有工具 handler 闭包捕获到正确的 sessionId。
        const newSessionId = randomUUID();
        transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => newSessionId,
          eventStore,
          // DNS rebinding 防护：拦住「恶意页面把域名解析到 127.0.0.1 后直连本服务」，
          // 否则任意网页都能驱动这台机器上**已登录**的浏览器
          enableDnsRebindingProtection: true,
          allowedHosts: ALLOWED.hosts,
          allowedOrigins: ALLOWED.origins,
          onsessioninitialized: (sid) => {
            transports.set(sid, { transport, lastAccess: Date.now() });
            console.log(`[Session] New: ${sid} (total: ${transports.size})`);
          },
          // SDK 原生钩子：客户端 DELETE 显式下线 → 立刻回收该会话的标签页
          onsessionclosed: (sid) => {
            releaseSession(sid);
            console.log(`[Session] Closed by client: ${sid}`);
          }
        });
        transport.onclose = () => {
          releaseSession(newSessionId);
          console.log(`[Session] Closed: ${newSessionId}`);
        };
        const mcpServer = createMcpServer(newSessionId);
        await mcpServer.connect(transport);
      } else {
        // No valid session + not initialize → reject
        res.status(400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'No valid session — initialize first' }, id: req.body?.id ?? null });
        return;
      }
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('[MCP] Error:', error);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  });

  // MCP GET (SSE streaming)
  app.get('/mcp', async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (sessionId && transports.has(sessionId)) {
      transports.get(sessionId)!.lastAccess = Date.now();
      await transports.get(sessionId)!.transport.handleRequest(req, res);
    } else {
      res.status(400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'No valid session' }, id: null });
    }
  });

  // MCP DELETE
  app.delete('/mcp', async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (sessionId && transports.has(sessionId)) {
      await transports.get(sessionId)!.transport.handleRequest(req, res);
    } else {
      res.status(400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'No valid session' }, id: null });
    }
  });

  return app;
}

/** 当前正在监听的 HTTP server（listenWithRetry 每次重试会换一个实例，关闭时要关最新那个） */
let httpServer: ReturnType<express.Application['listen']> | null = null;

function listenWithRetry(app: express.Application, host: string, port: number, retries: number): void {
  const server = app.listen(port, host, () => {
    console.log('========================================');
    console.log(`  Claude Code MCP Browser Bridge v${SERVER_VERSION}`);
    console.log(`  http://${host}:${port}`);
    console.log(`  MCP: http://${host}:${port}/mcp`);
    console.log('========================================');
  });
  httpServer = server;
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE' && retries > 0) {
      console.log(`[Server] Port ${port} in use, retrying in 2s...`);
      setTimeout(() => listenWithRetry(app, host, port, retries - 1), 2000);
    } else { console.error('[Server] Failed:', err.message); process.exit(1); }
  });
  // 注意：信号处理**不能**注册在这里 —— 每次 EADDRINUSE 重试都会再注册一份，
  // 一次 SIGINT 会并发触发 N 份 shutdown（各自 close 浏览器 + 各自埋一个 exit 定时器）。
  // 统一改到 installHttpShutdown()，进程内只注册一次。
}

/**
 * HTTP 常驻服务的优雅退出（PM2 restart / 升级 / 手动 Ctrl-C 都走这里）。
 * 关键点与 stdio 路径对齐：
 *  - shuttingDown 布尔防重入：SIGINT 后紧跟 SIGTERM 不会跑两遍回收；
 *  - 2 秒硬退出兜底里**先 SIGKILL chromium 再退**：close() 卡住时 process.exit 本身不杀浏览器，
 *    白等 5 秒然后留下孤儿进程正是要消灭的「进程堆积」；2 秒也与 stdio 保持一致，
 *    避免超过 PM2 kill_timeout 被 TerminateProcess 硬杀（那时任何钩子都来不及跑）。
 */
let shuttingDown = false;
function installHttpShutdown(): void {
  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Server] Shutting down: ${reason}`);
    const hardExit = setTimeout(() => {
      console.error('[Server] close() timeout, SIGKILL chromium and force exit');
      try { getBrowserManager().killChromiumSync(); } catch { /* noop */ }
      process.exit(1);
    }, 2000);
    hardExit.unref?.();
    for (const [sid, entry] of transports) { try { entry.transport.close?.(); } catch { /* noop */ } releaseSession(sid); }
    await telemetry?.drain(800); // 退出前补发遥测(在 2 秒兜底之内)
    try { await getBrowserManager().close(); } catch (e) { console.error('[Server] close error:', e); }
    // 不等连接排空：SSE 长连接会让 server.close() 的回调永远不触发
    try { httpServer?.close(); } catch { /* noop */ }
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGHUP', () => { void shutdown('SIGHUP'); });
}

/**
 * 两种传输**共用**的进程级兜底 —— 原来只注册在 runStdio() 里。
 * HTTP 现在是 7x24 常驻生产路径（PM2 restart / 升级反复走），一旦异常退出，
 * chromium 变孤儿会一直持有 storage/user_data 的 profile 锁，下次启动直接失败。
 *
 * 说明：patchright 自己也在 process.on('exit') 里 taskkill 了浏览器进程树，
 * 实测大多数场景它已兜住；这里保留同名兜底是为了不依赖第三方内部实现，
 * 且与 stdio 路径保持完全一致的退出语义。killChromiumSync 幂等，重复执行无副作用。
 */
/**
 * 「目标已关闭」类协议错误 —— 属于**正常竞态**，不是 bug。
 *
 * patchright 内部会在新 frame/session 附着时重新下发拦截指令
 * (CRNetworkManager.setRequestInterception → _forEachSession → Network.setCacheDisabled)。
 * 这条链路上的 Promise **不属于任何调用方** —— 我们这边所有 route/unroute 都带了 .catch()，
 * 照样兜不住它。只要在它遍历 session 的瞬间有一张标签页被关掉(用户手动关、页面自己 window.close、
 * popup 生命周期结束…)，就会抛出一条无主的 ProtocolError，直接进 unhandledRejection。
 *
 * 原来这里无差别 process.exit(1)，后果被严重放大：
 * 关掉一张标签页 → 整个常驻服务退出 → PM2 拉起新进程 → **浏览器连同全部登录态一起没了**。
 * 用户观感就是「浏览器总是自动关闭」，而且越用越频繁(标签页开关越多，撞上竞态的概率越大)。
 *
 * 所以这里只对**这一类**已知良性错误放行(记一条 warn 便于观察频次)，
 * 其余未捕获拒绝仍然 exit(1) 快速失败 —— 不掩盖真 bug。
 * uncaughtException 保持原样退出：那类错误可能让进程处于不一致状态，继续跑更危险。
 */
const BENIGN_CLOSED_TARGET =
  /(target|session|page|browser|context)\s+closed|已关闭|Execution context was destroyed|frame was detached/i;

let guardsInstalled = false;
function installProcessGuards(): void {
  if (guardsInstalled) return;
  guardsInstalled = true;
  // ★ 最后一道闸：Node 退出前同步 SIGKILL chromium，无论怎么退都执行
  process.on('exit', () => {
    try { getBrowserManager().killChromiumSync(); } catch { /* exit handler 不能抛 */ }
  });
  process.on('uncaughtException', (err) => {
    console.error('[Server] uncaughtException:', err);
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
    if (BENIGN_CLOSED_TARGET.test(msg)) {
      // 不退出：一张标签页的关闭竞态不该赔上整个浏览器和登录态
      console.warn('[Server] 忽略已关闭目标的协议错误(不退出):', msg.split('\n')[0]);
      return;
    }
    console.error('[Server] unhandledRejection:', reason);
    process.exit(1);
  });
}

/** stdio 传输入口：供 Claude Code 原生 MCP 客户端使用
 *
 * 退出路径（防止 SSH 断开 / 客户端崩 → stdio 进程变孤儿 → chromium 累积爆内存）：
 *   1. SIGINT / SIGTERM / SIGHUP：父进程主动通知 → 优雅 close → SIGKILL chromium 兜底
 *   2. stdin 'end'/'close'：MCP 跑在 stdio 上，stdin 关闭 = 客户端走了
 *   3. ppid 轮询（1s）：SSH 强断时信号不一定到，靠主动检测 ppid 变化（被 reparent）
 *   4. stdout 'error'(EPIPE)：向已关闭客户端写日志时触发，兜底
 *   5. process.on('exit') 同步钩子：Node 真正退出前的**最后一道闸**，无论 exit() / 异常 /
 *      事件循环空都会触发；这里直接 SIGKILL chromium pid，**保证 chromium 不会被 reparent**。
 *      唯一覆盖不到的是 node 进程本身被 SIGKILL —— 那只能靠 cron 兜底了。
 */
async function runStdio(): Promise<void> {
  // 预热浏览器，失败不阻塞，首个请求会重试
  await getBrowserManager().killOrphans();
  getBrowserManager().startReaper();
  getBrowserManager().warmFingerprintCore();
  try {
    await getBrowserManager().getContext();
    console.error('[Server] Browser ready (stdio mode)');
  } catch (e) {
    console.error(`[Server] Browser start failed, will retry on first request: ${e instanceof Error ? e.message : String(e)}`);
  }
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
  console.error(`[Server] Claude Code MCP Browser v${SERVER_VERSION} ready on stdio (pid=${process.pid} ppid=${process.ppid})`);

  // ★ 最后一道闸(exit / uncaughtException / unhandledRejection)已提到 main() 里的
  // installProcessGuards()，两种传输共用；stdio 侧行为与改造前完全一致。

  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[Server] stdio shutdown: ${reason}`);
    // 2 秒兜底：close() 卡住就直接 SIGKILL chromium pid 然后退
    // 上次 fix 给了 5 秒,但 process.exit(1) 不杀 chromium —— 那个 5 秒等于白等
    const hardExit = setTimeout(() => {
      console.error('[Server] close() timeout, SIGKILL chromium and force exit');
      try { getBrowserManager().killChromiumSync(); } catch { /* noop */ }
      process.exit(1);
    }, 2000);
    hardExit.unref?.();
    await telemetry?.drain(800); // 退出前补发遥测(短会话也进成绩单)
    try {
      await getBrowserManager().close();
    } catch (e) {
      console.error('[Server] close error:', e);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGHUP', () => { void shutdown('SIGHUP'); });

  // stdin 关闭 = MCP 客户端断开
  process.stdin.on('end', () => { void shutdown('stdin end'); });
  process.stdin.on('close', () => { void shutdown('stdin close'); });
  process.stdin.on('error', (err) => { void shutdown(`stdin error: ${err.message}`); });

  // stdout EPIPE 兜底（向已关闭的客户端写时触发）
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') void shutdown('stdout EPIPE');
  });

  // ppid 轮询：1 秒一次，捕获 SSH 强断后被 reparent 的情况
  // 上次 fix 是 3 秒,SSH 强断到检测到 + close 5 秒 = 最多 8 秒 chromium 还活着 → 必然孤儿
  // 改 1 秒后窗口期 ≤ 3 秒,加上 exit 钩子做最后兜底 → 不会泄漏
  const initialPpid = process.ppid;
  const ppidCheck = setInterval(() => {
    const currentPpid = process.ppid;
    if (currentPpid !== initialPpid) {
      clearInterval(ppidCheck);
      void shutdown(`parent gone (ppid ${initialPpid} -> ${currentPpid})`);
    }
  }, 1000);
  ppidCheck.unref?.();
}

/** HTTP 传输入口：Express + Streamable HTTP */
async function runHttp(): Promise<void> {
  // fail-fast：绑非回环地址等于把「已登录浏览器的控制权」放到网络上，
  // 没配 token 就直接拒绝启动，防止误开裸端口
  if (!isLoopbackHost(HOST) && !AUTH_TOKEN) {
    console.error('========================================');
    console.error(`[Server] 拒绝启动：HOST=${HOST} 不是回环地址，但未设置 MCP_AUTH_TOKEN。`);
    console.error('[Server] 浏览器里存着已登录的会话，裸端口等于把控制权交出去。');
    console.error('[Server] 处理方式二选一：');
    console.error('[Server]   1) 只本机用 —— 删掉 HOST（默认 127.0.0.1）');
    console.error('[Server]   2) 跨机共享 —— 设置 MCP_AUTH_TOKEN=<足够长的随机串>，客户端带 Authorization: Bearer <token>');
    console.error('========================================');
    process.exit(1);
  }
  await killPortProcess(PORT);
  await new Promise(resolve => setTimeout(resolve, 1000));
  console.log('[Server] Starting browser...');
  await getBrowserManager().killOrphans();
  getBrowserManager().startReaper();
  getBrowserManager().warmFingerprintCore();
  try { await getBrowserManager().getContext(); console.log('[Server] Browser ready'); }
  catch (e) { console.error(`[Server] Browser start failed, will retry on first request: ${e instanceof Error ? e.message : String(e)}`); }
  const app = createApp();
  console.log(`[Server] auth=${AUTH_TOKEN ? 'bearer' : 'off (loopback only)'} allowedHosts=${ALLOWED.hosts.join(',')}`);
  installHttpShutdown();
  listenWithRetry(app, HOST, PORT, 3);

  // ── pipe 腿:协议 2026-07-28 的会话隔离出口(详见 src/pipe.ts 头部)
  //
  // 与 HTTP 腿**并存**是刻意的,不是过渡期的将就:
  // HTTP 腿服务旧协议(2025 线,靠 Mcp-Session-Id 隔离),pipe 腿服务新协议
  // (2026-07-28,靠 socket 隔离)。两条腿共用同一个 createMcpServer 和同一个
  // BrowserManager,所以工具集、浏览器、登录态完全一致 —— 换注册方式不会换出另一套东西。
  //
  // 这样「拉新代码」和「改客户端注册」彻底解耦:没改注册的机器照常用 HTTP,
  // 改了的走新协议。全机群切换期间不会出现半边不可用。
  // 托管工位(PIPE_DISABLE=1)只走 HTTP:管道是本机单用的接入方式,工位都是远程调用
  if (deskConfig.pipeDisable) {
    console.log('[Server] PIPE_DISABLE=1:不起 pipe 腿');
    return;
  }
  try {
    const leg = startPipeLeg({
      service: PIPE_SERVICE,
      createServer: (sessionId) => createMcpServer(sessionId),
      releaseSession,
      // 浏览器**默认共享**:所有窗口看到同一批标签页,任何窗口都能接管别的窗口开的页面;
      // 有头浏览器里人手动打开的页面 AI 也直接可见,不用自己再导航一次。
      //
      // (澄清一个常见误解:**登录态本来就跨会话共享**,与这个开关无关 ——
      //  cookie 存在浏览器 context 里,实测 A 会话写的 B 会话读得到。
      //  这个开关只管标签页列表 / console 与网络日志缓冲 / 屏蔽规则。)
      //
      // 并行跑多个窗口、怕互相抢页面时设 PIPE_ISOLATED=1 切回隔离:
      // 共享模式下 A 正在读的页面会被 B 的 navigate 换走,A 拿到错数据**且不报错**。
      shared: process.env['PIPE_ISOLATED'] !== '1',
    });
    console.log(`[Server] pipe 腿就绪(纯 2026-07-28):${leg.endpoint}`);
    console.log(`[Server] 客户端注册:claude mcp add <名字> -- node ${process.cwd()}/bin/shim.mjs ${PIPE_SERVICE}`);
  } catch (e) {
    // pipe 腿起不来不该拖垮 HTTP 腿 —— 后者是当前在用的那条
    console.error('[Server] pipe 腿启动失败(HTTP 腿不受影响):', e);
  }
}

async function main(): Promise<void> {
  // 进程级兜底两种传输共用，且必须在启动浏览器**之前**装好
  installProcessGuards();
  if (STDIO) {
    await runStdio();
  } else {
    await runHttp();
  }
}

main().catch((error) => { console.error('[Server] Startup failed:', error); process.exit(1); });
