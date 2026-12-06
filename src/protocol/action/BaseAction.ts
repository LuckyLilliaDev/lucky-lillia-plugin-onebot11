import { ActionName } from './types'
import { OB11Response } from './OB11Response'
import { OB11Return } from '../types'
import { Context, FiberState } from 'cordis'
import { ParseMessageConfig } from '../types'
import z from 'schemastery'

/** Account actions only need their context; they never own transport listeners. */
export interface ActionHost { ctx: Context }

// cordis ctx.parallel rejects with a message-less AggregateError when a listener fails
function errorMessage(e: unknown): string {
  if (e instanceof AggregateError) return e.errors.map(errorMessage).join('; ')
  return (e as Error).message
}

function isContextActive(ctx: Context): boolean {
  const fiber = ctx.fiber
  if (!fiber) return true
  return fiber.state === FiberState.ACTIVE || fiber.state === FiberState.LOADING
}

abstract class BaseAction<PayloadType, ReturnDataType> {
  abstract actionName: ActionName | (string & {})
  protected ctx: Context
  payloadSchema?: z<PayloadType>

  constructor(protected adapter: ActionHost) {
    this.ctx = adapter.ctx
  }

  public async handle(payload: PayloadType, config: ParseMessageConfig): Promise<OB11Return<ReturnDataType | null>> {
    let params: PayloadType
    try {
      params = this.payloadSchema ? new this.payloadSchema(payload) : payload
    } catch (e) {
      this.ctx.logger.error('发生错误', e)
      return OB11Response.error(errorMessage(e), 400)
    }
    if (!isContextActive(this.ctx)) {
      this.ctx.logger.warn(`OneBot 11 服务已停止，忽略请求 ${this.actionName}`)
      return OB11Response.error('OneBot 11 服务已停止', 200)
    }
    try {
      const resData = await this._handle(params, config)
      return OB11Response.ok(resData)
    } catch (e) {
      if (!isContextActive(this.ctx)) {
        this.ctx.logger.warn(`OneBot 11 服务已停止，取消请求 ${this.actionName}`)
        return OB11Response.error('OneBot 11 服务已停止', 200)
      }
      this.ctx.logger.error('发生错误', e)
      return OB11Response.error(errorMessage(e), 200)
    }
  }

  public async websocketHandle(payload: PayloadType, echo: unknown, config: ParseMessageConfig): Promise<OB11Return<ReturnDataType | null>> {
    let params: PayloadType
    try {
      params = this.payloadSchema ? new this.payloadSchema(payload) : payload
    } catch (e) {
      this.ctx.logger.error('发生错误', e)
      return OB11Response.error(errorMessage(e), 1400, echo)
    }
    if (!isContextActive(this.ctx)) {
      this.ctx.logger.warn(`OneBot 11 服务已停止，忽略请求 ${this.actionName}`)
      return OB11Response.error('OneBot 11 服务已停止', 1200, echo)
    }
    try {
      const resData = await this._handle(params, config)
      return OB11Response.ok(resData, echo)
    } catch (e) {
      if (!isContextActive(this.ctx)) {
        this.ctx.logger.warn(`OneBot 11 服务已停止，取消请求 ${this.actionName}`)
        return OB11Response.error('OneBot 11 服务已停止', 1200, echo)
      }
      this.ctx.logger.error('发生错误', e)
      return OB11Response.error(errorMessage(e), 1200, echo)
    }
  }

  protected abstract _handle(payload: PayloadType, config: ParseMessageConfig): Promise<ReturnDataType>
}

export { BaseAction, z as Schema }
