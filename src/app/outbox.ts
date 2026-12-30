/** Reliable outbound message delivery backed by persistent receipts and retried reply effects. */
import type { OutboundMessage, Outbox as OutboxPort, ReplyStatus, Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { checkedImText } from '../infra/text.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { FAILURES_BEFORE_ERROR, Later, type Effects } from './effects.ts'
import type { DropReason, Receipt, Store } from './store.ts'
import type { SourceDelivery } from '../sources/kind.ts'

export interface OutboxHost {
  readonly store: Pick<Store, 'atomic' | 'receipts'>
  readonly effects: Pick<Effects, 'enqueue' | 'cancel' | 'handle' | 'idle' | 'pending'>
  readonly sources: Pick<SourceRegistry, 'instance' | 'channelAllowed' | 'send'>
  readonly commands: Commands
  paused(): boolean
  /** Fix transport correlations before delivery can race with another incoming event. */
  prepare?(message: OutboundMessage): OutboundMessage
  refreshText?(message: OutboundMessage): string | undefined
  obsolete?(message: OutboundMessage): boolean
  /** Additional destinations for the same explicit reply, persisted atomically with independent retry receipts. */
  mirrors?(message: OutboundMessage): OutboundMessage[]
  acknowledgementId?(ticketId: string, trigger: Trigger): string | undefined
}

/**
 * Persists outbound channel messages as receipts and delivers them sequentially through `Effects` and `SourceRegistry`.
 * Conversation notifications keep their original order through composition, retries and restarts.
 * Independent worker tickets retain their separate reply order and failure thresholds.
 * Messages wait while processing is paused or their source is unavailable, and settle as dropped when the target conversation is ignored or gone.
 */
export class Outbox implements OutboxPort {
  constructor(private readonly host: OutboxHost) {
    host.effects.handle('reply', (_payload, id) => this.deliver(id), { limit: () => host.paused() ? 0 : 1, retry: [5000, 300_000] })
  }
  /** Establish FIFO order before a model call, without putting private evidence in the send queue. */
  reserve(message: OutboundMessage): void {
    const { presentation: _presentation, ...envelope } = message
    this.host.store.receipts.add({ ...envelope, text: '' }, true)
  }

  /** Schedule only the ready head. Never reset an existing attempt's backoff when a follower arrives. */
  private wake(channel: OutboundMessage['channel']): void {
    const { store, effects } = this.host
    const head = store.receipts.firstInConversation(channel)
    if (head && !head.composing && !effects.pending('reply', head.id)) effects.enqueue('reply', head.id, {})
  }

  /** Record a message receipt and enqueue its delivery effect atomically; duplicate message IDs are ignored. */
  send(message: OutboundMessage, stage?: 'rendered'): void {
    // Validate IM reply length here; acknowledgements are already validated when decided.
    if (message.kind === 'reply' && message.channel.source === 'feishu') checkedImText(message.text)
    const { store, effects } = this.host
    store.atomic(() => {
      const previous = store.receipts.get(message.id)
      if (previous && !(stage === 'rendered' && previous.composing)) return
      let prepared = this.host.prepare?.(message) ?? message
      const mirrors = this.host.mirrors?.(prepared) ?? []
      if (mirrors.length) prepared = { ...prepared, channel: { ...prepared.channel,
        address: { ...prepared.channel.address, mirrorIds: JSON.stringify(mirrors.map(item => item.id)) } } }
      for (const outgoing of [prepared, ...mirrors]) {
        if (previous?.composing && outgoing.id === message.id) store.receipts.render(outgoing)
        else if (!store.receipts.add(outgoing)) continue
        if (outgoing.ticketId) effects.enqueue('reply', outgoing.id, {})
        else this.wake(outgoing.channel)
      }
    })
  }
  status(id: string): ReplyStatus | undefined { return this.host.store.receipts.get(id)?.status }
  acknowledgementId(ticketId: string, trigger: Trigger): string | undefined { return this.host.acknowledgementId?.(ticketId, trigger) }
  withdraw(id: string): void {
    const { store, effects } = this.host
    store.atomic(() => {
      const saved = store.receipts.get(id)
      const mirrors = saved?.channel.address.mirrorIds
      const ids: string[] = [id, ...mirrors ? JSON.parse(mirrors) as string[] : []]
      for (const outgoing of ids) {
        const pending = store.receipts.get(outgoing)
        if (!pending || !store.receipts.withdraw(outgoing)) continue
        effects.cancel('reply', outgoing)
        if (!pending.ticketId) this.wake(pending.channel)
      }
    })
  }
  sent(): Promise<void> { return this.host.effects.idle('reply') }
  private settle(receipt: Receipt, outcome: 'sent' | DropReason, details?: Omit<SourceDelivery, 'notDelivered'>): void {
    this.host.store.atomic(() => {
      this.host.store.receipts.settle(receipt, outcome, details)
      if (!receipt.ticketId) this.wake(receipt.channel)
    })
  }
  private async deliver(id: string): Promise<void> {
    const { store, sources, commands } = this.host
    const receipt = store.receipts.get(id)
    if (receipt?.status !== 'pending' || receipt.composing) return
    // A database upgraded with existing reply effects can already have several scheduled rows.
    if (!receipt.ticketId && store.receipts.firstInConversation(receipt.channel)?.id !== id) return
    if (this.host.obsolete?.(receipt)) { this.settle(receipt, 'obsolete'); return }
    if (!sources.instance(receipt.channel.source)?.enabled) throw new Later('The Source is off or not installed')
    // Hold later messages for the same ticket and conversation behind an earlier pending message until it exceeds the failure threshold.
    if (receipt.ticketId && store.receipts.behind(id, FAILURES_BEFORE_ERROR)) throw new Later('An earlier message of this ticket to this conversation waits')
    if (!sources.channelAllowed(receipt.channel)) { this.settle(receipt, 'channelIgnored'); return }
    // A permanently unreachable target (such as a recalled message or deleted Issue) settles as `channelGone` so its receipt prevents retries.
    if (this.host.refreshText) {
      const text = this.host.refreshText(receipt)
      if (text === undefined) { this.settle(receipt, 'obsolete'); return }
      if (text !== receipt.text) {
        store.receipts.refreshText(id, text)
        receipt.text = text
      }
    }
    const result = await sources.send(receipt, commands)
    if (result === 'waiting') throw new Later('The Source is not installed')
    if (typeof result === 'object') {
      const { notDelivered, ...details } = result
      this.settle(receipt, notDelivered ?? 'sent', details)
    } else this.settle(receipt, result === 'gone' ? 'channelGone' : 'sent')
  }
}
