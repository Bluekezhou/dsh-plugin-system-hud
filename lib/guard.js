import { readFile } from 'node:fs/promises'
import { totalmem } from 'node:os'
import { PLATFORM, parseProcMeminfo, parseVmStat, readCgroupMemory, runCommand, sampleCpu } from './metrics.js'

const groups = new Map([
  ['bash', 'shell'], ['sudo', 'shell'], ['grep', 'search'], ['glob', 'search'],
  ...['subagent', 'subagent_fork', 'subagent_cli', 'subagent_droid', 'workflow'].map(name => [name, 'agents']),
])
const staleMs = 3500

export function parsePressure(text) {
  const match = /^full\s+avg10=(\d+(?:\.\d+)?)(?:\s|$)/m.exec(text)
  return match && Number(match[1]) <= 100 ? Number(match[1]) : null
}

export function memoryPercent(host, cg) {
  const values = []
  if (host.totalBytes > 0 && Number.isFinite(host.availableBytes)) {
    values.push(100 * (host.totalBytes - host.availableBytes) / host.totalBytes)
  }
  // 不把容器的文件缓存全部当成不可回收的占用。
  if (cg?.limitBytes > 0 && Number.isFinite(cg.usedBytes)) {
    values.push(100 * (cg.usedBytes - (cg.cacheBytes ?? 0)) / cg.limitBytes)
  }
  return values.length ? Math.max(0, ...values) : null
}

async function sampleMemory() {
  if (PLATFORM === 'linux') {
    const [info, cg] = await Promise.all([readFile('/proc/meminfo', 'utf8').catch(() => ''), readCgroupMemory()])
    return memoryPercent(parseProcMeminfo(info), cg)
  }
  if (PLATFORM === 'darwin') {
    const b = parseVmStat(await runCommand('vm_stat')).bytes
    if (Number.isFinite(b.active) && Number.isFinite(b.wired)) {
      return 100 * (b.active + b.wired + (b.compressed ?? 0) - (b.purgeable ?? 0)) / totalmem()
    }
  }
  return null
}

// 每个指标独立保持触发和恢复时间，避免一个指标回落时错误解除另一个指标的保护。
export function createPolicy(config) {
  const limits = { cpu: config.cpu, memory: config.memory, ...(config.psi ? { psi: 10 } : {}) }
  const metrics = new Map()
  function update(values, now) {
    for (const [key, limit] of Object.entries(limits)) {
      const value = values[key]
      if (!Number.isFinite(value)) continue
      let m = metrics.get(key)
      if (!m || now - m.at > staleMs) m = { blocked: false }
      m.at = now
      m.value = value
      m.warning = value >= limit - 5
      if (value >= limit) {
        m.high ??= now
        if (key !== 'cpu' || now - m.high >= 15000) m.blocked = true
      } else m.high = null
      if (m.blocked && !m.warning) {
        m.low ??= now
        if (now - m.low >= 10000) m.blocked = false
      } else m.low = null
      metrics.set(key, m)
    }
  }
  function snapshot(now) {
    const fresh = [...metrics].filter(([, m]) => now - m.at <= staleMs)
    const blocked = fresh.filter(([, m]) => m.blocked)
    const relevant = blocked.length ? blocked : fresh.filter(([, m]) => m.warning)
    const status = !fresh.length ? 'unavailable' : blocked.length ? (blocked.some(([, m]) => m.low == null) ? 'blocked' : 'recovering') : relevant.length ? 'warning' : 'normal'
    return { status, reasons: relevant.map(([key]) => key) }
  }
  function check(name, now) {
    const group = groups.get(name)
    if (!group || !config[group]) return
    const { status, reasons } = snapshot(now)
    if (status !== 'blocked' && status !== 'recovering') return
    const detail = reasons.map(key => `${key} ${metrics.get(key).value.toFixed(1)}%`).join(', ')
    return `[System HUD] ${name} denied (${status}: ${detail}). Wait for stable recovery. Do not retry immediately or bypass; job_list and job_kill remain available.`
  }
  return { update, snapshot, check }
}

// 独立于 Web 订阅；工具执行路径只查询缓存，不发起 IO。
export function createGuard({ readMemory = sampleMemory } = {}) {
  let policy, timer, settings, denied = 0
  function configure(config) {
    if (JSON.stringify(settings) === JSON.stringify(config)) return
    clearInterval(timer)
    settings = config
    policy = null
    if (!config?.enabled) return
    const active = policy = createPolicy(config)
    let prev, busy = false
    async function tick() {
      if (busy) return
      busy = true
      const at = performance.now()
      try {
        const [cpu, memory, psi] = await Promise.all([
          sampleCpu(prev).catch(() => null), readMemory().catch(() => null),
          config.psi && PLATFORM === 'linux' ? readFile('/proc/pressure/memory', 'utf8').then(parsePressure).catch(() => null) : null,
        ])
        prev = cpu
        active.update({ cpu: cpu?.cpu.usagePercent, memory, psi }, at)
      } finally { busy = false }
    }
    timer = setInterval(tick, 1000)
    timer.unref()
    return tick()
  }
  return {
    configure,
    check(exec) {
      const denial = policy?.check(exec.definition?.origin?.name ?? exec.name, performance.now())
      if (denial) denied++
      return denial
    },
    snapshot: () => ({ ...(policy?.snapshot(performance.now()) ?? { status: 'off', reasons: [] }), denied }),
  }
}
