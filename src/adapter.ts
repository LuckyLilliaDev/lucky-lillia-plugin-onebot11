import { Context, Service } from 'cordis'
import { OB11Entities } from './protocol'
import {
  ChatType,
  GroupNotificationType,
  RawMessage,
} from '@luckylillia-dev/plugin-nt-protocol/api'
import {
  OB11GroupRequestAddEvent,
  OB11GroupRequestInviteBotEvent,
} from './protocol'
import { OB11FriendRequestEvent } from './protocol'
import { GroupDecreaseSubType, OB11GroupDecreaseEvent } from './protocol'
import { OB11Config } from './config'
import { OB11WebSocket, OB11WebSocketReverse } from './connect/ws'
import { OB11Http, OB11HttpPost } from './connect/http'
import { OB11BaseEvent } from './protocol'
import { initActionMap } from './action'
import { OB11GroupAdminNoticeEvent } from './protocol'
import { OB11ProfileLikeEvent } from './protocol'
import {
  OB11FriendPokeEvent,
  OB11GroupPokeEvent,
} from './protocol'
import { OB11GroupDismissEvent } from './protocol'
import {
  ActionHost,
  BaseAction,
  normalizeOB11Event,
  OB11ActionDefinition,
  OB11ActionHandler,
  OB11DispatchEvent,
  OB11EventTransformer,
  OB11ExtensionRegistry,
  OB11IncomingSegmentHandler,
  OB11MessageEventExtractor,
  OB11OutgoingSegmentHandler,
  ONEBOT_EXTENSIONS,
  Onebot11Service,
  ParseMessageConfig,
  RegisterActionOptions,
  RegisterIncomingSegmentOptions,
  RegisterOutgoingSegmentOptions,
  validateActionName,
} from './protocol'
import { cloneObj } from './support'
import { OB11GroupMsgEmojiLikeEvent } from './protocol'
import { GroupEssenceEvent } from './protocol'
import { GroupBanEvent } from './protocol'
import { OB11GroupTitleEvent } from './protocol'
import { OB11FriendAddNoticeEvent } from './protocol'
import { OB11GroupCardEvent } from './protocol'
import { encodeGroupRequestFlag } from './protocol'
import { OB11GroupRecallNoticeEvent } from './protocol'
import { OB11FriendRecallNoticeEvent } from './protocol'
import { OB11GroupIncreaseEvent } from './protocol'

const ACTION_SUFFIXES = ['', '_async', '_rate_limited'] as const

class FunctionalAction<PayloadType, ReturnDataType> extends BaseAction<PayloadType, ReturnDataType> {
  actionName: string
  payloadSchema?: OB11ActionDefinition<PayloadType, ReturnDataType>['schema']
  private readonly fn: OB11ActionDefinition<PayloadType, ReturnDataType>['handle']

  constructor(host: ActionHost, name: string, def: OB11ActionDefinition<PayloadType, ReturnDataType>) {
    super(host)
    this.actionName = name
    this.payloadSchema = def.schema
    this.fn = def.handle
  }

  protected async _handle(payload: PayloadType, config: ParseMessageConfig): Promise<ReturnDataType> {
    return await this.fn(payload, config)
  }
}

class Onebot11Adapter extends Service implements Onebot11Service {
  static inject = [
    'ntMsgApi', 'ntFileApi', 'ntFriendApi',
    'ntGroupApi', 'ntUserApi', 'ntWebApi',
    'ntSystemApi', 'store', 'app',
    'qqProtocol', 'timer', 'config'
  ]
  private readonly adapterCtx: Context
  private connect: (OB11Http | OB11HttpPost | OB11WebSocket | OB11WebSocketReverse)[]
  readonly actionMap: Map<string, BaseAction<unknown, unknown>>
  readonly [ONEBOT_EXTENSIONS] = new OB11ExtensionRegistry()
  private readonly actionStacks = new Map<string, BaseAction<unknown, unknown>[]>()
  private reportOfflineMessage: boolean
  private reportSelfMessage: boolean
  private stopped = false

