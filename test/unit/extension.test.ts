import { afterEach, describe, expect, it, vi } from 'vitest'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { Context } from 'cordis'
import { WebSocket } from 'ws'
import { ChatType, ElementType, SendElement, type Peer, type RawMessage } from '@luckylillia-dev/plugin-nt-protocol/api'
import Onebot11Adapter from '../../src/adapter'
import {
  BaseAction,
  OB11Entities,
  Schema,
  decodeCQCode,
  encodeCQCode,
  transformIncomingSegments,
  transformOutgoingSegments,
} from '../../src/api'
import type { OB11Config } from '../../src/config'

const cleanups: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

function createMockServices() {
  const sentMessages: { peer: Peer; elements: unknown[]; deleteAfterSentFiles: string[] }[] = []
  return {
    sentMessages,
    services: {
      ntMsgApi: {},
      ntFileApi: {},
      ntFriendApi: { isFriend: vi.fn(async () => true), getFriendByUid: vi.fn(async () => ({ nick: 'friend' })) },
      ntGroupApi: {
        getGroupMemberOrFromMessage: vi.fn(async () => ({ nick: 'nick', level: 1, specialTitle: '' })),
      },
      ntUserApi: { getUidByUin: vi.fn(async (uin: number) => `u_${uin}`) },
      ntWebApi: {},
      ntSystemApi: {},
      store: { createMsgShortId: vi.fn(() => 1001) },
      app: {
        sendMessage: vi.fn(async (_ctx: Context, peer: Peer, elements: unknown[], deleteAfterSentFiles: string[] = []) => {
          sentMessages.push({ peer, elements, deleteAfterSentFiles })
          return { msgId: 'm1', msgSeq: 1, msgRandom: 1, peerUid: peer.peerUid, senderUid: 'self', chatType: peer.chatType }
        }),
      },
      qqProtocol: { selfInfo: { uin: '12345', uid: 'u_self', nick: 'bot', online: true } },
      timer: {
        interval: (fn: () => void, ms: number) => {
          const id = setInterval(fn, ms)
          return () => clearInterval(id)
        },
        timeout: (fn: () => void, ms: number) => {
          const id = setTimeout(fn, ms)
          return () => clearTimeout(id)
        },
      },
      config: { version: '9.test' },
    },
  }
}

async function createOneBotContext(connect: OB11Config['connect'] = []) {
  const root = new Context()
  const { services, sentMessages } = createMockServices()
  for (const [name, value] of Object.entries(services)) {
    root.provide(name, value)
  }
  root.mixin('timer', ['interval', 'timeout'])
  const errorSpy = vi.spyOn(root.logger, 'error').mockImplementation(() => {})
  cleanups.push(() => errorSpy.mockRestore())

  const adapterFiber = root.plugin(Onebot11Adapter, { enable: true, connect })
  cleanups.push(async () => { await root.fiber.dispose() })
  await adapterFiber.await()
  return { root, sentMessages, errorSpy, adapterFiber }
}

function createRawMessage(elements: RawMessage['elements']): RawMessage {
  return {
    msgId: 'msg-1',
    msgTime: 1700000000,
    msgSeq: 42,
    msgRandom: 7,
    senderUid: 'u_67890',
    senderUin: 67890,
    peerUid: '555',
    peerUin: 555,
    sendNickName: 'tester',
    sendMemberName: 'card',
    chatType: ChatType.Group,
    memberRole: 0,
    elements,
  } as unknown as RawMessage
}

