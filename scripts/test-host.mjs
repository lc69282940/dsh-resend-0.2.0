// Run with the target DSH runtime and DSH_INSTALL_DIR set to its CLI package.
// Electron Desktop requires ELECTRON_RUN_AS_NODE=1. No profile is booted.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const install = process.env.DSH_INSTALL_DIR
assert.ok(install && isAbsolute(install), 'Set DSH_INSTALL_DIR to the target DSH package directory')
const manifestPath = join(install, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
assert.equal(manifest.name, '@deepseek-ai/dsh')
assert.equal(manifest.version, '0.2.2-rc.5')
process.env.DSH_RESEND_BREADCRUMB = ''
const require = createRequire(manifestPath)
const importHost = (name) => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href)
if (!process.versions.electron) process.env.DSH_SESSION_MODULE = require.resolve('@deepseek-ai/dsh-session')
else delete process.env.DSH_SESSION_MODULE // Also exercise ordinary packaged runtime discovery.

const [{ Context }, sessionRuntime, { SessionProjectionRegistry }, { TokenMeter }, { WebServer }, connection, codec, resend] =
  await Promise.all([
    importHost('cordis'), importHost('dsh-session'), importHost('dsh-session-projection'),
    importHost('dsh-token-meter'), importHost('dsh-host-webserver'), importHost('dsh-client-connection'),
    importHost('dsh-session-format-v3-to-v4'), import('../lib/index.js'),
  ])
const { SessionStore, SessionId, KNOWN_SESSION_EVENT_TYPES } = sessionRuntime
const ctx = new Context()
const mounts = []
function mount(plugin, config) {
  const fiber = ctx.plugin(plugin, config)
  mounts.push(fiber)
  return fiber
}