  constructor(public ctx: Context, public config: Onebot11Adapter.Config) {
    super(ctx, 'onebot')
    this.adapterCtx = ctx
    this.actionMap = initActionMap(this)
    this.reportOfflineMessage = false
    this.reportSelfMessage = false
    this.connect = config.connect.map(item => {
      if (item.reportOfflineMessage) {
        this.reportOfflineMessage = true
      }
      if (item.reportSelfMessage) {
        this.reportSelfMessage = true
      }
      if (item.type === 'http') {
        return new OB11Http(ctx, {
          ...item,
          actionMap: this.actionMap
        })
      } else if (item.type === 'http-post') {
        return new OB11HttpPost(ctx, item)
      } else if (item.type === 'ws') {
        return new OB11WebSocket(ctx, {
          ...item,
          actionMap: this.actionMap
        })
      } else if (item.type === 'ws-reverse') {
        return new OB11WebSocketReverse(ctx, {
          ...item,
          actionMap: this.actionMap
        })
      } else {
        throw new Error('incorrect ob11 connect type')
      }
    })
  }

  private async stopConnections() {
    this.stopped = true
    for (const item of this.connect) {
      try {
        await item.stop()
      } catch (e) {
        this.ctx.logger.error('关闭 OneBot 11 连接失败', e)
      }
    }
  }

  async [Service.init]() {
    try {
      await this.start()
    } catch (e) {
      await this.stopConnections()
      throw e
    }
    // The plugin page stops adapters at runtime, so release the ports the connections hold
    return () => this.stopConnections()
  }

