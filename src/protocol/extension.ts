import type { Context } from 'cordis'
import type z from 'schemastery'
import type { MessageElement, Peer, RawMessage, SendMessageElement } from '@luckylillia-dev/plugin-nt-protocol/api'
import { BaseAction } from './action/BaseAction'
import { EventType, OB11BaseEvent } from './event/OB11BaseEvent'
import { OB11Message, OB11MessageData, OB11MessageDataType, ParseMessageConfig } from './types'

export const ONEBOT_EXTENSIONS = Symbol.for('luckylillia.onebot11.extensions')

export interface OB11CustomMessageSegment<
  Type extends string = string,
  Data extends Record<string, any> = Record<string, any>,
> {
  type: Type
  data: Data
}

export type OB11MessageSegment = OB11MessageData | OB11CustomMessageSegment

export interface OB11ActionDefinition<PayloadType = any, ReturnDataType = unknown> {
  schema?: z<PayloadType>
  handle: (payload: PayloadType, config: ParseMessageConfig) => ReturnDataType | Promise<ReturnDataType>
}

export type OB11ActionHandler<PayloadType = any, ReturnDataType = unknown> =
  | ((payload: PayloadType, config: ParseMessageConfig) => ReturnDataType | Promise<ReturnDataType>)
  | OB11ActionDefinition<PayloadType, ReturnDataType>

export interface RegisterActionOptions {
  /** Allow overriding an already registered action with the same name; restored on dispose. Default: false. */
  override?: boolean
}

export interface OB11EventInput {
  post_type: EventType | (string & {})
  time?: number
  self_id?: number
  [key: string]: any
}

export type OB11DispatchEvent = OB11BaseEvent | OB11Message | OB11EventInput

export interface OB11MessageEventContext {
  ctx: Context
  self: boolean
  offline: boolean
}

export type OB11MessageEventExtractor = (
  message: RawMessage,
  context: OB11MessageEventContext,
) =>
  | OB11DispatchEvent
  | OB11DispatchEvent[]
  | null
  | undefined
  | void
  | Promise<OB11DispatchEvent | OB11DispatchEvent[] | null | undefined | void>

export interface OB11EventTransformContext {
  ctx: Context
  self?: boolean
  offline?: boolean
}

export type OB11EventTransformer = (
  event: OB11BaseEvent,
  context: OB11EventTransformContext,
) =>
  | OB11DispatchEvent
  | null
  | false
  | undefined
  | void
  | Promise<OB11DispatchEvent | null | false | undefined | void>

export interface OB11IncomingSegmentContext {
  ctx: Context
  message: RawMessage
  index: number
}

export type OB11IncomingSegmentHandler = (
  element: MessageElement,
  context: OB11IncomingSegmentContext,
) =>
  | OB11MessageSegment
  | OB11MessageSegment[]
  | null
  | undefined
  | void
  | Promise<OB11MessageSegment | OB11MessageSegment[] | null | undefined | void>

export interface RegisterIncomingSegmentOptions {
  /** 'before' runs before built-in conversion (can override built-in elements); 'after' runs only as fallback. Default: 'before'. */
  priority?: 'before' | 'after'
}

export interface OB11OutgoingTransformResult {
  sendElements: SendMessageElement[]
  deleteAfterSentFiles: string[]
}

export interface OB11OutgoingSegmentContext {
  ctx: Context
  peer: Peer
  isInsideForward: boolean
  /** Temporary files to delete after sending; handlers may push paths directly. */
  deleteAfterSentFiles: string[]
  /** Recursively transform nested OneBot segments using the same peer and extension registry. */
  transform: (segments: readonly OB11MessageSegment[]) => Promise<OB11OutgoingTransformResult>
}

export type OB11OutgoingSegmentResult =
  | SendMessageElement
  | SendMessageElement[]
  | { elements?: SendMessageElement[]; deleteAfterSentFiles?: string[] }
  | null
  | undefined
  | void

