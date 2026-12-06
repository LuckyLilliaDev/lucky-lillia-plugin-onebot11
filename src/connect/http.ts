import crypto from 'node:crypto'
import { BaseAction } from '../protocol'
import { Context } from 'cordis'
import { OB11Response } from '../protocol'
import { OB11BaseEvent } from '../protocol'
import { handleQuickOperation, QuickOperationEvent } from '../helper/quickOperation'
import { OB11HeartbeatEvent } from '../protocol'
import { Dict } from 'cosmokit'
import { HttpConnectConfig, HttpPostConnectConfig } from '../config'
import { OB11Message } from '../protocol'
import { matchEventFilter } from '../eventfilter'
import { postHttpEvent } from '../helper/eventForHttp'
import { Hono, Context as HonoContext, Next } from 'hono'
import { cors } from 'hono/cors'
import { SSEStreamingApi, streamSSE } from 'hono/streaming'
import { serve, ServerType } from '@hono/node-server'
import { Server } from 'node:http'

class OB11Http {
  private app?: Hono
  private server?: ServerType
  private sseClients: Set<SSEStreamingApi> = new Set()
  private activated: boolean = false
  private disposeHeartbeat?: () => void

  constructor(protected ctx: Context, public config: OB11Http.Config) {
  }

  public async start() {
    if (this.server || !this.config.enable) {
      return
    }
    this.app = new Hono()

    this.app.use(`/*`, cors())

    this.app.use('/*', this.authorize.bind(this))

    this.app.get('/_events', async (c) => {
      const res = await streamSSE(c, async (stream) => {
        this.sseClients.add(stream)
        stream.onAbort(() => {
          this.sseClients.delete(stream)
        })
        return new Promise((resolve) => {
          stream.onAbort(resolve)
        })
      })
      res.headers.set('Content-Type', 'text/event-stream; charset=utf-8')
      return res
    })

    this.app.use('/:endpoint', this.handleRequest.bind(this))

    // OneBot 11 没要求 HTTP 有心跳, 但有的上层框架靠心跳判活, 固定 5s 推一次
    const HEARTBEAT_INTERVAL = 5000
    this.disposeHeartbeat = this.ctx.interval(() => {
      if (!this.activated || this.sseClients.size === 0) return
      this.emitEvent(new OB11HeartbeatEvent(this.ctx.qqProtocol.selfInfo.online, true, HEARTBEAT_INTERVAL))
    }, HEARTBEAT_INTERVAL)

    const displayHost = this.config.host || '0.0.0.0'
    const server = serve({
      fetch: this.app.fetch,
      port: this.config.port,
      hostname: this.config.host
    })
    this.server = server
    this.activated = true
    try {
      await new Promise<void>((resolve, reject) => {
        const ready = () => {
          server.off('error', failed)
          server.on('error', (err: Error) => {
            this.ctx.logger.error('OneBot V11 HTTP 错误', err)
          })
          this.ctx.logger.info(`OneBot V11 HTTP server started ${displayHost}:${this.config.port}`)
          this.ctx.logger.info(`OneBot V11 HTTP SSE started ${displayHost}:${this.config.port}/_events`)
          resolve()
        }
        const failed = (err: Error) => {
          server.off('listening', ready)
          this.ctx.logger.error('OneBot V11 HTTP 错误', err)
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
    this.disposeHeartbeat?.()
    this.disposeHeartbeat = undefined
    for (const stream of this.sseClients) {
      stream.abort()
    }
    this.sseClients.clear()
    this.app = undefined
    const server = this.server as Server | undefined
    this.server = undefined
    if (!server) {
      return Promise.resolve(true)
    }
    return new Promise<boolean>((resolve) => {
      this.ctx.logger.info('OneBot V11 HTTP Server closing...')
      server.closeAllConnections()
      server.close((err) => {
        if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
          this.ctx.logger.error(`OneBot V11 HTTP Server closing ${err}`)
          return resolve(false)
        }
        this.ctx.logger.info('OneBot V11 HTTP Server closed')
        resolve(true)
      })
    })
  }

  public async emitEvent(event: OB11BaseEvent) {
    if (!this.activated) return
    event.self_id = +this.ctx.qqProtocol.selfInfo.uin
    if (!matchEventFilter(this.config.filter, event)) return
    postHttpEvent(event)
    if (this.sseClients.size === 0) {
      return
    }
    const data = JSON.stringify(event)
    for (const client of this.sseClients) {
      if (!client.closed) {
        client.writeSSE({ data })
        if ('post_type' in event) {
          const eventName = event.getSummaryEventName()
          this.ctx.logger.info('OneBot V11 HTTP SSE 事件上报', eventName)
        }
      }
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

  public updateConfig(config: Partial<OB11Http.Config>) {
    Object.assign(this.config, config)
  }

  private async authorize(c: HonoContext, next: Next) {
    const serverToken = this.config.token
    if (!serverToken) return await next()

    let clientToken = ''
    const authHeader = c.req.header('Authorization')
    const authQuery = c.req.query('access_token')
    if (authHeader) {
      clientToken = authHeader.split('Bearer ').pop()!
      this.ctx.logger.info('receive http header token', clientToken)
    } else if (authQuery) {
      clientToken = authQuery
      this.ctx.logger.info('receive http url token', clientToken)
    }

    if (clientToken !== serverToken) {
      return c.json({ message: 'token verify failed' }, 403)
    } else {
      await next()
    }
  }

  private async handleRequest(c: HonoContext) {
    if (!this.activated) {
      return c.json(OB11Response.error('OneBot 11 HTTP 服务已停止', 503), 503)
    }
    let payload
    try {
      if (c.req.method === 'POST') {
        if (c.req.header('Content-Type')?.includes('application/x-www-form-urlencoded')) {
          payload = await c.req.parseBody()
        } else {
          const text = await c.req.text()
          payload = text ? JSON.parse(text) : {}
        }
      } else {
        payload = c.req.query()
      }
    } catch (error) {
      const { message } = error as Error
      return c.json(OB11Response.error(`请求体解析失败: ${message}`, 400))
    }
    if (!this.activated) {
      return c.json(OB11Response.error('OneBot 11 HTTP 服务已停止', 503), 503)
    }
    this.ctx.logger.info('收到 HTTP 请求', c.req.url, payload)
    const actionName = c.req.param('endpoint')!
    const action = this.config.actionMap.get(actionName)
    if (action) {
      return c.json(await action.handle(payload, {
        messageFormat: this.config.messageFormat,
        debug: this.config.debug
      }))
    } else {
      return c.json(OB11Response.error(`${actionName} API 不存在`, 404), 404)
    }
  }
}

namespace OB11Http {
  export interface Config extends HttpConnectConfig {
    actionMap: Map<string, BaseAction<unknown, unknown>>
  }
}

class OB11HttpPost {
  private disposeInterval?: () => void
  private activated: boolean = false

  constructor(protected ctx: Context, public config: OB11HttpPost.Config) {
  }

  public start() {
    this.activated = this.config.enable
    if (this.config.enableHeart && !this.disposeInterval) {
      this.disposeInterval = this.ctx.interval(() => {
        if (!this.activated) return
        // ws的心跳是ws自己维护的
        this.emitEvent(new OB11HeartbeatEvent(this.ctx.qqProtocol.selfInfo.online, true, this.config.heartInterval))
      }, this.config.heartInterval)
    }
  }

  public stop() {
    this.activated = false
    this.disposeInterval?.()
    this.disposeInterval = undefined
  }

  public async emitEvent(event: OB11BaseEvent) {
    const host = this.config.url.trim()
    if (!this.activated || !host) {
      return
    }
    event.self_id = +this.ctx.qqProtocol.selfInfo.uin
    if (!matchEventFilter(this.config.filter, event)) return
    const msgStr = JSON.stringify(event)
    const headers: Dict = {
      'Content-Type': 'application/json',
      'x-self-id': this.ctx.qqProtocol.selfInfo.uin,
    }
    if (this.config.token) {
      const hmac = crypto.createHmac('sha1', this.config.token)
      hmac.update(msgStr)
      const sig = hmac.digest('hex')
      headers['x-signature'] = 'sha1=' + sig
    }
    fetch(host, {
      method: 'POST',
      headers,
      body: msgStr,
    }).then(
      async (res) => {
        if (event.post_type) {
          const eventName = typeof event.getSummaryEventName === 'function'
            ? event.getSummaryEventName()
            : event.post_type + '.' + event[event.post_type + '_type']
          this.ctx.logger.info(`HTTP 事件上报: ${host}`, eventName, res.status)
        }
        // https://docs.go-cqhttp.org/reference/#%E5%BF%AB%E9%80%9F%E6%93%8D%E4%BD%9C
        if (res.status === 204 || res.headers.get('Content-Length') === '0') {
          return
        }
        try {
          const resJson = await res.json()
          if (!this.activated) return
          this.ctx.logger.info(`HTTP 事件上报后返回快速操作:`, resJson)
          handleQuickOperation(this.ctx, event as QuickOperationEvent, resJson).catch(e => this.ctx.logger.error(e))
        } catch (e) { }
      },
      (err) => {
        this.ctx.logger.error(`HTTP 事件上报失败: ${host}`, err, event)
      },
    ).catch(e => {
      this.ctx.logger.error(`HTTP 事件上报过程中发生异常: ${host}`, e)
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

  public updateConfig(config: Partial<OB11HttpPost.Config>) {
    Object.assign(this.config, config)
  }
}

namespace OB11HttpPost {
  export interface Config extends HttpPostConnectConfig { }
}

export { OB11Http, OB11HttpPost }