  public registerAction(action: BaseAction<any, any>, options?: RegisterActionOptions): () => void
  public registerAction<PayloadType = any, ReturnDataType = unknown>(
    name: string,
    handler: OB11ActionHandler<PayloadType, ReturnDataType>,
    options?: RegisterActionOptions,
  ): () => void
  public registerAction(
    actionOrName: BaseAction<any, any> | string,
    handlerOrOptions?: OB11ActionHandler<any, any> | RegisterActionOptions,
    maybeOptions?: RegisterActionOptions,
  ): () => void {
    let name: string
    let action: BaseAction<unknown, unknown>
    let options: RegisterActionOptions | undefined

    if (typeof actionOrName === 'string') {
      name = actionOrName
      options = maybeOptions
      const def = typeof handlerOrOptions === 'function'
        ? { handle: handlerOrOptions }
        : (handlerOrOptions as OB11ActionDefinition<any, any> | undefined)
      if (!def || typeof def.handle !== 'function') {
        throw new Error(`OneBot 11 action "${name}" requires a handler function`)
      }
      action = new FunctionalAction({ ctx: this.ctx }, name, def) as BaseAction<unknown, unknown>
    } else {
      if (!(actionOrName instanceof BaseAction)) {
        throw new Error('OneBot 11 action must be a BaseAction instance or (name, handler)')
      }
      name = actionOrName.actionName
      action = actionOrName as BaseAction<unknown, unknown>
      options = handlerOrOptions as RegisterActionOptions | undefined
    }

    validateActionName(name)
    return this.ctx.effect(() => {
      if (!options?.override && this.actionMap.has(name)) {
        throw new Error(`OneBot 11 action "${name}" is already registered`)
      }
      let stack = this.actionStacks.get(name)
      if (!stack) {
        const existing = this.actionMap.get(name)
        stack = existing ? [existing] : []
        this.actionStacks.set(name, stack)
      }
      stack.push(action)
      for (const suffix of ACTION_SUFFIXES) {
        this.actionMap.set(name + suffix, action)
      }
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        const current = this.actionStacks.get(name)
        if (!current) return
        const idx = current.lastIndexOf(action)
        if (idx !== -1) current.splice(idx, 1)
        if (current.length > 0) {
          const top = current[current.length - 1]
          for (const suffix of ACTION_SUFFIXES) {
            this.actionMap.set(name + suffix, top)
          }
        } else {
          this.actionStacks.delete(name)
          for (const suffix of ACTION_SUFFIXES) {
            this.actionMap.delete(name + suffix)
          }
        }
      }
    }, `onebot.action(${name})`)
  }

  public registerMessageEvent(extractor: OB11MessageEventExtractor): () => void {
    return this.ctx.effect(
      () => this[ONEBOT_EXTENSIONS].addMessageEvent(extractor),
      'onebot.messageEvent',
    )
  }

  public registerEventTransform(transformer: OB11EventTransformer): () => void {
    return this.ctx.effect(
      () => this[ONEBOT_EXTENSIONS].addEventTransform(transformer),
      'onebot.eventTransform',
    )
  }

  public registerIncomingSegment(
    handler: OB11IncomingSegmentHandler,
    options?: RegisterIncomingSegmentOptions,
  ): () => void {
    return this.ctx.effect(
      () => this[ONEBOT_EXTENSIONS].addIncomingSegment(handler, options),
      `onebot.incomingSegment(${options?.priority ?? 'before'})`,
    )
  }

  public registerOutgoingSegment<Data extends Record<string, any> = Record<string, any>>(
    type: string,
    handler: OB11OutgoingSegmentHandler<Data>,
    options?: RegisterOutgoingSegmentOptions,
  ): () => void {
    return this.ctx.effect(
      () => this[ONEBOT_EXTENSIONS].addOutgoingSegment(type, handler, options),
      `onebot.outgoingSegment(${type})`,
    )
  }

  private applyEventTransformers(
    initial: OB11BaseEvent,
    context: { ctx: Context; self?: boolean; offline?: boolean },
    deliver: (event: OB11BaseEvent) => void,
  ): void {
    const transformers = this[ONEBOT_EXTENSIONS].eventTransformers
    if (transformers.length === 0) {
      deliver(initial)
      return
    }
    const snapshot = [...transformers]
    const runFrom = async (startIndex: number, current: OB11BaseEvent) => {
      let ev: OB11BaseEvent = current
      for (let i = startIndex; i < snapshot.length; i++) {
        try {
          const res = await snapshot[i](ev, context)
          if (res === null || res === false) return
          if (res !== undefined) ev = normalizeOB11Event(res)
        } catch (e) {
          this.adapterCtx.logger.error('OneBot 11 event transformer error', e)
        }
      }
      deliver(ev)
    }

    let current: OB11BaseEvent = initial
    for (let i = 0; i < snapshot.length; i++) {
      let res: ReturnType<OB11EventTransformer>
      try {
        res = snapshot[i](current, context)
      } catch (e) {
        this.adapterCtx.logger.error('OneBot 11 event transformer error', e)
        continue
      }
      if (res && typeof (res as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(res)
          .then((resolved) => {
            if (resolved === null || resolved === false) return
            const nextEvent = resolved !== undefined ? normalizeOB11Event(resolved) : current
            return runFrom(i + 1, nextEvent)
          }, (e) => {
            this.adapterCtx.logger.error('OneBot 11 event transformer error', e)
            return runFrom(i + 1, current)
          })
        return
      }
      if (res === null || res === false) return
      if (res !== undefined) current = normalizeOB11Event(res as OB11DispatchEvent)
    }
    deliver(current)
  }

  public dispatch(event: OB11DispatchEvent) {
    if (this.stopped) return
    const normalized = normalizeOB11Event(event)
    this.applyEventTransformers(normalized, { ctx: this.adapterCtx }, (finalEvent) => {
      if (this.stopped) return
      for (const item of this.connect) {
        item.emitEvent(finalEvent)
      }
    })
  }

  public dispatchMessageLike(event: OB11DispatchEvent, self = false, offline = false) {
    if (this.stopped) return
    const normalized = normalizeOB11Event(event)
    this.applyEventTransformers(normalized, { ctx: this.adapterCtx, self, offline }, (finalEvent) => {
      if (this.stopped) return
      if (this.connect.length === 1) {
        this.connect[0].emitMessageLikeEvent(finalEvent, self, offline)
        return
      }
      for (const item of this.connect) {
        // 这里不 copy 出来的话，更改了 msg.message 会影响下一个 connect
        item.emitMessageLikeEvent(cloneObj(finalEvent), self, offline)
      }
    })
  }

  private async handleMsg(message: RawMessage, self: boolean, offline: boolean) {
    if (this.stopped) return
    if (offline && !this.reportOfflineMessage) {
      return
    }
    if (self && !this.reportSelfMessage) {
      return
    }

    OB11Entities.message(this.ctx, message).then(msg => {
      if (!msg || this.stopped) {
        return
      }
      const isSelfMsg = msg.user_id.toString() === this.ctx.qqProtocol.selfInfo.uin
      if (isSelfMsg) {
        msg.target_id = +message.peerUin
      }
      this.dispatchMessageLike(msg, self, offline)
    }).catch(e => {
      if (!this.stopped) this.ctx.logger.error('handling incoming messages', e)
    })

    OB11Entities.groupEvent(this.ctx, message).then(groupEvent => {
      if (this.stopped) return
      if (groupEvent) {
        if (Array.isArray(groupEvent)) {
          for (const item of groupEvent) {
            this.dispatchMessageLike(item, self, offline)
          }
        } else {
          this.dispatchMessageLike(groupEvent, self, offline)
        }
      }
    }).catch(e => {
      if (!this.stopped) this.ctx.logger.error('handling incoming group events', e)
    })

    for (const extractor of [...this[ONEBOT_EXTENSIONS].messageEventExtractors]) {
      Promise.resolve()
        .then(() => extractor(message, { ctx: this.adapterCtx, self, offline }))
        .then(customEvent => {
          if (!customEvent || this.stopped) return
          const items = Array.isArray(customEvent) ? customEvent : [customEvent]
          for (const item of items) {
            this.dispatchMessageLike(item, self, offline)
          }
        })
        .catch(e => {
          if (!this.stopped) this.adapterCtx.logger.error('handling custom message event', e)
        })
    }
  }

  public async start() {
    if (this.config.enable) {
      for (const item of this.connect) {
        if (item.config.enable) {
          await item.start()
        }
      }
    }
    this.ctx.on('nt/message-created', (data) => {
      // 自己发送的消息不会进这里，而是走 nt/message-sent
      this.handleMsg(data.message, false, false)
    })

    this.ctx.on('nt/message-deleted', async (data) => {
      // 群撤回推送里的 random 偶尔是 0, 而 shortId 依赖它: 先按 (peerUid, msgSeq) 找原消息拿真的 random
      let resolved = data
      if (data.chatType === ChatType.Group && data.msgRandom === 0) {
        const cached = this.ctx.store.getMsgBySeq(data.peerUid, data.msgSeq)
        if (cached) {
          resolved = { ...data, msgRandom: cached.msgRandom, msgId: cached.msgId }
        } else {
          return
        }
      }
      const shortId = this.ctx.store.createMsgShortId(resolved)
      let event
      if (resolved.chatType === ChatType.Group) {
        event = new OB11GroupRecallNoticeEvent(
          resolved.peerUin,
          resolved.senderUin,
          resolved.operatorUin,
          shortId
        )
      } else {
        event = new OB11FriendRecallNoticeEvent(resolved.senderUin, shortId)
      }
      this.dispatch(event)
    })

    this.ctx.on('nt/message-sent', (data) => {
      this.handleMsg(data.message, true, false)
    })

    this.ctx.on('nt/group-join-request', (data) => {
      const event = new OB11GroupRequestAddEvent(
        data.groupCode,
        data.initiatorUin,
        encodeGroupRequestFlag(data.groupCode, data.notificationSeq, GroupNotificationType.JoinRequest, data.isDoubt),
        data.comment,
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/group-invited-join-request', (data) => {
      const event = new OB11GroupRequestAddEvent(
        data.groupCode,
        data.targetUserUin,
        encodeGroupRequestFlag(data.groupCode, data.notificationSeq, GroupNotificationType.InvitedJoinRequest, false),
        '',
        data.initiatorUin,
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/group-invitation', (data) => {
      const event = new OB11GroupRequestInviteBotEvent(
        data.groupCode,
        data.initiatorUin,
        encodeGroupRequestFlag(data.groupCode, data.invitationSeq, GroupNotificationType.Invitation, false),
        ''
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/group-disband', (data) => {
      const event = new OB11GroupDismissEvent(
        data.groupCode,
        data.operatorUin
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/group-nudge', (data) => {
      const userId = data.senderUin
      const targetId = data.receiverUin
      if (!userId || !targetId) return
      const rawInfo: Record<string, unknown>[] = [
        { col: '1', jp: '', nm: '', tp: '0', type: 'qq', uid: userId.toString() },
        { col: '1', jp: '', txt: data.displayAction, type: 'nor' },
        { col: '1', jp: '', nm: '', tp: '0', type: 'qq', uid: targetId.toString() },
      ]
      if (data.displaySuffix) {
        rawInfo.push({ col: '1', jp: '', txt: data.displaySuffix, type: 'nor' })
      }
      if (data.displayActionImgUrl) {
        rawInfo.push({ src: data.displayActionImgUrl, type: 'img' })
      }
      const event = new OB11GroupPokeEvent(
        data.groupCode,
        userId,
        targetId,
        rawInfo
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/group-admin-changed', (data) => {
      const event = new OB11GroupAdminNoticeEvent(
        data.isSet ? 'set' : 'unset',
        data.groupCode,
        data.targetUin
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/group-message-reaction', async (data) => {
      const peer = {
        chatType: ChatType.Group,
        peerUid: data.groupCode.toString()
      }
      const cached = this.ctx.store.getMsgBySeq(peer.peerUid, data.msgSeq)
      let messageId
      if (cached) {
        messageId = this.ctx.store.createMsgShortId(cached)
      } else {
        const { msgList } = await this.ctx.ntMsgApi.getSingleMsg(peer, data.msgSeq)
        messageId = this.ctx.store.createMsgShortId(msgList[0])
      }
      const event = new OB11GroupMsgEmojiLikeEvent(
        data.groupCode,
        data.operatorUin,
        messageId,
        [{
          emoji_id: data.faceId,
          count: data.count
        }],
        data.isAdd
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/group-essence-message-changed', (data) => {
      const messageId = this.ctx.store.createMsgShortId({
        msgId: data.msgId,
        msgSeq: data.msgSeq,
        msgRandom: data.msgRandom,
        peerUid: data.groupCode.toString(),
        senderUid: data.senderUid,
        chatType: ChatType.Group
      })
      const event = new GroupEssenceEvent(
        data.groupCode,
        messageId,
        data.senderUin,
        data.operatorUin,
        data.isSet ? 'add' : 'delete',
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/group-whole-mute', (data) => {
      const event = new GroupBanEvent(
        data.groupCode,
        0,
        data.operatorUin,
        data.isMute ? -1 : 0,
        data.isMute ? 'ban' : 'lift_ban'
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/group-mute', (data) => {
      const event = new GroupBanEvent(
        data.groupCode,
        data.memberUin,
        data.operatorUin,
        data.duration,
        data.duration !== 0 ? 'ban' : 'lift_ban'
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/group-member-added', (data) => {
      const event = new OB11GroupIncreaseEvent(
        data.groupCode,
        data.memberUin,
        data.operatorUin ?? data.invitorUin!,
        data.operatorUid ? 'approve' : 'invite'
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/group-member-removed', (data) => {
      let subType: GroupDecreaseSubType = 'leave'
      if (data.operatorUin) {
        if (data.memberUin === +this.ctx.qqProtocol.selfInfo.uin) {
          subType = 'kick_me'
        } else {
          subType = 'kick'
        }
      }
      const event = new OB11GroupDecreaseEvent(
        data.groupCode,
        data.memberUin,
        data.operatorUin ?? data.memberUin,
        subType
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/group-member-card-name-changed', (data) => {
      const event = new OB11GroupCardEvent(
        data.groupCode,
        data.uin,
        data.newCardName,
        data.oldCardName
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/group-member-special-title-changed', (data) => {
      const event = new OB11GroupTitleEvent(
        data.groupCode,
        data.uin,
        data.newSpecialTitle
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/friend-request', (data) => {
      const event = new OB11FriendRequestEvent(
        data.initiatorUin,
        data.comment,
        data.initiatorUid,
        data.via
      )
      this.dispatch(event)
    })

    this.ctx.on('nt/friend-added', (data) => {
      const event = new OB11FriendAddNoticeEvent(data.uin)
      this.dispatch(event)
    })

    this.ctx.on('nt/friend-nudge', (data) => {
      const userId = data.uin
      const targetId = data.isSelfReceive ? +this.ctx.qqProtocol.selfInfo.uin : data.uin
      if (!userId || !targetId) return
      const rawInfo: Record<string, unknown>[] = [
        { col: '1', jp: '', nm: '', tp: '0', type: 'qq', uid: userId.toString() },
        { col: '1', jp: '', txt: data.displayAction, type: 'nor' },
        { col: '1', jp: '', nm: '', tp: '0', type: 'qq', uid: targetId.toString() },
      ]
      if (data.displaySuffix) {
        rawInfo.push({ col: '1', jp: '', txt: data.displaySuffix, type: 'nor' })
      }
      if (data.displayActionImgUrl) {
        rawInfo.push({ src: data.displayActionImgUrl, type: 'img' })
      }
      this.dispatch(new OB11FriendPokeEvent(userId, targetId, rawInfo))
    })

    this.ctx.on('nt/profile-like', (data) => {
      const event = new OB11ProfileLikeEvent(
        data.uin,
        data.nick,
        data.times
      )
      this.dispatch(event)
    })
  }
}

namespace Onebot11Adapter {
  export interface Config extends OB11Config {}
}

export default Onebot11Adapter
