const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { sshCommand, createAskpass } = require('./sessions');
const { redact } = require('./audit');

// This fixed, read-only script runs through a separate SSH channel, never the
// interactive shell. Two /proc/stat samples measure interval CPU usage.
const LINUX_SAMPLE = String.raw`export LC_ALL=C
if [ "$(uname -s)" != Linux ]; then printf '目前远程机器状态仅支持 Linux\n' >&2; exit 42; fi
printf '__LD_HOST__\n'; hostname
printf '__LD_KERNEL__\n'; uname -sr
printf '__LD_MODEL__\n'; awk -F ': ' '/model name|Hardware/ { print $2; exit }' /proc/cpuinfo
printf '__LD_CORES__\n'; getconf _NPROCESSORS_ONLN
printf '__LD_CPU1__\n'; head -n 1 /proc/stat
sleep 0.2
printf '__LD_CPU2__\n'; head -n 1 /proc/stat
printf '__LD_MEM__\n'; cat /proc/meminfo
printf '__LD_LOAD__\n'; cat /proc/loadavg
printf '__LD_UPTIME__\n'; cat /proc/uptime
printf '__LD_DISK__\n'; df -Pk /
`;

function run(spec, { signal, timeout = 9000, input = '', env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('采样已停止'));
    const child = spawn(spec.command, spec.args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', failure = null, forceTimer;
    const stop = message => {
      if (failure) return;
      failure = new Error(message);
      child.kill('SIGTERM');
      forceTimer = setTimeout(() => child.kill('SIGKILL'), 500);
      forceTimer.unref();
    };
    const abort = () => stop('采样已停止');
    const timer = setTimeout(() => stop('机器状态采样超时'), timeout);
    const cleanup = () => { clearTimeout(timer); clearTimeout(forceTimer); signal?.removeEventListener('abort', abort); };
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 2 * 1024 * 1024) stop('采样数据过大'); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000); });
    child.on('error', error => { cleanup(); reject(error); });
    child.on('close', code => {
      cleanup();
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(stderr.trim() || `采样命令退出 (${code})`));
      else resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const percent = (used, total) => Number.isFinite(used) && total > 0 ? Math.min(100, Math.max(0, used / total * 100)) : null;

function parseLinux(text) {
  const sections = {};
  let key;
  for (const line of text.split(/\r?\n/)) {
    const marker = line.match(/^__LD_(\w+)__$/);
    if (marker) { key = marker[1]; sections[key] = []; }
    else if (key) sections[key].push(line);
  }
  const first = name => sections[name]?.[0]?.trim() || '';
  const cpu = name => first(name).split(/\s+/).slice(1, 9).map(Number);
  const a = cpu('CPU1'), b = cpu('CPU2');
  const total = b.reduce((sum, n, i) => sum + n - a[i], 0);
  const idle = (b[3] + b[4]) - (a[3] + a[4]);
  const memory = Object.fromEntries((sections.MEM || []).map(line => line.match(/^(\w+):\s*(\d+)/)).filter(Boolean).map(m => [m[1], Number(m[2]) * 1024]));
  const memoryTotal = memory.MemTotal || null;
  const available = memory.MemAvailable ?? (memory.MemFree + (memory.Buffers || 0) + (memory.Cached || 0));
  const memoryUsed = memoryTotal && Number.isFinite(available) ? Math.max(0, memoryTotal - available) : null;
  const disk = (sections.DISK || []).map(line => line.trim().split(/\s+/)).find(parts => /^\d+$/.test(parts[1]) && /%$/.test(parts[4]));
  if (!first('HOST') || !memoryTotal) throw new Error('机器未返回完整指标，可能缺少 /proc 访问权限');
  return {
    kind: 'host', hostname: first('HOST'), platform: first('KERNEL'), cpuModel: first('MODEL'),
    cores: Number(first('CORES')) || null, cpuPercent: total > 0 ? percent(total - idle, total) : null,
    memoryTotal, memoryUsed, memoryPercent: percent(memoryUsed, memoryTotal),
    load: first('LOAD').split(/\s+/).slice(0, 3).map(Number), uptimeSeconds: Number(first('UPTIME').split(' ')[0]) || null,
    diskTotal: disk ? Number(disk[1]) * 1024 : null, diskUsed: disk ? Number(disk[2]) * 1024 : null,
    diskPercent: disk ? Number(disk[4].replace('%', '')) : null,
  };
}

function cpuTicks() {
  const cpus = os.cpus();
  return { total: cpus.reduce((sum, cpu) => sum + Object.values(cpu.times).reduce((a, b) => a + b, 0), 0), idle: cpus.reduce((sum, cpu) => sum + cpu.times.idle, 0) };
}

async function localSnapshot(signal) {
  const a = cpuTicks();
  await new Promise(resolve => setTimeout(resolve, 200));
  if (signal?.aborted) throw new Error('采样已停止');
  const b = cpuTicks();
  let disk;
  try { disk = await fs.promises.statfs('/'); } catch (_) {}
  const total = os.totalmem(), used = total - os.freemem();
  return {
    kind: 'host', hostname: os.hostname(), platform: `${os.type()} ${os.release()}`, cpuModel: os.cpus()[0]?.model,
    cores: os.cpus().length, cpuPercent: percent((b.total - a.total) - (b.idle - a.idle), b.total - a.total),
    memoryTotal: total, memoryUsed: used, memoryPercent: percent(used, total), load: os.loadavg(), uptimeSeconds: os.uptime(),
    diskTotal: disk ? disk.blocks * disk.bsize : null, diskUsed: disk ? (disk.blocks - disk.bfree) * disk.bsize : null,
    diskPercent: disk ? percent(disk.blocks - disk.bfree, disk.blocks) : null,
    note: process.platform === 'darwin' ? '内存为已使用物理内存（含缓存）；磁盘为根卷。' : '磁盘为根文件系统。',
  };
}

function quantity(value, cpu = false) {
  if (value === undefined || value === null) return null;
  const match = String(value).match(/^([0-9.]+)([a-zA-Z]*)$/);
  if (!match) return null;
  const scale = cpu ? { '': 1, m: 1e-3, u: 1e-6, n: 1e-9 } : { '': 1, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, K: 1e3, M: 1e6, G: 1e9 };
  return Object.hasOwn(scale, match[2]) ? Number(match[1]) * scale[match[2]] : null;
}

function kubeArgs(profile) {
  const args = ['--request-timeout=7s'];
  if (profile.context) args.push('--context', profile.context);
  if (profile.namespace) args.push('--namespace', profile.namespace);
  if (profile.kubeconfig) args.push('--kubeconfig', profile.kubeconfig);
  return args;
}

function parseKubernetes(resource, usage, profile) {
  const pod = Boolean(profile.pod);
  const containers = pod ? resource.spec.containers.filter(c => !profile.container || c.name === profile.container) : [];
  const sum = values => values.length && values.every(Number.isFinite) ? values.reduce((a, b) => a + b, 0) : null;
  const resources = pod ? containers.map(c => c.resources?.limits || {}) : resource.items.map(n => n.status.allocatable || n.status.capacity);
  const measurements = !usage ? [] : pod ? usage.containers.filter(c => !profile.container || c.name === profile.container).map(c => c.usage) : usage.items.map(n => n.usage);
  const cores = sum(resources.map(r => quantity(r.cpu, true)));
  const memoryTotal = sum(resources.map(r => quantity(r.memory)));
  const cpuUsedCores = sum(measurements.map(m => quantity(m.cpu, true)));
  const memoryUsed = sum(measurements.map(m => quantity(m.memory)));
  const complete = pod ? measurements.length === containers.length : measurements.length === resource.items.length;
  return {
    kind: 'k8s', hostname: pod ? profile.pod : profile.context || '当前集群',
    platform: pod ? `Pod · ${resource.status.phase}${profile.container ? ` · ${profile.container}` : ''}` : `Kubernetes · ${resource.items.length} 个节点`,
    cores, cpuUsedCores, memoryTotal, memoryUsed,
    cpuPercent: complete ? percent(cpuUsedCores, cores) : null, memoryPercent: complete ? percent(memoryUsed, memoryTotal) : null,
    load: [], diskPercent: null,
    note: !usage ? '无法读取 Metrics API：可能未安装 Metrics Server 或缺少权限。' : !complete ? '部分资源尚未返回指标，使用量仅为已返回部分。' : pod ? 'CPU / 内存按容器用量与 limits 展示；未设 limits 时不计算百分比。' : 'CPU / 内存按节点用量与可分配总量展示。',
  };
}

async function sample(profile, signal) {
  const env = { ...process.env, ...(profile.env || {}) };
  env.PATH = `${env.PATH || ''}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
  if (profile.kind === 'k8s') {
    const args = kubeArgs(profile);
    const resourceArgs = profile.pod ? ['get', 'pod', profile.pod, '-o', 'json'] : ['get', 'nodes', '-o', 'json'];
    const resource = JSON.parse(await run({ command: 'kubectl', args: [...args, ...resourceArgs] }, { signal, env }));
    const metricsPath = profile.pod ? `/apis/metrics.k8s.io/v1beta1/namespaces/${encodeURIComponent(resource.metadata.namespace)}/pods/${encodeURIComponent(profile.pod)}` : '/apis/metrics.k8s.io/v1beta1/nodes';
    const usage = await run({ command: 'kubectl', args: [...args, 'get', '--raw', metricsPath] }, { signal, env }).then(JSON.parse).catch(() => null);
    return parseKubernetes(resource, usage, profile);
  }
  if (profile.mode === 'local') return localSnapshot(signal);
  const spec = sshCommand({ ...profile, remoteCommand: '', sshOptions: { ...profile.sshOptions, ConnectTimeout: 5, ConnectionAttempts: 1, BatchMode: profile.password || profile.privateKeyPassphrase ? 'no' : 'yes' } });
  spec.args[0] = '-T';
  spec.args.push('sh -s');
  let askpass;
  try {
    const secret = profile.password || profile.privateKeyPassphrase;
    if (secret) {
      askpass = createAskpass(secret);
      Object.assign(env, { SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: env.DISPLAY || 'linkdock' });
    }
    return parseLinux(await run(spec, { signal, input: LINUX_SAMPLE, env }));
  } finally { if (askpass) { try { fs.unlinkSync(askpass); } catch (_) {} } }
}

class MetricsManager {
  constructor(collector = sample) { this.collector = collector; this.jobs = new Map(); }
  read(session) {
    if (!session || session.status !== 'connected') return Promise.reject(new Error('连接成功后才能读取机器状态'));
    if (session.interactiveAuth) return Promise.reject(new Error('此连接需要二次认证，已暂停自动采样，避免重复发起登录或短信验证'));
    const existing = this.jobs.get(session.id);
    if (existing && (existing.pending || Date.now() - existing.at < 4500)) return existing.promise;
    const job = { controller: new AbortController(), at: Date.now(), pending: true };
    job.promise = Promise.resolve().then(() => this.collector(session.profile, job.controller.signal))
      .then(data => (job.value = { ...data, sampledAt: new Date().toISOString() }))
      .catch(error => { throw new Error(redact(error.message, session.profile)); })
      .finally(() => { job.pending = false; job.at = Date.now(); });
    this.jobs.set(session.id, job);
    return job.promise;
  }
  cached(id) {
    const value = this.jobs.get(id)?.value;
    return value ? { available: true, cached: true, stale: Date.now() - Date.parse(value.sampledAt) > 15_000, metrics: value }
      : { available: false, cached: true, reason: '暂无指标缓存；可在 LinkDock 的机器状态中查看。Agent 读取不会额外发起 SSH 登录。' };
  }
  stop(id) { this.jobs.get(id)?.controller.abort(); this.jobs.delete(id); }
  stopAll() { for (const id of this.jobs.keys()) this.stop(id); }
}

module.exports = { MetricsManager, sample, run, parseLinux, parseKubernetes, quantity, LINUX_SAMPLE };
