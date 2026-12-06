export enum EventType {
  META = 'meta_event',
  REQUEST = 'request',
  NOTICE = 'notice',
  MESSAGE = 'message',
  MESSAGE_SENT = 'message_sent',
}

export abstract class OB11BaseEvent {
  [index: string]: any
  time = Math.floor(Date.now() / 1000)
  /** The account's number, filled in by the connection sending the event (connect/) */
  self_id = 0
  abstract post_type: EventType | (string & {})

  getSummaryEventName() {
    const subType = this[(this.post_type === 'message_sent' ? 'message' : this.post_type) + '_type']
    return subType !== undefined ? `${this.post_type}.${subType}` : String(this.post_type)
  }
}
