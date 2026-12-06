import { BaseAction } from '../protocol'
import { Context } from 'cordis'
import { RawData, WebSocket, WebSocketServer } from 'ws'
import { IncomingMessage } from 'node:http'
import { OB11Return, OB11Message } from '../protocol'
import { OB11Response } from '../protocol'
import { ActionName } from '../protocol'
import { LifeCycleSubType, OB11LifeCycleEvent } from '../protocol'
import { OB11HeartbeatEvent } from '../protocol'
import { OB11BaseEvent } from '../protocol'
import { hostVersion } from '../support'
import { WsConnectConfig, WsReverseConnectConfig } from '../config'
import { matchEventFilter } from '../eventfilter'

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data)
}

// JSON 解析失败时尽量从原始字节里抠出 echo, 让调用方能关联回包; 直接扫 Buffer, 免得整个 toString
function extractEcho(buf: Buffer): unknown {
  // "echo"
  const key = [0x22, 0x65, 0x63, 0x68, 0x6f, 0x22]
  const len = buf.length
  let keyIdx = -1
  outer: for (let i = 0; i <= len - key.length; i++) {
    for (let k = 0; k < key.length; k++) {
      if (buf[i + k] !== key[k]) continue outer
    }
    keyIdx = i
    break
  }
  if (keyIdx < 0) return undefined
  let i = keyIdx + key.length
  // 跳过空白
  while (i < len) {
    const b = buf[i]
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) break
    i++
  }
  if (buf[i] !== 0x3a /* ':' */) return undefined
  i++
  while (i < len) {
    const b = buf[i]
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) break
    i++
  }
  if (i >= len) return undefined

  const start = i
  const first = buf[i]

  let end = start
  if (first === 0x22 /* '"' */) {
    // 字符串, 注意转义
    i++
    while (i < len) {
      const b = buf[i]
      if (b === 0x5c) { i += 2; continue }
      if (b === 0x22) { i++; break }
      i++
    }
    end = i
  } else if (first === 0x7b /* '{' */ || first === 0x5b /* '[' */) {
    // 对象/数组：用深度配对，并跳过字符串内的括号
    const open = first
    const close = open === 0x7b ? 0x7d : 0x5d
    let depth = 0
    let inStr = false
    while (i < len) {
      const b = buf[i]
      if (inStr) {
        if (b === 0x5c) { i += 2; continue }
        if (b === 0x22) inStr = false
        i++
        continue
      }
      if (b === 0x22) inStr = true
      else if (b === open) depth++
      else if (b === close) {
        depth--
        if (depth === 0) { i++; break }
      }
      i++
    }
    end = i
  } else {
    // 标量：number / true / false / null，消费直到 , } ] 或空白
    while (i < len) {
      const b = buf[i]
      if (b === 0x2c || b === 0x7d || b === 0x5d ||
        b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) break
      i++
    }
    end = i
  }

  if (end <= start) return undefined
  const slice = buf.subarray(start, end).toString('utf8').trim()
  if (!slice) return undefined
  try {
    return JSON.parse(slice)
  } catch {
    return undefined
  }
}

class OB11WebSocket {
  private wsServer?: WebSocketServer
  private wsClients: { socket: WebSocket; emitEvent: boolean; disposeHeartBeat?: () => void }[] = []
  private activated: boolean = false

  constructor(protected ctx: Context, public config: OB11WebSocket.Config) {
  }

