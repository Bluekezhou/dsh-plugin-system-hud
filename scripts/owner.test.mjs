import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'

test('HUD rejects shared and unidentified peers before handling any endpoint', async t => {
  let route
  const scope = {
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') t.after(dispose) },
    inject(_deps, fn) { fn(scope) },
    webServer: { register(value) { route = value } },
  }
  apply(scope, {})
  assert.equal(route.auth, 'required')
  for (const kind of ['owner', 'guest']) {
    let status
    await route.handler({method: 'GET'}, {writeHead(code) { status = code }, end() {}}, {principal: {kind}})
    assert.equal(status, kind === 'owner' ? 405 : 403)
  }
  for (const peer of [undefined, null, {}, {principal: {}}]) {
    let status
    await route.handler({method: 'POST', url: '/system-hud/save-config'}, {writeHead(code) { status = code }, end() {}}, peer)
    assert.equal(status, 403)
  }
})
