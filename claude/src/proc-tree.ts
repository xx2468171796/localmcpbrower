/**
 * 列进程、算一棵进程树的常驻内存(Chromium 是一堆子进程,只看主进程会严重低估)。
 * 孤儿浏览器清理(reclaim.ts)、/admin/metrics、浏览器老化回收(BrowserManager.recycleWorn)共用这一份。
 * Windows 用 CIM 的 WorkingSetSize,其它系统用 ps 的 rss —— 都是「常驻内存」口径。
 */

import { execFile } from 'node:child_process';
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
  const { stdout } = await run('ps', ['-eo', fmt], { timeout: 15_000, maxBuffer: 64 * 1024 * 1024 });
  return parsePs(stdout, withCmd);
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

/** 若干棵树一次算完(只列一次进程);列不出来时每棵都是 null */
export async function treesMemory(roots: readonly number[]): Promise<Map<number, { rss: number; count: number } | null>> {
  const out = new Map<number, { rss: number; count: number } | null>();
  if (!roots.length) return out;
  let procs: Proc[] = [];
  try { procs = await listProcesses(); } catch { /* 列不出来:全部报 null */ }
  for (const r of roots) out.set(r, procs.length ? treeStats(procs, r) : null);
  return out;
}