export type OB11OutgoingSegmentHandler<Data extends Record<string, any> = Record<string, any>> = (
  segment: OB11CustomMessageSegment<string, Data>,
  context: OB11OutgoingSegmentContext,
) => OB11OutgoingSegmentResult | Promise<OB11OutgoingSegmentResult>

export interface RegisterOutgoingSegmentOptions {
  /** Allow overriding an existing outgoing segment handler (including built-in types); restored on dispose. Default: false. */
  override?: boolean
}

export interface Onebot11Service {
  readonly actionMap: Map<string, BaseAction<unknown, unknown>>

  /** Register a custom OneBot 11 API action (automatically bound to caller plugin lifecycle). */
  registerAction(action: BaseAction<any, any>, options?: RegisterActionOptions): () => void
  registerAction<PayloadType = any, ReturnDataType = unknown>(
    name: string,
    handler: OB11ActionHandler<PayloadType, ReturnDataType>,
    options?: RegisterActionOptions,
  ): () => void

  /** Dispatch a OneBot 11 event (OB11BaseEvent instance or plain event object) to all connections. */
  dispatch(event: OB11DispatchEvent): void

  /** Dispatch a message-like OneBot 11 event with self/offline filtering to all connections. */
  dispatchMessageLike(event: OB11DispatchEvent, self?: boolean, offline?: boolean): void

  /** Derive custom OneBot 11 events from incoming NTQQ raw messages. */
  registerMessageEvent(extractor: OB11MessageEventExtractor): () => void

  /** Transform, enrich, observe, or suppress outgoing OneBot 11 events before dispatch. */
  registerEventTransform(transformer: OB11EventTransformer): () => void

  /** Register an incoming message element converter (NTQQ MessageElement -> OneBot segment). */
  registerIncomingSegment(handler: OB11IncomingSegmentHandler, options?: RegisterIncomingSegmentOptions): () => void

  /** Register an outgoing OneBot segment converter (OneBot segment -> NTQQ SendMessageElement). */
  registerOutgoingSegment<Data extends Record<string, any> = Record<string, any>>(
    type: string,
    handler: OB11OutgoingSegmentHandler<Data>,
    options?: RegisterOutgoingSegmentOptions,
  ): () => void
}

declare module 'cordis' {
  interface Context {
    onebot: Onebot11Service
  }
}

const VALID_IDENTIFIER = /^[A-Za-z0-9._-]+$/

const BUILTIN_OUTGOING_SEGMENT_TYPES = new Set<string>([
  OB11MessageDataType.Text,
  OB11MessageDataType.At,
  OB11MessageDataType.Reply,
  OB11MessageDataType.Face,
  OB11MessageDataType.Mface,
  OB11MessageDataType.Image,
  OB11MessageDataType.Video,
  OB11MessageDataType.Record,
  OB11MessageDataType.Json,
  OB11MessageDataType.Dice,
  OB11MessageDataType.Rps,
  OB11MessageDataType.Contact,
  OB11MessageDataType.Shake,
  OB11MessageDataType.Music,
  OB11MessageDataType.Forward,
  OB11MessageDataType.Node,
  OB11MessageDataType.File,
])

export function validateActionName(name: string): void {
  if (!name || !VALID_IDENTIFIER.test(name)) {
    throw new Error(`Invalid OneBot 11 action name "${name}"`)
  }
  if (name.endsWith('_async') || name.endsWith('_rate_limited')) {
    throw new Error(`Register base OneBot 11 action name instead of suffixed "${name}"`)
  }
}

export function validateSegmentType(type: string): void {
  if (!type || !VALID_IDENTIFIER.test(type)) {
    throw new Error(`Invalid OneBot 11 segment type "${type}"`)
  }
}

/**
 * Normalize a plain event object or OB11BaseEvent instance so transport layers can always call
 * `getSummaryEventName()`, read `time` / `self_id`, and `cloneObj()` without losing prototype methods.
 */