  public async start() {
    if (this.wsServer || !this.config.enable) {
      return
    }
    const host = this.config.host
    const server = new WebSocketServer({
      host,
      port: this.config.port,
      maxPayload: 0
    })
    this.wsServer = server
    this.activated = true
    server.on('connection', (socket, req) => {
      if (!this.activated) {
        socket.terminate()
        return
      }
      if (this.authorize(socket, req)) {
        this.connect(socket, req)
        const url = req.url?.split('?').shift()
        this.ctx.logger.info('ws connect', url)
      } else {
        this.reply(socket, OB11Response.res(null, 'failed', 1403, 'token验证失败'))
        socket.close(1008, 'invalid access token')
        const url = req.url?.split('?').shift()
        this.ctx.logger.info('ws authentication failed', url)
      }
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const ready = () => {
          server.off('error', failed)
          server.on('error', (err: Error) => {
            this.ctx.logger.error('OneBot V11 正向 WS 错误', err)
          })
          this.ctx.logger.info(`OneBot V11 WebSocket server started ${host || '0.0.0.0'}:${this.config.port}`)
          resolve()
        }
        const failed = (err: Error) => {
          server.off('listening', ready)
          this.ctx.logger.error('OneBot V11 正向 WS 错误', err)
          reject(err)
        }
        server.once('listening', ready)
        server.once('error', failed)
      })
    } catch (err) {
      await this.stop()
      throw err
    }
  }

  public stop() {
    this.activated = false
    const server = this.wsServer
    this.wsServer = undefined
    const clients = this.wsClients.splice(0)
    const allSockets = new Set<WebSocket>(clients.map(c => c.socket))
    for (const { disposeHeartBeat } of clients) {
      disposeHeartBeat?.()
    }
    if (server) {
      for (const socket of server.clients) {
        allSockets.add(socket)
      }
    }
    if (!server && allSockets.size === 0) {
      return Promise.resolve(true)
    }
    return new Promise<boolean>((resolve) => {
      this.ctx.logger.info('OneBot V11 WebSocket Server closing...')
      for (const socket of allSockets) {
        try {
          socket.removeAllListeners('message')
          socket.removeAllListeners('ping')
          socket.terminate()
        } catch (e) {
          this.ctx.logger.error('关闭 OneBot V11 WebSocket 客户端连接失败', e)
        }
      }
      if (server) {
        server.close((err) => {
          if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
            this.ctx.logger.error(`OneBot V11 WebSocket Server closing ${err}`)
            return resolve(false)
          }
          this.ctx.logger.info('OneBot V11 WebSocket Server closed')
          resolve(true)
        })
      } else {
        resolve(true)
      }
    })
  }

  public async emitEvent(event: OB11BaseEvent) {
    if (!this.activated) return
    event.self_id = +this.ctx.qqProtocol.selfInfo.uin
    if (!matchEventFilter(this.config.filter, event)) return
    this.wsClients.forEach(({ socket, emitEvent }) => {
      if (emitEvent && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(event))
        const eventName = event.getSummaryEventName()
        this.ctx.logger.info('WebSocket 事件上报', eventName)
      }
    })
  }

  public async emitMessageLikeEvent(event: OB11BaseEvent, self: boolean, offline: boolean) {
    if (self && !this.config.reportSelfMessage) {
      return
    }
    if (offline && !this.config.reportOfflineMessage) {
      return
    }
    if (event.post_type === 'message' || event.post_type === 'message_sent') {
      const msg = event as OB11Message
      if (!this.config.debug && msg.message.length === 0) {
        return
      }
      if (!this.config.debug) {
        delete msg.raw
        delete msg.raw_pb
      }
      if (this.config.messageFormat === 'string') {
        msg.message = msg.raw_message
        msg.message_format = 'string'
      }
    }
    await this.emitEvent(event)
  }

  public updateConfig(config: Partial<OB11WebSocket.Config>) {
    Object.assign(this.config, config)
  }

  private reply(socket: WebSocket, data: OB11Return<unknown> | OB11BaseEvent | OB11Message) {
    if (!this.activated || socket.readyState !== WebSocket.OPEN) {
      return
    }
    if ('post_type' in data) data.self_id = +this.ctx.qqProtocol.selfInfo.uin
    socket.send(JSON.stringify(data))
    if ('post_type' in data) {
      this.ctx.logger.info('WebSocket 事件上报', data.post_type)
    }
  }

  private authorize(socket: WebSocket, req: IncomingMessage) {
    if (this.config.token) {
      let clientToken = ''
      const authHeader = req.headers['authorization']
      if (authHeader) {
        clientToken = authHeader.split('Bearer ').pop()!
        this.ctx.logger.info('receive ws header token', clientToken)
      } else {
        const { searchParams } = new URL(`http://localhost${req.url}`)
        const urlToken = searchParams.get('access_token')
        if (urlToken) {
          clientToken = urlToken
          this.ctx.logger.info('receive ws url token', clientToken)
        }
      }
      if (clientToken !== this.config.token) {
        return false
      }
    }
    return true
  }

  private async handleAction(socket: WebSocket, data: RawData) {
    if (!this.activated) return
    let receive: { action: ActionName | null, params: unknown, echo?: unknown } = { action: null, params: {} }
    try {
      receive = JSON.parse(data.toString())
      if (!receive || typeof receive !== 'object' || Array.isArray(receive) || typeof receive.action !== 'string') {
        throw new Error('请求必须是包含 action 字符串的 JSON 对象')
      }
      this.ctx.logger.info('收到正向 Websocket 消息', receive)
    } catch (error) {
      const echo = extractEcho(toBuffer(data))
      const { message } = error as Error
      return this.reply(socket, OB11Response.error(`JSON 解析失败: ${message}`, 1400, echo))
    }
    if (!this.activated) return
    const action = this.config.actionMap.get(receive.action!)
    if (!action) {
      return this.reply(socket, OB11Response.error(`${receive.action} API 不存在`, 1404, receive.echo))
    }
    const handleResult = await action.websocketHandle(receive.params, receive.echo, {
      messageFormat: this.config.messageFormat,
      debug: this.config.debug
    })
    if (!this.activated) return
    this.reply(socket, handleResult)
  }

  private connect(socket: WebSocket, req: IncomingMessage) {
    const url = req.url?.split('?').shift()
    const entry: { socket: WebSocket; emitEvent: boolean; disposeHeartBeat?: () => void } = {
      socket,
      emitEvent: ['/event', '/event/', '/', undefined].includes(url),
    }

    if (['/api', '/api/', '/', undefined].includes(url)) {
      socket.on('message', data => {
        if (!this.activated) return
        void this.handleAction(socket, data)
      })
    }
    if (entry.emitEvent) {
      try {
        this.reply(socket, new OB11LifeCycleEvent(LifeCycleSubType.CONNECT))
      } catch (e) {
        this.ctx.logger.error('发送生命周期失败', e)
      }

      entry.disposeHeartBeat = this.ctx.interval(() => {
        if (!this.activated) return
        const event = new OB11HeartbeatEvent(this.ctx.qqProtocol.selfInfo.online, true, this.config.heartInterval)
        this.reply(socket, event)
      }, this.config.heartInterval)
    }

    socket.on('close', () => {
      entry.disposeHeartBeat?.()
      entry.disposeHeartBeat = undefined
      this.wsClients = this.wsClients.filter(c => c !== entry)
      this.ctx.logger.info('有一个 Websocket 连接断开')
    })

    socket.on('error', err => this.ctx.logger.error(err.message))

    socket.on('ping', () => {
      socket.pong()
    })

    this.wsClients.push(entry)
  }
}

