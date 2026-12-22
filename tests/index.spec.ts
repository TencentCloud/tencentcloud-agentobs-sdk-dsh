import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DshGenerateOptions, DshSession, DshSessionEvent, DshStreamChunk } from '../src/dsh-types.js'
import { apply } from '../src/index.js'
import { llmOptions, session, successfulStream, testConfig } from './helpers.js'

const mocks = vi.hoisted(() => {
  const coordinator = {
    start: vi.fn(),
    adoptSession: vi.fn(),
    disposeSession: vi.fn(),
    onSessionEvent: vi.fn(),
    interceptLlm: vi.fn(),
    closeAll: vi.fn(),
    shutdown: vi.fn(async () => undefined),
  }
  return {
    coordinator,
    DshClsCoordinator: vi.fn(function MockDshClsCoordinator() {
      return coordinator
    }),
  }
})

vi.mock('../src/coordinator.js', () => ({
  DshClsCoordinator: mocks.DshClsCoordinator,
}))

type Listener = (...args: never[]) => unknown

function testContext(existing: DshSession[] = []) {
  const listeners = new Map<string, Listener>()
  const disposeOrder: string[] = []
  let cleanup: (() => void | Promise<void>) | undefined
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }
  const context = {
    sessions: { list: vi.fn(() => existing) },
    logger,
    on: vi.fn((eventName: string, listener: Listener) => {
      listeners.set(eventName, listener)
      return vi.fn(() => disposeOrder.push(eventName))
    }),
    effect: vi.fn((factory: () => () => void | Promise<void>) => {
      cleanup = factory()
    }),
  }
  return {
    context: context as unknown as Context,
    disposeOrder,
    listeners,
    logger,
    runCleanup: async () => cleanup?.(),
  }
}

const ENV_KEYS = [
  'AGENTOBS_ENDPOINT', 'CLS_ENDPOINT',
  'AGENTOBS_TOPIC_ID', 'CLS_TOPIC_ID',
  'AGENTOBS_API_KEY', 'CLS_API_KEY',
  'AGENTOBS_SECRET_ID', 'CLS_SECRET_ID',
  'AGENTOBS_SECRET_KEY', 'CLS_SECRET_KEY',
  'AGENTOBS_UIN', 'CLS_UIN',
  'AGENTOBS_SERVICE_NAME', 'CLS_SERVICE_NAME',
  'OTEL_SERVICE_NAME', 'OTEL_RESOURCE_ATTRIBUTES',
] as const

