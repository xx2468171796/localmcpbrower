/**
 * set_block_rules / batch_fetch 轻量模式用的「广告与追踪」名单:广告投放、流量统计、录屏分析。
 * 纯数据 + 纯函数,不碰浏览器(单测直接跑)。
 *
 * 取舍(2026-12-11,参考 Obscura 的 3520 域名名单,但不照搬 —— 那份是 Peter Lowe 名单,授权不明):
 *  - 自己维护,只收主流、纯追踪用途的主机;厂商自己的产品站和追踪共用一个域名时只写追踪子域
 *    (例如 api-js.mixpanel.com 而不是 mixpanel.com),免得打开厂商官网时资源被拦。
 *  - **绝不收** 验证码 / 人机验证 / 登录 SDK(reCAPTCHA、hCaptcha、Cloudflare Turnstile、极验、Arkose、DataDome、
 *    PerimeterX、connect.facebook.net、accounts.google.com):拦了登录就坏。单测里有一份反例清单兜底。
 *  - 匹配按主机名后缀(a.b.doubleclick.net 命中 doubleclick.net),不再按整条 URL 的子串匹配
 *    (以前 'clarity.ms' 会误伤 ?ref=clarity.ms 这种查询参数)。
 */

/** 按主机名后缀匹配的域名 */
const TRACKER_HOSTS: readonly string[] = [
  // Google 广告 / 统计
  'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'googletagservices.com',
  'googletagmanager.com', 'google-analytics.com', 'analytics.google.com', 'imasdk.googleapis.com',
  // 程序化广告交易与投放
  'amazon-adsystem.com', 'adnxs.com', 'adsrvr.org', 'criteo.com', 'criteo.net', 'taboola.com', 'outbrain.com',
  'pubmatic.com', 'rubiconproject.com', 'openx.net', 'casalemedia.com', 'indexww.com', '33across.com',
  'sharethrough.com', 'smartadserver.com', 'yieldmo.com', 'teads.tv', 'media.net', 'adform.net', 'bidswitch.net',
  'contextweb.com', 'lijit.com', 'sovrn.com', '3lift.com', 'triplelift.com', 'adroll.com', 'revcontent.com',
  'mgid.com', 'zemanta.com', 'serving-sys.com', 'flashtalking.com', 'yieldlab.net', 'adition.com', 'smaato.net',
  'advertising.com', 'zedo.com', 'adsafeprotected.com', 'doubleverify.com', 'moatads.com', 'quantserve.com',
  'quantcount.com', 'scorecardresearch.com', 'demdex.net', 'omtrdc.net', '2o7.net', 'everesttech.net',
  // 社交平台像素(只收像素 / 统计主机;登录 SDK 不收)
  'ads-twitter.com', 'analytics.twitter.com', 'ads.linkedin.com', 'ct.pinterest.com', 'analytics.tiktok.com',
  'tr.snapchat.com', 'alb.reddit.com', 'bat.bing.com',
  // 流量统计 / 录屏分析
  'clarity.ms', 'hotjar.com', 'hotjar.io', 'fullstory.com', 'mouseflow.com', 'crazyegg.com', 'luckyorange.com',
  'luckyorange.net', 'inspectlet.com', 'smartlook.com', 'heapanalytics.com', 'api-js.mixpanel.com', 'cdn.mxpnl.com',
  'cdn.segment.com', 'api.segment.io', 'api.amplitude.com', 'api2.amplitude.com', 'cdn.amplitude.com',
  'js-agent.newrelic.com', 'bam.nr-data.net', 'static.chartbeat.com', 'ping.chartbeat.net', 'mc.yandex.ru',
  'mc.yandex.com', 'lr-ingest.io', 'lr-in.com',
  // 国内广告 / 统计
  'hm.baidu.com', 'cpro.baidu.com', 'pos.baidu.com', 'cbjs.baidu.com', 'eclick.baidu.com', 'mobads.baidu.com',
  'cnzz.com', 'ulogs.umeng.com', '51.la', 'tanx.com', 'mmstat.com', 'gdt.qq.com', 'pingjs.qq.com', 'pingtcss.qq.com',
  'growingio.com', 'zhugeio.com', 'miaozhen.com', 'admaster.com.cn', 'irs01.com',
];

/** 主机名以这些开头就算(Google 的各国广告服务 adservice.google.com / .com.hk / .co.jp …) */
const TRACKER_HOST_PREFIXES: readonly string[] = ['adservice.google.'];

/** 主机 + 路径:域名本身是正常站点,只有这条路径是像素。以 / 结尾的按前缀,否则整段相等或其下级(/tr 不含 /translations) */
const TRACKER_PATHS: ReadonlyArray<readonly [host: string, path: string]> = [
  ['facebook.com', '/tr'],
  ['google.com', '/pagead/'],
];

const HOSTS = new Set(TRACKER_HOSTS);

/** 主机名本身或它的某一级上级域名在名单里:返回命中的那条,没有返回 null */
function listedDomain(host: string): string | null {
  let h = host;
  for (;;) {
    if (HOSTS.has(h)) return h;
    const dot = h.indexOf('.');
    if (dot < 0) return null;
    h = h.slice(dot + 1);
  }
}

const hostUnder = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);
const pathMatches = (path: string, rule: string): boolean =>
  rule.endsWith('/') ? path.startsWith(rule) : path === rule || path.startsWith(`${rule}/`);

function hostOf(url: string): { host: string; path: string } | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return { host: u.hostname.toLowerCase().replace(/\.$/, ''), path: u.pathname };
}

/**
 * 这个请求是不是广告 / 追踪。解析不了或不是 http(s) 一律不算。
 * pageUrl = 发出请求的页面(主框架)网址:页面本身就在命中的那个域名下 = 厂商自己的站(GA4 后台、Hotjar 控制台),
 * 是第一方请求,不拦 —— 否则一开 blockAds,这些后台的脚本、接口全被掐掉。
 */
export function isTrackerUrl(url: string, pageUrl?: string): boolean {
  const req = hostOf(url);
  if (!req) return false;
  const page = pageUrl ? hostOf(pageUrl) : null;
  const firstParty = (domain: string): boolean => !!page && hostUnder(page.host, domain);
  const listed = listedDomain(req.host);
  if (listed) return !firstParty(listed);
  if (TRACKER_HOST_PREFIXES.some((p) => req.host.startsWith(p))) return true;
  return TRACKER_PATHS.some(([d, p]) => hostUnder(req.host, d) && pathMatches(req.path, p) && !firstParty(d));
}

/** 名单规模(工具说明 / 文档里报数用) */
export const TRACKER_RULE_COUNT = TRACKER_HOSTS.length + TRACKER_HOST_PREFIXES.length + TRACKER_PATHS.length;
