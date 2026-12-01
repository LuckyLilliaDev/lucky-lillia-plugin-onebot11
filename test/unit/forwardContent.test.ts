import { describe, expect, it, vi } from 'vitest'
import type { Context } from 'cordis'
import { ChatType, ElementType, type RawMessage } from '@luckylillia-dev/plugin-nt-protocol/api'
import { encodeForwardReference } from '@luckylillia-dev/plugin-nt-protocol/helpers'
import { initActionMap } from '../../src/action'
import type { OB11ForwardMessage, OB11MessageForward } from '../../src/protocol'

function raw(elements: unknown[]): RawMessage {
  return { chatType: ChatType.Group, peerUin: 284840486, peerUid: '284840486', senderUin: 12345,
    sendNickName: 'fixture', msgSeq: 1, msgTime: 1700000000, elements } as RawMessage
}

describe('adapter-owned get_forward_msg', () => {
  it('returns the existing id+content extension without depending on the NTQQ legacy action registry', async () => {
    const nestedId = encodeForwardReference('root', 'inner')
    const inner = raw([{ elementType: ElementType.Text, textElement: { content: 'inner text', atType: 0 } }])
    const outer = raw([{ elementType: ElementType.MultiForward, multiForwardMsgElement: { resId: nestedId } }])
    const read = vi.fn(async (id: string) => ({ msgList: id === 'root' ? [outer] : [inner] }))
    const ctx = {
      ntMsgApi: { createForwardMsgReader: vi.fn(() => read) },
      qqProtocol: { selfInfo: { uin: '54321' } },
      store: { createMsgShortId: () => 1 },
      logger: { error: vi.fn(), warn: vi.fn() },
    } as unknown as Context
    const result = await initActionMap({ ctx }).get('get_forward_msg')!.handle({ message_id: 'root' }, { messageFormat: 'array', debug: false })
    expect(result.status).toBe('ok')
    const messages = (result.data as { messages: OB11ForwardMessage[] }).messages
    const segment = (messages[0].content as OB11MessageForward[])[0]
    expect(segment.data.id).toBe(nestedId)
    expect(segment.data.content?.[0].content).toEqual([{ type: 'text', data: { text: 'inner text' } }])
    expect(read.mock.calls.map(([id]) => id)).toEqual(['root', nestedId])
    expect('ntOnebot' in ctx).toBe(false)
  })
})
