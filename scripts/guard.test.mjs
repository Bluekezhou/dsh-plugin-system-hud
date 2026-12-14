import test from 'node:test'
import assert from 'node:assert/strict'
import { createGuard, createPolicy, memoryPercent, parsePressure } from '../lib/guard.js'
import { DEFAULTS, sanitizeConfig } from '../lib/index.js'

const config = { ...DEFAULTS.guard, enabled: true }

test('old configs stay opt-in; reject invalid values', () => {
  assert.equal(sanitizeConfig({}).guard.enabled, false)
  assert.deepEqual(sanitizeConfig({ guard: { enabled: 'true', cpu: 1, memory: 200, other: true } }).guard, DEFAULTS.guard)
  assert.equal(sanitizeConfig({ guard: { memory: 88 } }).guard.memory, 88)
})

test('memory PSI uses full avg10 only, memory accounts for available and file cache', () => {
  assert.equal(parsePressure('some avg10=60.23\nfull avg10=12.34 avg60=2'), 12.34)
  for (const text of ['', 'some avg10=20', 'full avg10=123', 'full avg10=NaN']) assert.equal(parsePressure(text), null)
  assert.equal(memoryPercent({}, null), null)
  const host = { totalBytes: 1000, availableBytes: 300 }
  assert.equal(memoryPercent(host, { limitBytes: 100, usedBytes: 99, cacheBytes: 40 }), 70)
  assert.equal(memoryPercent(host, { limitBytes: 100, usedBytes: 99, cacheBytes: 2 }), 97)
})

test('CPU must remain high for 15s; recovery requires 10s below the lower limit', () => {
  const p = createPolicy(config)
  const cpu = (sec, value) => p.update({ cpu: value }, sec * 1000)
  cpu(0, 99); cpu(1, 90)
  for (let i = 2; i <= 16; i++) cpu(i, 95)
  assert.equal(p.snapshot(16000).status, 'warning')
  assert.equal(p.check('bash', 16000), undefined)
  cpu(17, 95)
  assert.match(p.check('bash', 17000), /cpu 95/)
  cpu(18, 89); cpu(19, 90)
  for (let i = 20; i <= 29; i++) cpu(i, 80)
  assert.match(p.check('bash', 29000), /recovering/)
  cpu(30, 80)
  assert.equal(p.snapshot(30000).status, 'normal')
})

test('independent triggers, missing data, and explicit tool groups', () => {
  const p = createPolicy(config)
  p.update({ memory: 95, psi: 10 }, 0)
  for (const name of ['bash', 'sudo', 'subagent', 'subagent_cli', 'subagent_droid', 'workflow', 'subagent_fork']) {
    assert.match(p.check(name, 0), /memory 95.*psi 10/)
  }
  for (const name of ['read', 'grep', 'glob', 'job_list', 'job_kill', 'ask_user_question']) assert.equal(p.check(name, 0), undefined)
  p.update({ memory: null, psi: 12 }, 3000)
  assert.deepEqual(p.snapshot(4000).reasons, ['psi'])
  assert.equal(p.check('bash', 7000), undefined)
  assert.equal(p.snapshot(7000).status, 'unavailable')
  const search = createPolicy({ ...config, psi: false, shell: false, agents: false, search: true })
  search.update({ psi: 45, memory: 10 }, 0)
  assert.equal(search.check('grep', 0), undefined)
  search.update({ memory: 98 }, 1000)
  assert.match(search.check('glob', 1000), /memory/)
  assert.equal(search.check('bash', 1000), undefined)
  assert.equal(search.check('workflow', 1000), undefined)
})

test('background guard without UI counts denials, respects origin and disables immediately', async t => {
  const guard = createGuard({ readMemory: async () => 98 })
  t.after(() => guard.configure(null))
  guard.configure(DEFAULTS.guard)
  assert.equal(guard.snapshot().status, 'off')
  await guard.configure({ ...config, psi: false })
  assert.equal(guard.snapshot().status, 'blocked')
  assert.match(guard.check({ name: 'wrapped', definition: { origin: { name: 'bash' } } }), /memory/)
  assert.equal(guard.check({ name: 'job_kill' }), undefined)
  assert.equal(guard.snapshot().denied, 1)
  guard.configure(DEFAULTS.guard)
  assert.equal(guard.check({ name: 'bash' }), undefined)
})
