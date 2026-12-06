import { afterEach, describe, expect, it, vi } from 'vitest'
import { once } from 'node:events'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { Context, FiberState, Service } from 'cordis'
import { WebSocket, WebSocketServer } from 'ws'
import * as ob11Plugin from '../../src/index'
import Onebot11Adapter from '../../src/adapter'
import { BaseAction } from '../../src/protocol'
import { OB11WebSocketReverse } from '../../src/connect/ws'

const disposers: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
})

async function freePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}

async function canBind(port: number): Promise<boolean> {
  const server = createServer()
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => resolve())
    })
    return true
  } catch {
    return false
  } finally {
    if (server.listening) {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }
}

async function createRuntimeContext() {
  const ctx = new Context()
  const services = [
    'ntMsgApi', 'ntFileApi', 'ntFriendApi', 'ntGroupApi',
    'ntUserApi', 'ntWebApi', 'ntSystemApi', 'store',
    'app', 'qqProtocol', 'timer', 'config',
  ] as const
  for (const name of services) {
    class Stub extends Service {
      constructor(c: Context) {
        super(c, name)
      }
    }
    if (name === 'qqProtocol') {
      ;(Stub.prototype as any).selfInfo = { uin: '12345', uid: 'u_12345', online: true }
    }
    if (name === 'app') {
      ;(Stub.prototype as any).sendMessage = vi.fn(async () => ({
        msgId: '1', msgSeq: 1, msgRandom: 1, peerUid: '123456', senderUid: 'u_12345', chatType: 2,
      }))
    }
    if (name === 'store') {
      ;(Stub.prototype as any).createMsgShortId = vi.fn(() => 42)
    }
    if (name === 'timer') {
      ;(Stub.prototype as any).interval = (fn: () => void, ms: number) => {
        const timer = setInterval(fn, ms)
        return () => clearInterval(timer)
      }
      ;(Stub.prototype as any).timeout = (fn: () => void, ms: number) => {
        const timer = setTimeout(fn, ms)
        return () => clearTimeout(timer)
      }
    }
    if (name === 'config') {
      ;(Stub.prototype as any).version = '9.test'
      ;(Stub.prototype as any).get = () => ({})
    }
    await ctx.plugin(Stub)
  }
  ctx.mixin('timer', ['interval', 'timeout'])
  return ctx
}

const baseCommon = {
  enable: true,
  token: '',
  messageFormat: 'array' as const,
  reportSelfMessage: false,
  reportOfflineMessage: false,
  debug: false,
}