namespace OB11WebSocket {
  export interface Config extends WsConnectConfig {
    actionMap: Map<string, BaseAction<unknown, unknown>>
  }
}

class OB11WebSocketReverse {
  private activated: boolean = false
  private wsClient?: WebSocket
  private disposeHeartBeat?: () => void
  private disposeReconnect?: () => void

  constructor(protected ctx: Context, public config: OB11WebSocketReverse.Config) {
  }

  public start() {
    if (!this.config.enable) {
      return
    }
    if (!this.activated) {
      this.activated = true
      this.tryConnect()
    }
  }

  public stop() {
    this.activated = false
    this.disposeReconnect?.()
    this.disposeReconnect = undefined
    this.disposeHeartBeat?.()
    this.disposeHeartBeat = undefined
    const client = this.wsClient
    this.wsClient = undefined
    if (client) {
      client.removeAllListeners('open')
      client.removeAllListeners('message')
      client.removeAllListeners('ping')
      client.removeAllListeners('close')
      client.removeAllListeners('error')
      client.on('error', () => {})
      try {
        client.terminate()
      } catch {
      }
    }
  }

  public async emitEvent(event: OB11BaseEvent) {
    if (!this.activated) return
    event.self_id = +this.ctx.qqProtocol.selfInfo.uin
    if (!matchEventFilter(this.config.filter, event)) return
    if (this.wsClient && this.wsClient.readyState === WebSocket.OPEN) {
      this.wsClient.send(JSON.stringify(event))
      const eventName = event.getSummaryEventName()
      this.ctx.logger.info('WebSocket 事件上报', this.wsClient.url ?? '', eventName)
    }
  }

  public async emitMessageLikeEvent(event: OB11BaseEvent, self: boolean, offline: boolean) {
    if (self && !this.config.reportSelfMessage) {
      return
    }
    if (offline && !this.config.reportOfflineMessage) {
      return
    }
    if (event.post_type === 'message' || event.post_type === 'message_sent') {
      const msg = event as OB11Message
      if (!this.config.debug && msg.message.length === 0) {
        return
      }
      if (!this.config.debug) {
        delete msg.raw
        delete msg.raw_pb
      }
      if (this.config.messageFormat === 'string') {
        msg.message = msg.raw_message
        msg.message_format = 'string'
      }
    }
    await this.emitEvent(event)
  }

  public updateConfig(config: Partial<OB11WebSocketReverse.Config>) {
    Object.assign(this.config, config)
  }

