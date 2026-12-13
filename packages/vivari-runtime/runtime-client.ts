import type { KernelBridge } from '@vivari/core'
import type { ComputerProjectSnapshot } from './src/source-contract.ts'

interface Task { id: string; source: string; timeoutMs: number }
interface RuntimeOptions {
  bridge: KernelBridge
  root: string
  signal: AbortSignal
  request(operation: 'poll' | 'output' | 'complete', body?: unknown): Promise<unknown>
  snapshot(): Promise<ComputerProjectSnapshot>
  status(state: 'running' | 'saved' | 'blocked', message: string): void
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** Uses the pinned original kernel protocol, not a second runtime or filesystem. */
export async function connectBrowserRuntime(options: RuntimeOptions): Promise<void> {
  let active: { id: string; abort: AbortController; done: Promise<void> } | undefined
  let finishing = false
  const execute = async (task: Task, signal: AbortSignal) => {
    options.status('running', 'Computer is executing in this browser…')
    await options.snapshot()
    const execId = 1_000_000_000 + crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000_000
    let output = Promise.resolve()
    let outputFailure: unknown
    let outputBytes = 0
    let finish!: (code: number) => void
    let fail!: (error: unknown) => void
    const exit = new Promise<number>((resolve, reject) => { finish = resolve; fail = reject })
    const kill = () => { options.bridge.post('proc-kill', { execId }); fail(new Error('Browser execution cancelled or disconnected')) }
    const offOutput = options.bridge.on('proc-out', message => {
      if (message.execId !== execId || typeof message.chunk !== 'string') return
      const text = message.chunk
      outputBytes += new TextEncoder().encode(text).byteLength
      if (outputBytes > 65536) { kill(); return }
      const stream = message.stream === 'stderr' ? 'stderr' : 'stdout'
      output = output.then(async () => { await options.request('output', { id: task.id, stream, text }) })
        .catch(error => { outputFailure = error; kill() })
    })
    const offExit = options.bridge.on('proc-exit', message => {
      if (message.execId === execId && typeof message.code === 'number') finish(message.code)
    })
    signal.addEventListener('abort', kill, { once: true })
    const timer = setTimeout(kill, task.timeoutMs)
    try {
      signal.throwIfAborted()
      options.bridge.post('proc-spawn', { execId, command: 'sh', args: ['-c', task.source], cwd: options.root })
      const code = await exit
      await output
      if (outputFailure) throw outputFailure
      signal.throwIfAborted()
      const snapshot = await options.snapshot()
      signal.throwIfAborted()
      finishing = true
      await options.request('complete', { id: task.id, code, snapshot })
      options.status('saved', `Computer execution exited ${code}; source saved. Reopen from DSH for another run.`)
    } finally {
      clearTimeout(timer); offOutput(); offExit(); signal.removeEventListener('abort', kill)
    }
  }
  try {
    while (!options.signal.aborted) {
      let value: unknown
      try { value = await options.request('poll') }
      catch (error) { if (finishing && active) { await active.done; return }; throw error }
      if (!record(value)) throw Error('Invalid Computer runtime response')
      if (active && !finishing && value.activeId !== active.id) active.abort.abort()
      if (record(value.task)) {
        const task = value.task
        if (active || typeof task.id !== 'string' || typeof task.source !== 'string'
          || typeof task.timeoutMs !== 'number') throw Error('Invalid Computer execution task')
        const abort = new AbortController()
        const done = execute({ id: task.id, source: task.source, timeoutMs: task.timeoutMs }, AbortSignal.any([abort.signal, options.signal]))
          .catch(error => { options.status('blocked', error instanceof Error ? `${error.message}. Browser draft kept.` : 'Execution failed; browser draft kept.') })
        active = { id: task.id, abort, done }
      }
      if (active) {
        const done = await Promise.race([active.done.then(() => true), new Promise<false>(resolve => setTimeout(() => resolve(false), 500))])
        if (done) return
      } else await new Promise(resolve => setTimeout(resolve, 500))
    }
  } finally {
    active?.abort.abort()
    await active?.done
  }
}