export function normalizeOB11Event(input: OB11DispatchEvent): OB11BaseEvent {
  if (input instanceof OB11BaseEvent) {
    if (typeof input.time !== 'number') {
      input.time = Math.floor(Date.now() / 1000)
    }
    if (typeof input.self_id !== 'number') {
      input.self_id = 0
    }
    return input
  }
  if (typeof (input as OB11BaseEvent).getSummaryEventName === 'function') {
    const existing = input as OB11BaseEvent
    if (typeof existing.time !== 'number') {
      existing.time = Math.floor(Date.now() / 1000)
    }
    if (typeof existing.self_id !== 'number') {
      existing.self_id = 0
    }
    return existing
  }
  const normalized = Object.assign(Object.create(OB11BaseEvent.prototype), input) as OB11BaseEvent
  if (typeof normalized.time !== 'number') {
    normalized.time = Math.floor(Date.now() / 1000)
  }
  if (typeof normalized.self_id !== 'number') {
    normalized.self_id = 0
  }
  return normalized
}

export class OB11ExtensionRegistry {
  readonly beforeIncomingSegments: OB11IncomingSegmentHandler[] = []
  readonly afterIncomingSegments: OB11IncomingSegmentHandler[] = []
  readonly outgoingSegmentStacks = new Map<string, OB11OutgoingSegmentHandler<any>[]>()
  readonly messageEventExtractors: OB11MessageEventExtractor[] = []
  readonly eventTransformers: OB11EventTransformer[] = []

  addIncomingSegment(handler: OB11IncomingSegmentHandler, options?: RegisterIncomingSegmentOptions): () => void {
    const list = options?.priority === 'after' ? this.afterIncomingSegments : this.beforeIncomingSegments
    list.push(handler)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const idx = list.lastIndexOf(handler)
      if (idx !== -1) list.splice(idx, 1)
    }
  }

  addOutgoingSegment<Data extends Record<string, any> = Record<string, any>>(
    type: string,
    handler: OB11OutgoingSegmentHandler<Data>,
    options?: RegisterOutgoingSegmentOptions,
  ): () => void {
    validateSegmentType(type)
    const existing = this.outgoingSegmentStacks.get(type)
    const alreadyRegistered = BUILTIN_OUTGOING_SEGMENT_TYPES.has(type) || (existing !== undefined && existing.length > 0)
    if (alreadyRegistered && !options?.override) {
      throw new Error(`OneBot 11 outgoing segment "${type}" is already registered`)
    }
    const stack = existing ?? []
    if (!existing) this.outgoingSegmentStacks.set(type, stack)
    stack.push(handler)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.outgoingSegmentStacks.get(type)
      if (!current) return
      const idx = current.lastIndexOf(handler)
      if (idx !== -1) current.splice(idx, 1)
      if (current.length === 0) this.outgoingSegmentStacks.delete(type)
    }
  }

  getOutgoingSegmentHandler(type: string): OB11OutgoingSegmentHandler<any> | undefined {
    const stack = this.outgoingSegmentStacks.get(type)
    return stack && stack.length > 0 ? stack[stack.length - 1] : undefined
  }

  addMessageEvent(extractor: OB11MessageEventExtractor): () => void {
    this.messageEventExtractors.push(extractor)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const idx = this.messageEventExtractors.lastIndexOf(extractor)
      if (idx !== -1) this.messageEventExtractors.splice(idx, 1)
    }
  }

  addEventTransform(transformer: OB11EventTransformer): () => void {
    this.eventTransformers.push(transformer)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const idx = this.eventTransformers.lastIndexOf(transformer)
      if (idx !== -1) this.eventTransformers.splice(idx, 1)
    }
  }
}

export function getOB11Extensions(ctx: Context | undefined): OB11ExtensionRegistry | undefined {
  if (!ctx) return undefined
  const service = typeof ctx.get === 'function'
    ? (ctx.get('onebot') as unknown)
    : (ctx as unknown as { onebot?: unknown }).onebot
  if (!service || typeof service !== 'object') return undefined
  const registry = (service as { [ONEBOT_EXTENSIONS]?: unknown })[ONEBOT_EXTENSIONS]
  return registry instanceof OB11ExtensionRegistry ? registry : undefined
}
