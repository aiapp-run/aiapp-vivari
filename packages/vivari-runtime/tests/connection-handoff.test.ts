import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CONNECTION_HANDOFF_REQUEST_TYPE,
  CONNECTION_HANDOFF_RESPONSE_TYPE,
  isConnectionHandoffRequest,
  parseConnectionHandoffResponse,
  receiveEmbeddedConnectionKey,
  type ConnectionHandoffWindowFace,
} from '../src/connection-handoff.ts'

const KEY = 'a'.repeat(64)
const ORIGIN = 'https://receiver.dsh.test'
const FAIL_CLOSED = 'Reconnect this runtime from the local chat workspace'

interface HandoffWindowFace extends ConnectionHandoffWindowFace {
  postMessage(message: unknown, targetOrigin: string): void
}

interface HandoffHarness {
  readonly win: ConnectionHandoffWindowFace
  readonly parentWindow: { readonly postMessage: (message: unknown, targetOrigin: string) => void }
  readonly sentToParent: ReadonlyArray<{ readonly message: unknown; readonly targetOrigin: string }>
  readonly postedToSelf: ReadonlyArray<{ readonly message: unknown; readonly targetOrigin: string }>
  dispatch(init: { data: unknown; origin?: string; source?: unknown }): void
  listenerCount(): number
}

function harness({ embedded = true, origin = ORIGIN }: { embedded?: boolean; origin?: string } = {}): HandoffHarness {
  const listeners = new Set<(event: MessageEvent) => void>()
  const sentToParent: Array<{ message: unknown; targetOrigin: string }> = []
  const postedToSelf: Array<{ message: unknown; targetOrigin: string }> = []
  const parentWindow = {
    postMessage(message: unknown, targetOrigin: string): void {
      sentToParent.push({ message, targetOrigin })
    },
  }
  const faces: { self: ConnectionHandoffWindowFace | null } = { self: null }
  const win: HandoffWindowFace = {
    get parent(): unknown {
      return embedded ? parentWindow : faces.self
    },
    origin,
    addEventListener: (_type, listener) => {
      listeners.add(listener)
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener)
    },
    postMessage(message: unknown, targetOrigin: string): void {
      postedToSelf.push({ message, targetOrigin })
    },
  }
  faces.self = win
  return {
    win,
    parentWindow,
    sentToParent,
    postedToSelf,
    dispatch: (init) => {
      const event = new MessageEvent('message', { data: init.data, origin: init.origin ?? ORIGIN })
      if (init.source !== undefined) Object.defineProperty(event, 'source', { value: init.source })
      for (const listener of [...listeners]) listener(event)
    },
    listenerCount: () => listeners.size,
  }
}

const answer = (connection: string): unknown => ({ type: CONNECTION_HANDOFF_RESPONSE_TYPE, connection })

test('requests the key once from the parent and accepts exactly one conforming answer', async () => {
  const h = harness()
  const pending = receiveEmbeddedConnectionKey(h.win, 200)
  assert.deepEqual(h.sentToParent, [{ message: { type: CONNECTION_HANDOFF_REQUEST_TYPE }, targetOrigin: ORIGIN }])
  h.dispatch({ data: answer(KEY), origin: ORIGIN, source: h.parentWindow })
  assert.equal(await pending, KEY)
  assert.equal(h.listenerCount(), 0, 'the handoff listener must detach after the key arrives')
})

test('accepts the first conforming answer and ignores any later one', async () => {
  const h = harness()
  const pending = receiveEmbeddedConnectionKey(h.win, 200)
  h.dispatch({ data: answer('b'.repeat(64)), source: h.parentWindow })
  h.dispatch({ data: answer('c'.repeat(64)), source: h.parentWindow })
  assert.equal(await pending, 'b'.repeat(64))
  assert.equal(h.listenerCount(), 0)
})