describe('OneBot 11 plugin extension API', () => {
  describe('custom actions (registerAction)', () => {
    it('registers functional, shorthand, and BaseAction subclass APIs across HTTP and WebSocket with lifecycle cleanup', async () => {
      const { root } = await createOneBotContext([
        {
          type: 'http', enable: true, host: '127.0.0.1', port: 0, token: 'tok',
          reportSelfMessage: false, reportOfflineMessage: false, debug: false, messageFormat: 'array',
        },
        {
          type: 'ws', enable: true, host: '127.0.0.1', port: 0, token: 'tok', heartInterval: 60000,
          reportSelfMessage: false, reportOfflineMessage: false, debug: false, messageFormat: 'array',
        },
      ])

      const adapter = root.onebot as unknown as { connect: any[] }
      const httpServer = adapter.connect[0].server
      if (!httpServer.listening) await once(httpServer, 'listening')
      const httpBase = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`

      const wsServer = adapter.connect[1].wsServer
      if (!wsServer.address()) await once(wsServer, 'listening')
      const wsUrl = `ws://127.0.0.1:${(wsServer.address() as AddressInfo).port}/api`

      class SubclassAction extends BaseAction<{ n: number }, { doubled: number }> {
        actionName = 'ext_double'
        payloadSchema = Schema.object({ n: Schema.number().required() })
        protected async _handle(payload: { n: number }) {
          return { doubled: payload.n * 2 }
        }
      }

      const extPlugin = {
        name: 'custom-action-ext',
        inject: ['onebot'] as const,
        apply(ctx: Context) {
          ctx.onebot.registerAction('ext_echo', {
            schema: Schema.object({ text: Schema.string().required() }),
            handle: ({ text }) => ({ echoed: text }),
          })
          ctx.onebot.registerAction('ext_ping', async () => ({ pong: true }))
          ctx.onebot.registerAction(new SubclassAction({ ctx }))
        },
      }
      const extFiber = root.plugin(extPlugin)
      await extFiber.await()

      const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' }
      // Valid HTTP call + _async alias + schema failure
      const okRes = await fetch(`${httpBase}/ext_echo`, { method: 'POST', headers, body: JSON.stringify({ text: 'hi' }) })
      expect(await okRes.json()).toMatchObject({ status: 'ok', retcode: 0, data: { echoed: 'hi' } })

      const asyncRes = await fetch(`${httpBase}/ext_echo_async`, { method: 'POST', headers, body: JSON.stringify({ text: 'yo' }) })
      expect(await asyncRes.json()).toMatchObject({ status: 'ok', retcode: 0, data: { echoed: 'yo' } })

      const badRes = await fetch(`${httpBase}/ext_echo`, { method: 'POST', headers, body: JSON.stringify({}) })
      expect(await badRes.json()).toMatchObject({ status: 'failed', retcode: 400 })

      const pingRes = await fetch(`${httpBase}/ext_ping_rate_limited`, { headers })
      expect(await pingRes.json()).toMatchObject({ status: 'ok', data: { pong: true } })

      // WebSocket call on subclass action
      const socket = new WebSocket(wsUrl, { headers: { Authorization: 'Bearer tok' } })
      cleanups.push(() => socket.terminate())
      await once(socket, 'open')
      const replyPromise = once(socket, 'message')
      socket.send(JSON.stringify({ action: 'ext_double', params: { n: 21 }, echo: 'e1' }))
      const reply = JSON.parse((await replyPromise)[0].toString())
      expect(reply).toMatchObject({ status: 'ok', retcode: 0, data: { doubled: 42 }, echo: 'e1' })

      // Disposing the extension plugin automatically unregisters all actions and aliases
      await extFiber.dispose()
      expect(root.onebot.actionMap.has('ext_echo')).toBe(false)
      expect(root.onebot.actionMap.has('ext_echo_async')).toBe(false)
      expect(root.onebot.actionMap.has('ext_ping')).toBe(false)
      expect(root.onebot.actionMap.has('ext_double')).toBe(false)
      const afterDispose = await fetch(`${httpBase}/ext_echo`, { method: 'POST', headers, body: JSON.stringify({ text: 'hi' }) })
      expect(afterDispose.status).toBe(404)
    })

    it('rejects duplicate/invalid action names and restores stacked overrides in arbitrary dispose order', async () => {
      const { root } = await createOneBotContext()
      expect(() => root.onebot.registerAction('bad/name', () => ({}))).toThrow('Invalid OneBot 11 action name')
      expect(() => root.onebot.registerAction('foo_async', () => ({}))).toThrow('base OneBot 11 action name')
      expect(() => root.onebot.registerAction('get_login_info', () => ({}))).toThrow('already registered')

      const original = root.onebot.actionMap.get('get_login_info')!
      const disposeA = root.onebot.registerAction('get_login_info', () => ({ from: 'A' }), { override: true })
      const disposeB = root.onebot.registerAction('get_login_info', () => ({ from: 'B' }), { override: true })

      const resB = await root.onebot.actionMap.get('get_login_info')!.handle({}, { messageFormat: 'array', debug: false })
      expect(resB.data).toEqual({ from: 'B' })

      // Dispose A before B -> B stays active
      disposeA()
      const stillB = await root.onebot.actionMap.get('get_login_info')!.handle({}, { messageFormat: 'array', debug: false })
      expect(stillB.data).toEqual({ from: 'B' })

      // Dispose B -> original built-in action is restored
      disposeB()
      expect(root.onebot.actionMap.get('get_login_info')).toBe(original)
      expect(root.onebot.actionMap.get('get_login_info_async')).toBe(original)
    })
  })

  describe('custom events (dispatch, registerMessageEvent, registerEventTransform)', () => {
    it('dispatches plain custom event objects across multiple connections and supports sync/async transforms and suppression', async () => {
      const { root } = await createOneBotContext([
        {
          type: 'ws', enable: true, host: '127.0.0.1', port: 0, token: 'tok', heartInterval: 60000,
          reportSelfMessage: false, reportOfflineMessage: false, debug: false, messageFormat: 'array',
        },
        {
          type: 'ws', enable: true, host: '127.0.0.1', port: 0, token: 'tok', heartInterval: 60000,
          reportSelfMessage: false, reportOfflineMessage: false, debug: false, messageFormat: 'string',
        },
      ])

      const adapter = root.onebot as unknown as { connect: any[] }
      const received: any[][] = [[], []]
      for (let i = 0; i < 2; i++) {
        const srv = adapter.connect[i].wsServer
        if (!srv.address()) await once(srv, 'listening')
        const socket = new WebSocket(`ws://127.0.0.1:${(srv.address() as AddressInfo).port}/event`, {
          headers: { Authorization: 'Bearer tok' },
        })
        cleanups.push(() => socket.terminate())
        socket.on('message', data => {
          const parsed = JSON.parse(data.toString())
          if (parsed.post_type !== 'meta_event') received[i].push(parsed)
        })
        await once(socket, 'open')
      }

      // Plain event object without OB11BaseEvent subclassing
      root.onebot.dispatch({ post_type: 'notice', notice_type: 'custom_alert', level: 'high' })
      await vi.waitFor(() => {
        expect(received[0]).toHaveLength(1)
        expect(received[1]).toHaveLength(1)
      })
      expect(received[0][0]).toMatchObject({ post_type: 'notice', notice_type: 'custom_alert', level: 'high', self_id: 12345 })
      expect(typeof received[0][0].time).toBe('number')

      // Custom post_type without *_type field works cleanly via dispatchMessageLike (exercises cloneObj across 2 connections)
      root.onebot.dispatchMessageLike({ post_type: 'custom_bus', payload: 99 })
      await vi.waitFor(() => {
        expect(received[0]).toHaveLength(2)
        expect(received[1]).toHaveLength(2)
      })
      expect(received[1][1]).toMatchObject({ post_type: 'custom_bus', payload: 99, self_id: 12345 })

      // Async event transform + suppression + error isolation inside an extension plugin
      const extFiber = root.plugin({
        inject: ['onebot'] as const,
        apply(ctx: Context) {
          ctx.onebot.registerEventTransform(() => {
            throw new Error('broken observer')
          })
          ctx.onebot.registerEventTransform(async (event) => {
            if (event.drop_me) return false
            return { ...event, enriched: true }
          })
        },
      })
      await extFiber.await()

      root.onebot.dispatch({ post_type: 'notice', notice_type: 'filtered', drop_me: true })
      root.onebot.dispatch({ post_type: 'notice', notice_type: 'kept' })
      await vi.waitFor(() => expect(received[0]).toHaveLength(3))
      expect(received[0][2]).toMatchObject({ notice_type: 'kept', enriched: true })

      // After plugin dispose, suppression/enrichment stops
      await extFiber.dispose()
      root.onebot.dispatch({ post_type: 'notice', notice_type: 'after_dispose', drop_me: true })
      await vi.waitFor(() => expect(received[0]).toHaveLength(4))
      expect(received[0][3]).toMatchObject({ notice_type: 'after_dispose', drop_me: true })
      expect(received[0][3].enriched).toBeUndefined()
    })

    it('derives custom events from incoming NTQQ raw messages via registerMessageEvent', async () => {
      const { root } = await createOneBotContext([
        {
          type: 'ws', enable: true, host: '127.0.0.1', port: 0, token: 'tok', heartInterval: 60000,
          reportSelfMessage: false, reportOfflineMessage: false, debug: false, messageFormat: 'array',
        },
      ])
      const srv = (root.onebot as unknown as { connect: any[] }).connect[0].wsServer
      if (!srv.address()) await once(srv, 'listening')
      const events: any[] = []
      const socket = new WebSocket(`ws://127.0.0.1:${(srv.address() as AddressInfo).port}/event`, {
        headers: { Authorization: 'Bearer tok' },
      })
      cleanups.push(() => socket.terminate())
      socket.on('message', data => {
        const parsed = JSON.parse(data.toString())
        if (parsed.post_type !== 'meta_event') events.push(parsed)
      })
      await once(socket, 'open')

      const extFiber = root.plugin({
        inject: ['onebot'] as const,
        apply(ctx: Context) {
          ctx.onebot.registerMessageEvent((msg) => {
            if (msg.elements.some(e => e.grayTipElement)) {
              return [
                { post_type: 'notice', notice_type: 'custom_gray_tip', group_id: msg.peerUin, raw_tip: msg.elements[0].grayTipElement },
              ]
            }
          })
        },
      })
      await extFiber.await()

      const raw = createRawMessage([{ elementType: 8 as ElementType, grayTipElement: { kind: 'red_packet' } }])
      root.emit('nt/message-created', { message: raw })

      await vi.waitFor(() => expect(events.some(e => e.notice_type === 'custom_gray_tip')).toBe(true))
      expect(events.find(e => e.notice_type === 'custom_gray_tip')).toMatchObject({
        post_type: 'notice',
        notice_type: 'custom_gray_tip',
        group_id: 555,
        raw_tip: { kind: 'red_packet' },
        self_id: 12345,
      })

      await extFiber.dispose()
    })
  })

  describe('custom message segments (incoming, outgoing, CQ code)', () => {
    it('supports before/after incoming segment handlers, null dropping, multi-segment expansion, and cleanup', async () => {
      const { root } = await createOneBotContext()

      const extFiber = root.plugin({
        inject: ['onebot'] as const,
        apply(ctx: Context) {
          // 'before' can override a built-in arkElement or drop an element with null
          ctx.onebot.registerIncomingSegment((el) => {
            if (el.arkElement?.bytesData?.includes('com.example.card')) {
              return { type: 'my-card', data: { id: '42', meta: { ok: true } } }
            }
            if (el.textElement?.content === '__drop__') {
              return null
            }
          }, { priority: 'before' })

          // 'after' handles elements unrecognized by built-in logic
          ctx.onebot.registerIncomingSegment((el) => {
            if (el.grayTipElement) {
              return [
                { type: 'gray_tip', data: { text: 'tip' } },
                { type: 'text', data: { text: '!' } },
              ]
            }
          }, { priority: 'after' })
        },
      })
      await extFiber.await()

      const raw = createRawMessage([
        { elementType: ElementType.Text, textElement: { content: 'hello ', atType: 0, atUin: 0 } },
        { elementType: ElementType.Text, textElement: { content: '__drop__', atType: 0, atUin: 0 } },
        { elementType: ElementType.Ark, arkElement: { bytesData: '{"app":"com.example.card"}' } },
        { elementType: 8 as ElementType, grayTipElement: { info: 1 } },
      ])

      const { segments, cqCode } = await transformIncomingSegments(root, raw)
      expect(segments).toEqual([
        { type: 'text', data: { text: 'hello ' } },
        { type: 'my-card', data: { id: '42', meta: { ok: true } } },
        { type: 'gray_tip', data: { text: 'tip' } },
        { type: 'text', data: { text: '!' } },
      ])
      expect(cqCode).toBe('hello [CQ:my-card,id=42,meta={"ok":true}][CQ:gray_tip,text=tip]!')

      // Also works through OB11Entities.message
      const obMsg = await OB11Entities.message(root, raw, { messageFormat: 'array', debug: false })
      expect(obMsg.message).toEqual(segments)

      // After plugin unload, built-in arkElement behavior resumes and grayTipElement is ignored again
      await extFiber.dispose()
      const afterDispose = await transformIncomingSegments(root, raw)
      expect(afterDispose.segments).toEqual([
        { type: 'text', data: { text: 'hello ' } },
        { type: 'text', data: { text: '__drop__' } },
        { type: 'json', data: { data: '{"app":"com.example.card"}' } },
      ])
    })

    it('supports custom outgoing segments via array & CQ code, nested transform with temp-file tracking, override, and SendMsg', async () => {
      const { root, sentMessages } = await createOneBotContext()

      // Built-in types cannot be overridden without override: true
      expect(() => root.onebot.registerOutgoingSegment('text', () => null)).toThrow('already registered')

      const extFiber = root.plugin({
        inject: ['onebot'] as const,
        apply(ctx: Context) {
          // Direct SendMessageElement + temp file cleanup
          ctx.onebot.registerOutgoingSegment<{ title: string }>('my-card', (seg) => ({
            elements: [SendElement.ark(JSON.stringify({ app: 'custom.card', title: seg.data.title }))],
            deleteAfterSentFiles: ['/tmp/card-asset.png'],
          }))

          // Macro segment expanding via context.transform (propagates deleteAfterSentFiles automatically)
          ctx.onebot.registerOutgoingSegment<{ title: string }>('combo', async (seg, helper) => {
            const expanded = await helper.transform([
              { type: 'text', data: { text: `[${seg.data.title}]` } },
              { type: 'my-card', data: { title: seg.data.title } },
            ])
            return expanded.sendElements
          })
        },
      })
      await extFiber.await()

      // CQ code decode/encode supports hyphenated custom segment types
      const decoded = decodeCQCode('prefix [CQ:my-card,title=hello]')
      expect(decoded).toEqual([
        { type: 'text', data: { text: 'prefix ' } },
        { type: 'my-card', data: { title: 'hello' } },
      ])
      expect(encodeCQCode({ type: 'my-card', data: { title: 'hello' } })).toBe('[CQ:my-card,title=hello]')

      // End-to-end through SendMsg action using CQ string and macro segment
      const sendMsg = root.onebot.actionMap.get('send_msg')!
      const res1 = await sendMsg.handle(
        { group_id: 555, message: 'prefix [CQ:my-card,title=hello]' },
        { messageFormat: 'array', debug: false },
      )
      expect(res1).toMatchObject({ status: 'ok', data: { message_id: 1001 } })
      expect(sentMessages[0].elements).toEqual([
        SendElement.text('prefix '),
        SendElement.ark('{"app":"custom.card","title":"hello"}'),
      ])
      expect(sentMessages[0].deleteAfterSentFiles).toEqual(['/tmp/card-asset.png'])

      // Recursive macro segment propagates deleteAfterSentFiles automatically
      const peer: Peer = { chatType: ChatType.Group, peerUid: '555' }
      const macroResult = await transformOutgoingSegments(
        root,
        [{ type: 'combo', data: { title: 'demo' } }],
        peer,
        false,
      )
      expect(macroResult.sendElements).toEqual([
        SendElement.text('[demo]'),
        SendElement.ark('{"app":"custom.card","title":"demo"}'),
      ])
      expect(macroResult.deleteAfterSentFiles).toEqual(['/tmp/card-asset.png'])

      // Recursion guard prevents infinite loops
      const disposeLoop = root.onebot.registerOutgoingSegment('loop', async (_seg, helper) => {
        return (await helper.transform([{ type: 'loop', data: {} }])).sendElements
      })
      await expect(transformOutgoingSegments(root, [{ type: 'loop', data: {} }], peer, false))
        .rejects.toThrow('recursion limit exceeded')
      disposeLoop()

      // Built-in override + restore
      const disposeTextOverride = root.onebot.registerOutgoingSegment<{ text: string }>(
        'text',
        (seg) => SendElement.text(seg.data.text.toUpperCase()),
        { override: true },
      )
      const upper = await transformOutgoingSegments(root, [{ type: 'text', data: { text: 'abc' } }], peer, false)
      expect(upper.sendElements).toEqual([SendElement.text('ABC')])
      disposeTextOverride()
      const restored = await transformOutgoingSegments(root, [{ type: 'text', data: { text: 'abc' } }], peer, false)
      expect(restored.sendElements).toEqual([SendElement.text('abc')])

      // Disposing extension plugin removes custom handlers
      await extFiber.dispose()
      const afterDispose = await transformOutgoingSegments(root, [{ type: 'my-card', data: { title: 'x' } }], peer, false)
      expect(afterDispose.sendElements).toEqual([])
    })
  })

  describe('Cordis lifecycle & adapter restart', () => {
    it('re-attaches dependent extension plugin registrations when OneBot adapter restarts', async () => {
      const { root, adapterFiber } = await createOneBotContext()
      let mountCount = 0
      const extFiber = root.plugin({
        inject: ['onebot'] as const,
        apply(ctx: Context) {
          mountCount++
          ctx.onebot.registerAction('ext_alive', () => ({ mountCount }))
          ctx.onebot.registerOutgoingSegment('ext_badge', () => SendElement.text(`badge#${mountCount}`))
        },
      })
      await extFiber.await()

      const peer: Peer = { chatType: ChatType.Group, peerUid: '555' }
      expect((await root.onebot.actionMap.get('ext_alive')!.handle({}, { messageFormat: 'array', debug: false })).data)
        .toEqual({ mountCount: 1 })
      expect((await transformOutgoingSegments(root, [{ type: 'ext_badge', data: {} }], peer, false)).sendElements)
        .toEqual([SendElement.text('badge#1')])

      await adapterFiber.restart()
      await vi.waitFor(() => expect(mountCount).toBe(2))
      expect((await root.onebot.actionMap.get('ext_alive')!.handle({}, { messageFormat: 'array', debug: false })).data)
        .toEqual({ mountCount: 2 })
      expect((await transformOutgoingSegments(root, [{ type: 'ext_badge', data: {} }], peer, false)).sendElements)
        .toEqual([SendElement.text('badge#2')])
    })
  })
})
