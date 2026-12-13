import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { connectLocalRuntimeChannel, serveLocalRuntimeChannel } from '../src/local-channel.ts'

const id = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')

test('local channel round-trips source operations without HTTP or opener', async () => {
  const key = id()
  const calls: unknown[] = []
  const server = serveLocalRuntimeChannel(key, async (operation, body) => {
    calls.push([operation, body])
    return { snapshot: 'synthetic' }
  })
  const client = connectLocalRuntimeChannel(key, new AbortController().signal, 1000)
  try {
    assert.deepEqual(await client.request('read'), { snapshot: 'synthetic' })
    assert.deepEqual(calls, [['read', undefined]])
  } finally { client.close(); server.close() }
})

test('local channel does not send internal failure details', async () => {
  const key = id()
  const server = serveLocalRuntimeChannel(key, async () => { throw Error('synthetic-private-content') })
  const client = connectLocalRuntimeChannel(key, new AbortController().signal, 1000)
  try { await assert.rejects(client.request('poll'), /^Error: Local runtime request failed$/) }
  finally { client.close(); server.close() }
})

test('unrelated channel cannot receive a reply; timeout and abort release callers', async () => {
  const server = serveLocalRuntimeChannel(id(), async () => 'not visible')
  const abort = new AbortController()
  const client = connectLocalRuntimeChannel(id(), abort.signal, 20)
  try {
    await assert.rejects(client.request('read'), /did not respond/)
    const pending = client.request('poll')
    abort.abort()
    await assert.rejects(pending, /connection closed/)
    await assert.rejects(client.request('poll'), /connection closed/)
    assert.throws(() => connectLocalRuntimeChannel('not-a-capability', new AbortController().signal), /Invalid/)
  } finally { client.close(); server.close() }
})