beforeEach(() => {
  vi.clearAllMocks()
  for (const mock of Object.values(mocks.coordinator)) mock.mockReset()
  mocks.coordinator.shutdown.mockResolvedValue(undefined)
  for (const key of ENV_KEYS) vi.stubEnv(key, '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('plugin lifecycle', () => {
  it('does not create coordinator when collection is disabled', () => {
    const { context, logger } = testContext([session('existing')])

    apply(context, testConfig({ enabled: false }))

    expect(mocks.DshClsCoordinator).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith('[cls-dsh] collection is disabled')
  })

  it('warns and does not start when CLS config is incomplete', () => {
    const { context, logger } = testContext()

    apply(context, testConfig({
      endpoint: '',
      topicId: '',
      secretId: '',
      secretKey: '',
    }))

    expect(mocks.DshClsCoordinator).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('missing: AGENTOBS_ENDPOINT'))
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('export AGENTOBS_ENDPOINT'))
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('cordis.patch.yml'))
  })

  it('logs env conflict warnings with variable names only and prefers AGENTOBS_*', () => {
    vi.stubEnv('AGENTOBS_ENDPOINT', 'ap-shanghai.cls.tencentcs.com')
    vi.stubEnv('CLS_ENDPOINT', 'ap-guangzhou.cls.tencentcs.com')
    vi.stubEnv('AGENTOBS_API_KEY', 'secret-primary-key')
    vi.stubEnv('CLS_API_KEY', 'secret-legacy-key')
    const { context, logger } = testContext()

    apply(context, testConfig({
      endpoint: '',
      apiKey: '',
      secretId: '',
      secretKey: '',
    }))

    expect(mocks.DshClsCoordinator).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: 'ap-shanghai.cls.tencentcs.com',
        apiKey: 'secret-primary-key',
      }),
      logger,
    )
    expect(logger.warn).toHaveBeenCalledWith(
      '[cls-dsh] both AGENTOBS_ENDPOINT and CLS_ENDPOINT are set with different values, using AGENTOBS_ENDPOINT',
    )
    expect(logger.warn).toHaveBeenCalledWith(
      '[cls-dsh] both AGENTOBS_API_KEY and CLS_API_KEY are set with different values, using AGENTOBS_API_KEY',
    )
    const warnOutput = logger.warn.mock.calls.flat().join(' ')
    expect(warnOutput).not.toContain('secret-primary-key')
    expect(warnOutput).not.toContain('secret-legacy-key')
  })

  it('wires DSH events and shuts down in order', async () => {
    const existing = session('existing')
    const created = session('created')
    const { context, disposeOrder, listeners, logger, runCleanup } = testContext([existing])

    apply(context, testConfig())

    expect(mocks.DshClsCoordinator).toHaveBeenCalled()
    expect(mocks.coordinator.start).toHaveBeenCalled()
    expect(mocks.coordinator.adoptSession).toHaveBeenCalledWith(existing)

    const createdListener = listeners.get('session/created') as (value: DshSession) => void
    const eventListener = listeners.get('session/event') as (
      value: DshSession,
      event: DshSessionEvent,
    ) => void
    const disposedListener = listeners.get('session/disposed') as (value: DshSession) => void
    const streamListener = listeners.get('llm/stream') as (
      options: DshGenerateOptions,
      next: () => AsyncIterable<DshStreamChunk>,
    ) => AsyncIterable<DshStreamChunk>

    const observedEvent = { type: 'turn/start', data: { turn: 1 }, seq: 0, time: Date.now() }
    const options = llmOptions('created')
    const downstream = successfulStream()
    const observed = successfulStream()
    mocks.coordinator.interceptLlm.mockReturnValue(observed)

    createdListener(created)
    eventListener(created, observedEvent)
    disposedListener(created)
    const stream = streamListener(options, () => downstream)

    expect(mocks.coordinator.adoptSession).toHaveBeenCalledWith(created)
    expect(mocks.coordinator.onSessionEvent).toHaveBeenCalledWith(created, observedEvent)
    expect(mocks.coordinator.disposeSession).toHaveBeenCalledWith(created)
    expect(mocks.coordinator.interceptLlm).toHaveBeenCalledWith(options, expect.any(Function))
    expect(stream).toBe(observed)
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('[cls-dsh] loaded'))

    await runCleanup()

    expect(disposeOrder).toEqual([
      'llm/stream',
      'session/disposed',
      'session/event',
      'session/created',
    ])
    expect(mocks.coordinator.closeAll).toHaveBeenCalledOnce()
    expect(mocks.coordinator.shutdown).toHaveBeenCalledOnce()
  })

  it('degrades to a no-op when the CLS client cannot be initialized', () => {
    const { context, listeners, logger } = testContext([session('existing')])
    // The SDK validates its options in the constructor (e.g. an empty sourceIp),
    // and telemetry must not take the host process down with it.
    mocks.coordinator.start.mockImplementationOnce(() => {
      throw new Error('options sourceIp can not be empty')
    })

    expect(() => apply(context, testConfig())).not.toThrow()

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('failed to initialize the CLS client'),
    )
    // No listeners registered, so no span is produced by a client that cannot upload
    expect(listeners.size).toBe(0)
    expect(mocks.coordinator.adoptSession).not.toHaveBeenCalled()
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('[cls-dsh] loaded'))
  })

  it('isolates session and close failures while still shutting down', async () => {
    const { context, listeners, logger, runCleanup } = testContext()
    apply(context, testConfig())
    const current = session('failure')
    mocks.coordinator.adoptSession.mockImplementationOnce(() => {
      throw new Error('adopt failed')
    })
    mocks.coordinator.disposeSession.mockImplementationOnce(() => {
      throw new Error('dispose failed')
    })
    mocks.coordinator.closeAll.mockImplementationOnce(() => {
      throw new Error('close failed')
    })

    const createdListener = listeners.get('session/created') as (value: DshSession) => void
    const disposedListener = listeners.get('session/disposed') as (value: DshSession) => void
    createdListener(current)
    disposedListener(current)
    await runCleanup()

    expect(logger.warn).toHaveBeenCalledWith(
      '[cls-dsh] failed to adopt session failure: Error: adopt failed',
    )
    expect(logger.warn).toHaveBeenCalledWith(
      '[cls-dsh] failed to dispose session failure: Error: dispose failed',
    )
    expect(logger.warn).toHaveBeenCalledWith(
      '[cls-dsh] failed to close live spans: Error: close failed',
    )
    expect(mocks.coordinator.shutdown).toHaveBeenCalledOnce()
  })
})
