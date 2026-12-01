import { BaseAction, Schema } from '../BaseAction'
import { OB11ForwardMessage, OB11MessageDataType } from '../../types'
import { OB11Entities } from '../../entities'
import { ActionName } from '../types'
import { ParseMessageConfig } from '../../types'
import { decodeForwardReference } from '@luckylillia-dev/plugin-nt-protocol/helpers'

const MAX_DEPTH = 8
const MAX_MESSAGES = 1000
const MAX_ARCHIVES = 16

interface Payload {
  message_id: string // long msg id，gocq
  id?: string // long msg id, onebot11
}

interface Response {
  messages: OB11ForwardMessage[]
}

export class GetForwardMsg extends BaseAction<Payload, Response> {
  actionName = ActionName.GoCQHTTP_GetForwardMsg
  payloadSchema = Schema.object({
    message_id: Schema.string(),
    id: Schema.string()
  })

  protected async _handle(payload: Payload, config: ParseMessageConfig) {
    // gocq 标准: 这里的 message_id 是 send_forward_msg 返回的 forward_id (resId), 不是消息的 shortId
    const resId = payload.id || payload.message_id
    if (!resId) {
      throw new Error('message_id 不能为空')
    }
    const read = this.ctx.ntMsgApi.createForwardMsgReader()
    const ancestors = new Set<string>()
    const archives = new Set<string>()
    let remaining = MAX_MESSAGES
    const expand = async (id: string, depth: number): Promise<OB11ForwardMessage[]> => {
      const reference = decodeForwardReference(id)
      const key = JSON.stringify([reference.resId, reference.fileName ?? 'MultiMsg'])
      if (depth > MAX_DEPTH || ancestors.has(key) || remaining === 0) throw new Error('合并转发展开达到限制或遇到循环引用')
      if (!archives.has(reference.resId) && archives.size >= MAX_ARCHIVES) throw new Error('合并转发资源包数量超过限制')
      archives.add(reference.resId)
      ancestors.add(key)
      try {
        const data = await read(id)
        if (data.msgList.length > remaining) throw new Error('合并转发消息数量超过限制')
        remaining -= data.msgList.length
        const messages: OB11ForwardMessage[] = []
        for (const msg of data.msgList) {
          // This API returns structured nodes even if event messages use CQ strings.
          const res = await OB11Entities.message(this.ctx, msg, { ...config, messageFormat: 'array' })
          if (!res) continue
          if (Array.isArray(res.message)) {
            for (const segment of res.message) {
              if (segment.type !== OB11MessageDataType.Forward || !segment.data.id) continue
              try {
                segment.data.content = await expand(segment.data.id, depth + 1)
              } catch (error) {
                // Preserve the ID and the other messages; absent content means it was not expanded.
                this.ctx.logger.warn('内层合并转发未展开：', (error as Error).message)
              }
            }
          }
          messages.push({
            content: res.message,
            sender: {
              nickname: res.sender.nickname,
              user_id: res.sender.user_id
            },
            time: res.time,
            message_format: res.message_format,
            message_type: res.message_type
          })
        }
        return messages
      } finally {
        ancestors.delete(key)
      }
    }
    return { messages: await expand(resId, 0) }
  }
}