const text = (value) => [{ type: 'text', text: value }]
function addRound(session, turn, prompt, reply) {
  session.append('turn/start', { turn })
  const user = session.append('user/message', {
    role: 'user', id: `user-${turn}`, source: { kind: 'user', rpcId: `fixture-${turn}` }, content: text(prompt),
  }, { surfaceOp: 'append' })
  session.append('step/start', { turn, step: 1 })
  const assistant = session.append('assistant/message', {
    turn, step: 1, stream: [], message: {
      role: 'assistant', id: `assistant-${turn}`, source: { kind: 'model', provider: 'fixture', model: 'offline' }, content: text(reply),
    },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  const tail = session.append('turn/end', { turn })
  return { user, assistant, tail }
}

try {
  await mount(SessionStore)
  await mount(SessionProjectionRegistry)
  await mount(TokenMeter)
  await mount(WebServer, { host: '127.0.0.1', port: 0 })
  await mount({ apply(child) {
    child.provide('credentials', { modifyRecord: (_key, transition) => transition(undefined) })
  } })
  await mount(connection)
  await mount({ inject: ['webServer', 'connection'], apply(child) {
    child.effect(() => child.webServer.register({
      kind: 'exact', path: '/', handler(request, response) {
        if (child.connection.authorizeIndex(request, response)) response.end()
      },
    }))
  } })
  const login = await fetch(ctx.connection.authenticatedUrl(ctx.webServer.getOrigin()), { redirect: 'manual' })
  assert.equal(login.status, 303)
  const cookie = login.headers.get('set-cookie')?.split(';', 1)[0]
  assert.ok(cookie)
  const session = ctx.sessions.create(SessionId('resend-host-test'), { meta: { delegationDepth: 0 } })
  const first = addRound(session, 1, 'First prompt', 'Original reply')
  const second = addRound(session, 2, 'Second prompt', 'Untouched reply')
  const followups = []
  const agent = { status: 'idle', followup(message) { followups.push(message) } }
  await mount({ apply(child) { child.provide('agents', { get: (id) => id === session.id ? agent : undefined }) } })
  const owner = await mount(resend)
  const target = `${ctx.webServer.getOrigin()}${resend.ROUTE_PREFIX}`
  async function invoke(op, params = {}, expectedStatus = 200) {
    const response = await fetch(`${target}/${op}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ sessionId: session.id, ...params }),
    })
    const body = await response.json()
    assert.equal(response.status, expectedStatus, JSON.stringify(body))
    if (expectedStatus === 200) assert.equal(body.ok, true, JSON.stringify(body))
    return body.value ?? body.error
  }
  const beforeAdmission = session.seq
  const rejected = await fetch(`${target}/inspect`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: session.id, seq: first.assistant.seq }),
  })
  assert.equal(rejected.status, 401)
  await rejected.text()
  const refusedOrigin = await fetch(`${target}/status`, {
    method: 'POST', headers: { Cookie: cookie, Origin: 'https://example.invalid' },
  })
  assert.equal(refusedOrigin.status, 403)
  await refusedOrigin.text()
  assert.equal(session.seq, beforeAdmission)
  assert.deepEqual(await invoke('status'), { version: 2, sessionFormatVersion: 4, runtimeValidated: true })
  assert.equal((await invoke('inspect', { seq: first.tail.seq, kind: 'assistant' })).text, 'Original reply')

  const updates = []
  ctx.on('session/event', (current, event) => {
    if (current === session && event.type === 'compaction/prune') {
      updates.push({ audit: event.seq, carrier: current.eventAt(event.seq + 1), publishing: current.currentBatchPublication?.seq })
    }
  })
  const checkpoint = ctx.on('session/flush', (current) => {
    // Exercise the actual target V4 codec plus full artifact validation during the host's flush barrier.
    for (const event of current.snapshotEvents()) codec.releasedV4SessionFormatCodec.encodeEvent(event)
    codec.restoreReleasedV4Artifact({
      header: current.header, inheritedEventCount: current.inheritedEventCount, events: current.snapshotEvents(),
    }, KNOWN_SESSION_EVENT_TYPES)
  })
  const edit = await invoke('editReply', { seq: first.assistant.seq, text: 'Edited reply' })
  assert.equal(edit.resent, false)
  assert.equal(followups.length, 0)
  assert.deepEqual(session.surface.nodes, [first.user.seq, edit.replacementSeq, second.user.seq, second.assistant.seq])
  assert.deepEqual(session.eventAt(edit.replacementSeq).sourceEventSeqs, [edit.auditSeq, first.assistant.seq])
  assert.equal(session.eventAt(first.assistant.seq).data.message.content[0].text, 'Original reply')
  assert.equal((await invoke('inspect', { seq: first.assistant.seq })).text, 'Edited reply')
  const regenerate = await invoke('regenerate', { seq: first.tail.seq })
  assert.deepEqual(followups.map((message) => message.content[0].text), ['First prompt'])
  assert.equal(regenerate.shadowed, 2)
  assert.deepEqual(session.surface.nodes, [regenerate.replacementSeq, second.user.seq, second.assistant.seq])
  for (const update of updates) {
    assert.equal(update.publishing, update.audit)
    assert.equal(update.carrier.seq, update.audit + 1)
  }
  assert.equal(updates.length, 2)
  const marks = await invoke('marks')
  assert.deepEqual(marks.markers.map(({ kind, active }) => [kind, active]), [['editReply', false], ['regenerate', true]])
  const beforeRejected = session.seq
  assert.equal((await invoke('regenerate', { seq: first.tail.seq }, 400)).code, 'span-not-on-surface')
  assert.equal(session.seq, beforeRejected)

  await checkpoint()
  const beforeUnpersisted = session.seq
  assert.equal((await invoke('editAndResend', { seq: second.user.seq, text: 'Do not send' }, 400)).code, 'flush-failed')
  assert.equal(session.seq, beforeUnpersisted + 2)
  assert.equal(followups.length, 1)
  await owner.dispose()
  const absent = await fetch(`${target}/status`, { method: 'POST', headers: { Cookie: cookie } })
  assert.equal(absent.status, 404)
  await absent.text()
  const replacementOwner = await mount(resend)
  await owner.dispose()
  assert.equal((await invoke('status')).runtimeValidated, true)
  await replacementOwner.dispose()
  console.log('Host integration passed against DSH 0.2.2-rc.5')
} finally {
  for (const fiber of mounts.reverse()) await fiber.dispose()
}