describe('OneBot 11 adapter lifecycle & inactive context guards', () => {
  it('rejects invalid ws-reverse config before starting any earlier ws server', async () => {
    const ctx = await createRuntimeContext()
    const port = await freePort()
    const fiber = ctx.plugin(ob11Plugin, {
      connect: [
        { ...baseCommon, type: 'ws', host: '127.0.0.1', port, heartInterval: 60000 },
        { ...baseCommon, type: 'ws-reverse', url: '', heartInterval: 60000 },
      ],
    })
    disposers.push(() => fiber.dispose())
    await expect(fiber).rejects.toThrow('连接地址')
    expect(fiber.state).toBe(FiberState.FAILED)
    expect(await canBind(port)).toBe(true)
  })

  it('rolls back already-started connections when a later connection throws during Service.init', async () => {
    const ctx = await createRuntimeContext()
    const port = await freePort()
    const startSpy = vi.spyOn(OB11WebSocketReverse.prototype, 'start').mockImplementationOnce(() => {
      throw new Error('simulated transport startup failure')
    })
    disposers.push(() => startSpy.mockRestore())

    const fiber = ctx.plugin(Onebot11Adapter, {
      enable: true,
      connect: [
        { ...baseCommon, type: 'ws', host: '127.0.0.1', port, heartInterval: 60000 },
        { ...baseCommon, type: 'ws-reverse', url: 'ws://127.0.0.1:9', heartInterval: 60000 },
      ],
    })
    disposers.push(() => fiber.dispose())
    await expect(fiber).rejects.toThrow('simulated transport startup failure')
    expect(fiber.state).toBe(FiberState.FAILED)
    // Port bound by connect[0] must have been released on rollback, not left running as a zombie server
    expect(await canBind(port)).toBe(true)
  })

  it('rolls back an earlier ws server when a later http listener fails with EADDRINUSE', async () => {
    const ctx = await createRuntimeContext()
    const wsPort = await freePort()
    const blocker = createServer()
    blocker.listen(0, '127.0.0.1')
    await once(blocker, 'listening')
    disposers.push(() => new Promise<void>(resolve => blocker.close(() => resolve())))
    const occupiedPort = (blocker.address() as AddressInfo).port

    const fiber = ctx.plugin(Onebot11Adapter, {
      enable: true,
      connect: [
        { ...baseCommon, type: 'ws', host: '127.0.0.1', port: wsPort, heartInterval: 60000 },
        { ...baseCommon, type: 'http', host: '127.0.0.1', port: occupiedPort },
      ],
    })
    disposers.push(() => fiber.dispose())
    await expect(fiber).rejects.toThrow(/EADDRINUSE/)
    expect(fiber.state).toBe(FiberState.FAILED)
    expect(await canBind(wsPort)).toBe(true)
  })

  it('does not throw synchronously when OB11WebSocketReverse starts directly with an invalid url', async () => {
    const ctx = await createRuntimeContext()
    const transport = new OB11WebSocketReverse(ctx, {
      ...baseCommon,
      type: 'ws-reverse',
      url: '',
      heartInterval: 60000,
      actionMap: new Map(),
    })
    disposers.push(() => transport.stop())
    expect(() => transport.start()).not.toThrow()
  })

  it('handles stale and in-flight actions cleanly when the adapter fiber is disposed', async () => {
    const ctx = await createRuntimeContext()
    const port = await freePort()
    const fiber = ctx.plugin(Onebot11Adapter, {
      enable: true,
      connect: [
        { ...baseCommon, type: 'ws', host: '127.0.0.1', port, heartInterval: 60000 },
      ],
    })
    await fiber
    const adapter = ctx.get('onebot')!
    const sendGroupAction = adapter.actionMap.get('send_group_msg')!

    let release!: () => void
    const started = new Promise<void>(resolve => { release = resolve })
    let resume!: () => void
    const gate = new Promise<void>(resolve => { resume = resolve })

    class SlowSendAction extends BaseAction<Record<string, unknown>, { ok: boolean }> {
      actionName = 'slow_send_test'
      protected async _handle() {
        release()
        await gate
        // Mirrors SendMsg.ts:42 accessing ctx.app after an async step
        await (this.ctx as any).app.sendMessage()
        return { ok: true }
      }
    }
    // `ctx.get('onebot')` returns a Cordis tracker whose `.ctx` is the caller's root ctx;
    // actions built inside Onebot11Adapter's constructor bind to the adapter's own `fiber.ctx`.
    const slowAction = new SlowSendAction({ ctx: fiber.ctx })
    const inFlight = slowAction.websocketHandle({}, 'echo-inflight', { messageFormat: 'array', debug: false })
    await started

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api`)
    disposers.push(() => ws.terminate())
    await once(ws, 'open')
    const closed = once(ws, 'close')

    await fiber.dispose()
    await closed
    expect(await canBind(port)).toBe(true)

    // Resume the in-flight action after fiber.committed is cleared
    resume()
    expect(await inFlight).toMatchObject({
      status: 'failed',
      retcode: 1200,
      message: 'OneBot 11 服务已停止',
      echo: 'echo-inflight',
    })

    // Calling a stale action reference after dispose also returns a clean stopped error
    expect(await sendGroupAction.websocketHandle(
      { group_id: 123456, message: 'hi' },
      'echo-stale',
      { messageFormat: 'array', debug: false },
    )).toMatchObject({
      status: 'failed',
      retcode: 1200,
      message: 'OneBot 11 服务已停止',
      echo: 'echo-stale',
    })

    // Dispatching/emitting events after dispose does not touch inactive ctx.qqProtocol
    expect(() => adapter.dispatch({ post_type: 'notice', notice_type: 'test' } as any)).not.toThrow()
  })

  it('terminates reverse WS on dispose and ignores events without touching inactive services', async () => {
    const ctx = await createRuntimeContext()
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    disposers.push(() => new Promise<void>(resolve => {
      for (const client of server.clients) client.terminate()
      server.close(() => resolve())
    }))
    if (!server.address()) await once(server, 'listening')
    const port = (server.address() as AddressInfo).port
    const connected = once(server, 'connection')

    const fiber = ctx.plugin(Onebot11Adapter, {
      enable: true,
      connect: [
        { ...baseCommon, type: 'ws-reverse', url: `ws://127.0.0.1:${port}`, heartInterval: 60000 },
      ],
    })
    await fiber
    const [peer] = await connected as [WebSocket]
    const peerClosed = once(peer, 'close')
    const reverseTransport = ((ctx.get('onebot') as any).connect as OB11WebSocketReverse[])[0]

    await fiber.dispose()
    await peerClosed
    // Calling emitEvent directly on the stopped transport with an inactive Cordis ctx must not throw
    await expect(reverseTransport.emitEvent({ post_type: 'notice', getSummaryEventName: () => 'notice' } as any)).resolves.toBeUndefined()
  })
})
