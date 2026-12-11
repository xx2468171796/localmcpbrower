/**
 * 列进程、算一棵进程树的常驻内存(Chromium 是一堆子进程,只看主进程会严重低估)。
 * 孤儿浏览器清理(reclaim.ts)、/admin/metrics、浏览器老化回收(BrowserManager.recycleWorn)共用这一份。
 * Windows 用 CIM 的 WorkingSetSize,其它系统用 ps 的 rss —— 都是「常驻内存」口径。
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);
const IS_WIN = process.platform === 'win32';

export interface Proc {
  pid: number;
  ppid: number;
  /** 常驻内存(字节) */
  memBytes: number;
  /** 进程名 / 命令行:只有 listProcesses({ withCmd: true }) 才取(Windows 上取命令行明显更慢) */
  name: string;
  cmd: string;
}

type CimRow = { ProcessId: number; ParentProcessId: number; WorkingSetSize?: number | null; Name?: string | null; CommandLine?: string | null };

/** 列出本机所有进程。失败抛错,由调用方决定怎么兜底 */
export async function listProcesses(opts: { withCmd?: boolean } = {}): Promise<Proc[]> {
  const withCmd = opts.withCmd === true;
  if (IS_WIN) {
    const cols = withCmd ? 'ProcessId,ParentProcessId,WorkingSetSize,Name,CommandLine' : 'ProcessId,ParentProcessId,WorkingSetSize';
    const ps = `Get-CimInstance Win32_Process | Select-Object ${cols} | ConvertTo-Json -Compress`;
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as CimRow | CimRow[];
    return (Array.isArray(parsed) ? parsed : [parsed]).map((r) => ({
      pid: r.ProcessId, ppid: r.ParentProcessId, memBytes: Number(r.WorkingSetSize ?? 0), name: r.Name ?? '', cmd: r.CommandLine ?? '',
    }));
  }
  const fmt = withCmd ? 'pid=,ppid=,rss=,comm=,args=' : 'pid=,ppid=,rss=';
  try {
    const { stdout } = await run('ps', ['-eo', fmt], { timeout: 15_000, maxBuffer: 64 * 1024 * 1024 });
    return parsePs(stdout, withCmd);
  } catch (e) {
    // 精简容器没装 procps:Linux 上直接读 /proc
    if (process.platform === 'linux' && fs.existsSync('/proc/self/stat')) return listFromProc();
    throw e;
  }
}

/** 读 /proc 列进程(只在 Linux 上、ps 用不了时走) */
function listFromProc(): Proc[] {
  const out: Proc[] = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      // 第 2 段是带括号的进程名(可能含空格),父进程号在右括号之后第 2 个字段
      const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(fs.readFileSync(`/proc/${name}/status`, 'utf8'));
      const cmd = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').filter(Boolean);
      out.push({
        pid: Number(name), ppid: Number(after[1]), memBytes: rss?.[1] ? Number(rss[1]) * 1024 : 0,
        name: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')), cmd: cmd.join(' '),
      });
    } catch { /* 进程刚退出 */ }
  }
  return out;
}

/** ps 输出 → Proc[](rss 单位 KB)。导出给单测 */
export function parsePs(stdout: string, withCmd: boolean): Proc[] {
  const re = withCmd ? /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/ : /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/;
  return stdout.split('\n').flatMap((line) => {
    const m = re.exec(line);
    if (!m) return [];
    return [{ pid: Number(m[1]), ppid: Number(m[2]), memBytes: Number(m[3]) * 1024, name: m[4] ?? '', cmd: m[5] ?? '' }];
  });
}

/** 以 root 为根的整棵树:总常驻内存(字节)和进程数;root 不在列表里返回 null。纯函数 */
export function treeStats(procs: readonly Proc[], root: number): { rss: number; count: number } | null {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  if (!byPid.has(root)) return null;
  const kids = new Map<number, number[]>();
  for (const p of procs) {
    const list = kids.get(p.ppid) ?? [];
    list.push(p.pid);
    kids.set(p.ppid, list);
  }
  let rss = 0;
  let count = 0;
  const stack = [root];
  const seen = new Set<number>();
  while (stack.length) {
    const pid = stack.pop() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    rss += byPid.get(pid)?.memBytes ?? 0;
    count++;
    for (const c of kids.get(pid) ?? []) stack.push(c);
  }
  return { rss, count };
}

/** 只为算内存的进程列表共用 10 秒(/admin/metrics 被轮询、和老化回收撞在一起时只起一个 PowerShell) */
const LISTING_TTL_MS = 10_000;
let listing: { at: number; procs: Promise<Proc[]> } | null = null;

/** 若干棵树一次算完(只列一次进程);列不出来时每棵都是 null */
export async function treesMemory(roots: readonly number[]): Promise<Map<number, { rss: number; count: number } | null>> {
  const out = new Map<number, { rss: number; count: number } | null>();
  if (!roots.length) return out;
  if (!listing || Date.now() - listing.at > LISTING_TTL_MS) listing = { at: Date.now(), procs: listProcesses() };
  let procs: Proc[] = [];
  try { procs = await listing.procs; } catch { /* 列不出来:全部报 null */ }
  for (const r of roots) out.set(r, procs.length ? treeStats(procs, r) : null);
  return out;
}