  private reply(socket: WebSocket, data: OB11Return<unknown> | OB11BaseEvent | OB11Message) {
    if (!this.activated || socket.readyState !== WebSocket.OPEN) {
      return
    }
    if ('post_type' in data) data.self_id = +this.ctx.qqProtocol.selfInfo.uin
    socket.send(JSON.stringify(data))
    if ('post_type' in data) {
      this.ctx.logger.info('WebSocket 事件上报', socket.url ?? '', data.post_type)
    }
  }

  private async handleAction(socket: WebSocket, data: RawData) {
    if (!this.activated || this.wsClient !== socket) return
    let receive: { action: ActionName | null, params: unknown, echo?: unknown } = { action: null, params: {} }
    try {
      receive = JSON.parse(data.toString())
      if (!receive || typeof receive !== 'object' || Array.isArray(receive) || typeof receive.action !== 'string') {
        throw new Error('请求必须是包含 action 字符串的 JSON 对象')
      }
      this.ctx.logger.info('收到反向 Websocket 消息', receive)
    } catch (error) {
      const echo = extractEcho(toBuffer(data))
      const { message } = error as Error
      return this.reply(socket, OB11Response.error(`JSON 解析失败: ${message}`, 1400, echo))
    }
    if (!this.activated || this.wsClient !== socket) return
    const action = this.config.actionMap.get(receive.action!)
    if (!action) {
      return this.reply(socket, OB11Response.error(`${receive.action} API 不存在`, 1404, receive.echo))
    }
    const handleResult = await action.websocketHandle(receive.params, receive.echo, {
      messageFormat: this.config.messageFormat,
      debug: this.config.debug
    })
    if (!this.activated || this.wsClient !== socket) return
    this.reply(socket, handleResult)
  }

  private tryConnect() {
    if (!this.activated) {
      return
    }
    this.disposeReconnect = undefined
    const url = this.config.url.trim()
    let client: WebSocket
    try {
      client = new WebSocket(url, {
        maxPayload: 0,
        handshakeTimeout: 2000,
        perMessageDeflate: false,
        headers: {
          'X-Self-ID': this.ctx.qqProtocol.selfInfo.uin,
          'Authorization': `Bearer ${this.config.token}`,
          // Part of the OneBot 11 reverse WebSocket handshake; some frameworks refuse the connection without it
          'x-client-role': 'Universal',
          'User-Agent': `LLOneBot/${hostVersion(this.ctx)}`,
        },
      })
    } catch (e) {
      this.ctx.logger.error(`OneBot V11 反向 WS 连接地址无效: ${url || '(空)'}`, e)
      this.activated = false
      return
    }
    this.wsClient = client
    this.ctx.logger.info('Trying to connect to the websocket server: ' + url)

    client.on('open', () => {
      if (!this.activated || this.wsClient !== client) return
      this.ctx.logger.info('Connected to the websocket server: ' + url)
      try {
        this.reply(client, new OB11LifeCycleEvent(LifeCycleSubType.CONNECT))
      } catch (e) {
        this.ctx.logger.error('发送生命周期失败', e)
      }
    })

    client.on('error', err => {
      if (this.wsClient === client) this.ctx.logger.error(err)
    })

    client.on('message', data => {
      if (!this.activated || this.wsClient !== client) return
      void this.handleAction(client, data)
    })

    client.on('ping', () => {
      if (this.wsClient === client) client.pong()
    })

    this.disposeHeartBeat?.()
    const disposeHeartBeat = this.ctx.interval(() => {
      if (!this.activated || this.wsClient !== client) return
      const event = new OB11HeartbeatEvent(this.ctx.qqProtocol.selfInfo.online, true, this.config.heartInterval)
      this.reply(client, event)
    }, this.config.heartInterval)
    this.disposeHeartBeat = disposeHeartBeat

    client.on('close', (code) => {
      disposeHeartBeat()
      if (this.disposeHeartBeat === disposeHeartBeat) {
        this.disposeHeartBeat = undefined
      }
      if (this.wsClient === client) {
        this.wsClient = undefined
      }
      this.ctx.logger.info(`The websocket connection: ${url} closed, code ${code}${this.activated ? ', trying reconnecting...' : ''}`)
      if (this.activated) {
        this.disposeReconnect = this.ctx.timeout(() => this.tryConnect(), 3000)
      }
    })
  }
}

namespace OB11WebSocketReverse {
  export interface Config extends WsReverseConnectConfig {
    actionMap: Map<string, BaseAction<unknown, unknown>>
  }
}

export { OB11WebSocket, OB11WebSocketReverse }