test('ignores answers from a foreign origin and fails closed at the bounded wait', async () => {
  const h = harness()
  const pending = receiveEmbeddedConnectionKey(h.win, 60)
  h.dispatch({ data: answer(KEY), origin: 'https://evil.test', source: h.parentWindow })
  await assert.rejects(pending, new RegExp(FAIL_CLOSED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.equal(h.listenerCount(), 0, 'the handoff listener must detach on timeout too')
})

test('ignores answers whose source is not the parent window and fails closed', async () => {
  const h = harness()
  const pending = receiveEmbeddedConnectionKey(h.win, 60)
  const outsider = { postMessage: (_message: unknown, _targetOrigin: string) => undefined }
  h.dispatch({ data: answer(KEY), source: outsider })
  h.dispatch({ data: answer(KEY) })
  await assert.rejects(pending, new RegExp(FAIL_CLOSED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

test('ignores answers whose connection is not 64 lowercase hex and fails closed', async () => {
  const h = harness()
  const pending = receiveEmbeddedConnectionKey(h.win, 60)
  for (const bad of ['A'.repeat(64), 'a'.repeat(63), `${KEY} `, 'short', 12345, null]) {
    h.dispatch({ data: { type: CONNECTION_HANDOFF_RESPONSE_TYPE, connection: bad }, source: h.parentWindow })
  }
  h.dispatch({ data: { unexpected: true }, source: h.parentWindow })
  await assert.rejects(pending, new RegExp(FAIL_CLOSED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

test('fails closed immediately when the receiver is not embedded', async () => {
  const h = harness({ embedded: false })
  await assert.rejects(receiveEmbeddedConnectionKey(h.win, 5_000), new RegExp(FAIL_CLOSED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.equal(h.sentToParent.length, 0, 'a top-level receiver must not post a handoff request')
  assert.equal(h.postedToSelf.length, 0, 'a top-level window with a working postMessage must not see any handoff request')
})

test('keeps waiting through invalid noise and accepts a later conforming answer', async () => {
  const h = harness()
  const pending = receiveEmbeddedConnectionKey(h.win, 200)
  h.dispatch({ data: answer(KEY), origin: 'https://evil.test', source: h.parentWindow })
  const outsider = { postMessage: (_message: unknown, _targetOrigin: string) => undefined }
  h.dispatch({ data: answer(KEY), source: outsider })
  h.dispatch({ data: answer(KEY) })
  h.dispatch({ data: { type: CONNECTION_HANDOFF_RESPONSE_TYPE, connection: 'short' }, source: h.parentWindow })
  h.dispatch({ data: { unrelated: true }, source: h.parentWindow })
  h.dispatch({ data: answer('b'.repeat(64)), origin: ORIGIN, source: h.parentWindow })
  assert.equal(await pending, 'b'.repeat(64), 'a conforming answer arriving after invalid noise must still resolve')
  assert.equal(h.listenerCount(), 0)
})

test('the response parser accepts only the exact response shape', () => {
  assert.deepEqual(parseConnectionHandoffResponse(answer(KEY)), { type: CONNECTION_HANDOFF_RESPONSE_TYPE, connection: KEY })
  for (const bad of [
    undefined,
    null,
    'response',
    {},
    { type: CONNECTION_HANDOFF_RESPONSE_TYPE },
    { type: CONNECTION_HANDOFF_RESPONSE_TYPE, connection: 'a'.repeat(63) },
    { type: CONNECTION_HANDOFF_RESPONSE_TYPE, connection: 'A'.repeat(64) },
    { type: CONNECTION_HANDOFF_REQUEST_TYPE, connection: KEY },
  ]) {
    assert.equal(parseConnectionHandoffResponse(bad), null, JSON.stringify(bad) ?? 'undefined')
  }
})

test('the request guard accepts only the exact request type', () => {
  assert.equal(isConnectionHandoffRequest({ type: CONNECTION_HANDOFF_REQUEST_TYPE }), true)
  assert.equal(isConnectionHandoffRequest({ type: CONNECTION_HANDOFF_RESPONSE_TYPE }), false)
  assert.equal(isConnectionHandoffRequest({}), false)
  assert.equal(isConnectionHandoffRequest(null), false)
  assert.equal(isConnectionHandoffRequest('request'), false)
})
