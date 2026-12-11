/** feishu data source: configuration, normalization, context, transport and lifecycle. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger, type OutboundMessage, threadKey, type Thread } from '../core/index.ts'
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { type Agent } from '@deepseek-ai/dsh-agent'
import { type ImageAttachmentRef, type ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import { type Commands, validItems, CliError, type Tally } from '../infra/commands.ts'
import { type ContextMessage, type ThreadContext, type ChannelLink, type ChannelLinks, type Localized, type SourceDelivery, type SourceKind } from './kind.ts'
import { checkedImText, escapeRegExp } from '../infra/text.ts'
import { type SourceContext, health, sourceContext } from './host.ts'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { type FeishuBot, FeishuBotSchema } from '../deployment.ts'
import { family, KV } from '../kv.ts'
import { cursorAt, POLL_HORIZON_MS, polled, pollThreads as pollEach } from './poll.ts'
import { type Context } from '@deepseek-ai/cordis'
import { type SourceRegistry } from './registry.ts'
import { maxProjectAttachments, projectMessageReceived, type MessageAttachment } from './project-message.ts'
import { AttachmentReadError, maxAttachmentBytes } from '../app/attachment-text.ts'
import { tmpdir } from 'node:os'
import { allowedSender } from '../policy.ts'

// feishu-trigger: provider implementation
export const SOURCE = 'feishu'
/** Constructs a Feishu reply channel address; records `direct` explicitly because both group and direct chat IDs start with `oc_`. */
export const feishuChannel = (chatId: string, messageId: string, direct = false): ChannelRef =>
  ({ source: SOURCE, thread: `feishu:${chatId}`, address: { chatId, messageId, ...direct ? { direct: 'true' } : {} } })
/** A message as the live event consumer prints it; the history and topic-page paths normalize what they read into this shape. */
const EventSchema = z.object({ message_id: z.string(), chat_id: z.string(), chat_type: z.enum(['p2p', 'group']),
  sender_id: z.string(), sender_name: z.string().optional(), sender_type: z.enum(['user', 'bot']), content: z.string(), create_time: z.string(),
  mentions: z.array(z.object({ id: z.string(), key: z.string().optional(), name: z.string().optional() })).default([]),
  msg_type: z.string().optional(), root_id: z.string().optional(), parent_id: z.string().optional(), thread_id: z.string().optional(), message_app_link: z.url().optional() })
export type FeishuEvent = z.infer<typeof EventSchema>
export const feishuThreadId = (chatId: string, rootId: string | undefined, messageId: string): string => `${chatId}:${rootId ?? messageId}`
/** Deterministic trigger ID for a Feishu message; every read path for this message produces the same ID. */
export const feishuTriggerId = (messageId: string): string => key('feishu', messageId)
/** Replaces only original mention tokens, keeping unresolved numbered placeholders intact. */
export function withMentionNames(text: string, mentions: { key?: string | undefined; name?: string | undefined }[]): string {
  const names = new Map<string, string>()
  for (const { key, name } of mentions) {
    if (key && name && !names.has(key)) names.set(key, name)
  }
  if (!names.size) return text
  // Match longer literal keys first. A numbered prefix cannot match before another digit.
  const keys = [...names.keys()].sort((a, b) => b.length - a.length)
  const alternatives = keys.map(key => escapeRegExp(key) + (/^@_user_\d+$/.test(key) ? '(?!\\d)' : ''))
  return text.replace(new RegExp(alternatives.join('|'), 'g'), key => `@${names.get(key)}`)
}
/**
 * Parses a Feishu message timestamp into an ISO-8601 string: live events and the history API return epoch milliseconds as a
 * string, whereas topic/thread pages return a local timestamp string such as `2026-09-11 12:00`.
 */
export function feishuTime(value: string): string {
  const time = /^\d+$/.test(value) ? Number(value) : Date.parse(value)
  if (!Number.isFinite(time)) throw new Error(`Unreadable Feishu message time: ${value}`)
  return new Date(time).toISOString()
}
/** Converts a normalized Feishu event into a Trigger, returning undefined for messages sent by the bot itself. */
export function feishuTrigger(input: unknown, botId: string, botAppId: string): Trigger | undefined {
  const event = EventSchema.parse(input)
  if (event.sender_id === botId || event.sender_id === botAppId) return
  const direct = event.chat_type === 'p2p'
  const mentioned = event.mentions.some(mention => mention.id === botId || mention.id === botAppId)
  const thread = feishuThreadId(event.chat_id, event.root_id, event.message_id)
  return { id: feishuTriggerId(event.message_id), source: SOURCE, threads: [{ source: SOURCE, id: thread }],
    actor: { source: SOURCE, id: event.sender_id }, human: event.sender_type === 'user',
    ...(direct ? { addressed: 'direct' as const } : mentioned ? { addressed: 'mention' as const } : {}),
    at: feishuTime(event.create_time), text: withMentionNames(event.content, event.mentions),
    channel: feishuChannel(event.chat_id, event.message_id, direct), ...(event.message_app_link ? { url: event.message_app_link } : {}),
    meta: { chatId: event.chat_id, messageId: event.message_id, direct, mentioned,
      ...(event.sender_name?.trim() ? { senderName: event.sender_name.trim().slice(0, 200) } : {}),
      ...(event.msg_type && event.msg_type !== 'text' ? { messageType: event.msg_type } : {}),
      ...(event.mentions.length ? { projectMentionIds: event.mentions.map(item => item.id).filter(id => id !== botId && id !== botAppId) } : {}),
      ...(event.root_id ? { rootId: event.root_id } : {}),
      ...(event.parent_id ? { parentId: event.parent_id } : {}), ...(event.thread_id ? { threadId: event.thread_id } : {}) } }
}
export const feishuParent = (trigger: Trigger): string | undefined =>
  trigger.source === SOURCE && typeof trigger.meta.parentId === 'string' ? feishuTriggerId(trigger.meta.parentId) : undefined
export function feishuRef(trigger: Trigger): FeishuRef | undefined {
  const meta = trigger.meta as { chatId?: string; messageId?: string }
  if (trigger.source !== SOURCE || !meta.chatId || !meta.messageId) return undefined
  return { triggerId: trigger.id, chatId: meta.chatId, messageId: meta.messageId, at: trigger.at }
}
/** A message from the history API; a deleted message may have no body/content. */
export const HistoricalMessageSchema = z.looseObject({
  message_id: z.string(), chat_id: z.string(), create_time: z.string(),
  root_id: z.string().optional(), parent_id: z.string().optional(), thread_id: z.string().optional(),
  deleted: z.boolean().optional(), message_app_link: z.string().optional(), msg_type: z.string().optional(),
  sender: z.looseObject({ id: z.string().default(''), sender_type: z.string() }),
  body: z.looseObject({ content: z.string() }).optional(),
  mentions: z.array(z.looseObject({ id: z.string(), key: z.string().optional(), name: z.string().optional() })).optional(),
})
export type HistoricalMessage = z.infer<typeof HistoricalMessageSchema>
/** One page of the history API; items are validated individually so an unreadable item is skipped alone. */
export const HistoryPageSchema = z.looseObject({
  items: z.array(z.unknown()).default([]), has_more: z.boolean().default(false), page_token: z.string().optional(),
})
export function historyText(message: HistoricalMessage): string {
  let content: unknown
  try { content = JSON.parse(message.body?.content ?? '') }
  catch { content = message.body?.content ?? '' /* Feishu also returns plain-text system messages. */ }
  const plain = content && typeof content === 'object' && 'text' in content && typeof content.text === 'string' ? content.text : undefined
  return typeof content === 'string' ? content : plain ?? JSON.stringify(content)
}
export function historyEvent(message: HistoricalMessage, chatId: string, direct: boolean): unknown {
  return { message_id: message.message_id, chat_id: chatId, chat_type: direct ? 'p2p' : 'group', create_time: message.create_time,
    sender_id: message.sender.id, sender_type: message.sender.sender_type === 'user' ? 'user' : 'bot', content: historyText(message),
    mentions: message.mentions ?? [], msg_type: message.msg_type, root_id: message.root_id, parent_id: message.parent_id, thread_id: message.thread_id,
    message_app_link: message.message_app_link }
}
/**
 * Adapts a topic-page message into the live-event schema, falling back to `root` when Feishu omits `root_id` on replies;
 * an app's message carries its bot's `open_bot_id`, and a deleted message may have no content.
 */
export function topicEvent(message: FeishuMessage, chatId: string, direct: boolean, root: string): unknown {
  return { message_id: message.message_id, chat_id: chatId, chat_type: direct ? 'p2p' : 'group', create_time: message.create_time,
    sender_id: message.sender.open_bot_id ?? message.sender.id, sender_type: message.sender.sender_type === 'user' ? 'user' : 'bot',
    content: message.content ?? '', msg_type: message.msg_type, mentions: message.mentions ?? [], parent_id: message.parent_id, thread_id: message.thread_id,
    root_id: message.root_id ?? (message.message_id === root ? undefined : root), message_app_link: message.message_app_link }
}

// feishu-image: provider implementation
/** Extracts Feishu image keys from message text so keys remain paired with the originating message; arbitrary remote IDs are not accepted. */
export function admissionImageKeys(text: string): string[] {
  return [...new Set(text.match(/\bimg_[a-zA-Z0-9_-]+\b/g) ?? [])]
}
type ProjectFile = MessageAttachment & { fileKey: string }
const quotedProjectFiles = family<ProjectFile[], [string]>('feishu-project-files:')
const attachmentDescriptor = ({ fileKey: _fileKey, ...attachment }: ProjectFile) => attachment
function projectFiles(trigger: Trigger): ProjectFile[] {
  const ref = feishuRef(trigger)
  if (!ref) return []
  let body: Record<string, unknown> | undefined
  try { body = z.record(z.string(), z.unknown()).safeParse(JSON.parse(trigger.text)).data } catch {}
  const fileKey = trigger.meta.messageType === 'file' && typeof body?.file_key === 'string' &&
    /^file_[\w-]{1,240}$/.test(body.file_key) ? body.file_key : undefined
  if (fileKey) return [{ id: key(ref.messageId, fileKey), nativeMessageId: ref.messageId, fileKey,
    name: typeof body?.file_name === 'string' ? body.file_name.slice(0, 180) || '飞书附件' : '飞书附件' }]
  if (!['image', 'post'].includes(String(trigger.meta.messageType)) && !body?.image_key) return []
  const keys = [...admissionImageKeys(trigger.text)].slice(0, maxProjectAttachments)
  return keys.map((fileKey, index) => ({ id: key(ref.messageId, fileKey), nativeMessageId: ref.messageId,
    fileKey, kind: 'image', name: `图片 ${index + 1}` }))
}

function feishuDocumentLink(link: string): string | undefined {
  const url = URL.parse(link)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port ||
    !/^[\w-]+\.(?:feishu\.cn|larksuite\.com)$/i.test(url.hostname) ||
    !/^\/docx\/[a-zA-Z0-9_-]{1,150}\/?$/.test(url.pathname)) return
  return url.origin + url.pathname.replace(/\/$/, '')
}

const DocumentCollaborators = z.object({ items: z.array(z.object({ member_type: z.string(), member_id: z.string(), perm: z.string() })) })
const DocumentText = z.object({ content: z.string().trim().min(1) })

async function downloadMessageResource(commands: Commands, messageId: string, fileKey: string, type: 'image' | 'file',
  stateDir: string, limit: number, signal: AbortSignal) {
  const id = z.string().regex(/^om_[\w-]+$/).parse(messageId)
  const directory = await mkdtemp(join(stateDir, 'message-resource-'))
  try {
    const result = z.object({ saved_path: z.string() }).parse(await commands.withSignal(signal).lark([
      'im', '+messages-resources-download', '--message-id', id, '--file-key', fileKey, '--type', type, '--output', type === 'image' ? './image' : './file',
    ], directory))
    const path = await realpath(result.saved_path)
    if (dirname(path) !== await realpath(directory)) throw new Error('Resource download returned a path outside its temporary directory')
    const file = await stat(path)
    if (!file.isFile() || file.size > limit) throw new Error('Message resource exceeds the byte limit or is not a regular file')
    return { data: await readFile(path, { signal }), extension: extname(path).toLowerCase() }
  } finally { await rm(directory, { recursive: true, force: true }) }
}
export interface AdmissionImage {
  source_message_id: string
  image_key: string
  image: ImageAttachmentRef
}
export async function readAdmissionImage(agent: Agent, commands: Commands, ref: FeishuRef, text: string, imageKey: string, stateDir: string, signal: AbortSignal): Promise<AdmissionImage> {
  if (!admissionImageKeys(text).includes(imageKey)) throw new Error('Choose an image key from this source message')
  const messageId = z.string().regex(/^om_[a-zA-Z0-9_-]+$/).parse(ref.messageId)
  const attachments = agent.ctx.get('attachments')
  if (!attachments) throw new Error('Image reading is unavailable: no attachment service is mounted')
  const route = agent.session.requestHeader()?.config
  const provider = route?.provider ?? agent.options.provider
  const model = route?.model ?? agent.options.model
  const llm = agent.ctx.get('llm')
  if (!llm || !provider || !model) throw new Error('Image reading is unavailable: the current model route is unresolved')
  const info = await llm.resolveModelInfo(provider, model, signal)
  if (!info.inputModalities?.includes('image')) throw new Error(`Model ${model} does not support image input; the image has not been inspected`)
  signal.throwIfAborted()
  const { data, extension } = await downloadMessageResource(commands, messageId, imageKey, 'image', stateDir,
    Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes), signal)
  const mediaTypes: Record<string, ImageMediaType> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }
  const mediaType = mediaTypes[extension]
  if (!mediaType) throw new Error('The downloaded resource is not a supported PNG/JPEG/WebP/GIF image')
  signal.throwIfAborted()
  const image = await attachments.saveImage({ data, mediaType, name: `${imageKey}${extension}` })
  signal.throwIfAborted()
  return { source_message_id: messageId, image_key: imageKey, image }
}

// feishu-read: provider implementation
/** Retained source message reference anchoring context reads; `at` is the timestamp around which `chatAround` queries. */
export interface FeishuRef { triggerId: string; chatId: string; messageId: string; at?: string }
const messageId = z.string().regex(/^om_[a-zA-Z0-9_-]+$/)
const sourceSchema = z.object({
  message_id: messageId, chat_id: z.string(), root_id: messageId.optional(), parent_id: messageId.optional(),
  thread_id: z.string().regex(/^omt?_[a-zA-Z0-9_-]+$/).optional(), deleted: z.boolean().optional(),
})
const messageSchema = z.object({
  message_id: messageId, chat_id: z.string(), content: z.string().optional(), msg_type: z.string(),
  sender: z.object({ id: z.string(), name: z.string().optional(), open_bot_id: z.string().optional(), sender_type: z.string() }),
  create_time: z.string(), update_time: z.string().optional(), updated: z.boolean().optional(), deleted: z.boolean().optional(),
  mentions: z.array(z.object({ id: z.string(), name: z.string().optional(), key: z.string().optional() })).optional(),
  message_app_link: z.string().optional(), thread_id: z.string().optional(), root_id: z.string().optional(), parent_id: z.string().optional(),
})
export type FeishuMessage = z.infer<typeof messageSchema>
/** A topic page; messages are validated individually so an unreadable item is skipped alone and counted. */
const threadSchema = z.object({ messages: z.array(z.unknown()), has_more: z.boolean(), page_token: z.string().optional(),
  thread_id: z.string() })
/** Reads the CLI-provided AppLink for the source message alone, without retaining expanded thread content. */
export async function readFeishuLink(commands: Commands, ref: FeishuRef): Promise<string> {
  const id = messageId.parse(ref.messageId)
  const result = z.object({ messages: z.array(z.object({ message_id: messageId, chat_id: z.string(), message_app_link: z.url().optional(), deleted: z.boolean().optional() })) })
    .parse(await commands.lark(['im', '+messages-mget', '--message-ids', id, '--no-reactions']))
  const message = result.messages.find(item => item.message_id === id)
  if (!message || message.deleted || message.chat_id !== ref.chatId || !message.message_app_link) throw new Error('Source message link unavailable')
  return message.message_app_link
}
/** Resource references are anchored to an accepted trigger instead of arbitrary chat or message IDs. */
export function feishuReferences(ref: FeishuRef) {
  const read = (section: string) => `feishu/${ref.triggerId}/${section}`
  return { skill: 'dsh-superagent-feishu', message: read('message'), root: read('root'), parent: read('parent'), thread: read('thread'),
    around: read('around') }
}
/** Validates a model-supplied resource string before any network request; only `thread` and `around` take pagination cursors. */
export function feishuResource(resource: string) {
  const match = /^feishu\/([^/]+)\/(message|root|parent|thread|around)(?:\/([^/]+))?$/.exec(resource)
  if (!match || (match[3] && match[2] !== 'thread' && match[2] !== 'around')) {
    throw new Error('Use feishu/<trigger-id>/message, /root, /parent, /thread or /around; follow returned next_resource for another page')
  }
  return { triggerId: match[1]!, section: match[2]!, cursor: match[3] ? decodeURIComponent(match[3]) : undefined }
}
async function sourceOf(commands: Commands, ref: FeishuRef) {
  const id = messageId.parse(ref.messageId)
  // Use the raw mget endpoint to read parent/root IDs without triggering CLI thread expansion.
  const params = JSON.stringify({ message_ids: [id] })
  const listed = await commands.lark(['api', 'GET', '/open-apis/im/v1/messages/mget', '--params', params])
  const sourceResult = z.object({ items: z.array(sourceSchema) }).parse(listed)
  const source = sourceResult.items.find(message => message.message_id === id)
  if (!source || source.deleted) throw new Error('The source Feishu message is unavailable or deleted; retained trigger text is still readable')
  if (source.chat_id !== ref.chatId) throw new Error('Feishu source chat does not match the accepted trigger')
  return source
}
export interface FeishuPage<M> { status: string; thread_id?: string; messages: M[]; next_resource: string | null; skipped?: number }
export interface FeishuOne<M> { status: string; message: M | null }
/** Fetches one message or a bounded topic page of a Trigger's source message with explicit pagination continuation. */
export async function readFeishu(commands: Commands, ref: FeishuRef, resource: string, pageSize: number,
  order: 'asc' | 'desc' = 'asc'): Promise<FeishuPage<FeishuMessage> | FeishuOne<FeishuMessage>> {
  const request = feishuResource(resource)
  if (request.triggerId !== ref.triggerId) throw new Error('A Feishu source trigger is required')
  if (request.section === 'around') throw new Error('The chat around a message is read with feishuRead')
  const source = await sourceOf(commands, ref)
  if (request.section === 'thread') {
    if (!source.thread_id) return { status: 'no_thread', messages: [], next_resource: null }
    const args = ['im', '+threads-messages-list', '--thread', source.thread_id, '--order', order, '--page-size', String(pageSize), '--no-reactions']
    if (request.cursor) args.push('--page-token', request.cursor)
    const result = threadSchema.parse(await commands.lark(args))
    const tally = { skipped: 0 }
    const messages = validItems(messageSchema, result.messages, tally)
    const outside = messages.some(message => message.chat_id !== source.chat_id
      || (message.thread_id && message.thread_id !== source.thread_id))
    if (result.thread_id !== source.thread_id || outside) throw new Error('Feishu returned messages outside the source thread')
    if (result.has_more && (!result.page_token || result.page_token === request.cursor)) throw new Error('Feishu thread pagination did not advance; history is incomplete')
    return { status: 'available', thread_id: result.thread_id, messages, ...tally.skipped ? { skipped: tally.skipped } : {},
      next_resource: result.has_more ? `feishu/${ref.triggerId}/thread/${encodeURIComponent(result.page_token!)}` : null }
  }
  const target = request.section === 'root' ? source.root_id : request.section === 'parent' ? source.parent_id : source.message_id
  if (!target) return { status: `no_${request.section}`, message: null }
  // The CLI renders rich text and merged forwards; automatic thread replies are omitted in favor of explicit pages.
  const result = z.object({ messages: z.array(messageSchema) }).parse(await commands.lark(['im', '+messages-mget', '--message-ids', target, '--no-reactions']))
  const message = result.messages.find(message => message.message_id === target)
  if (!message) throw new Error('The requested Feishu message is unavailable; do not infer its contents')
  if (message.chat_id !== source.chat_id) throw new Error('Feishu returned a message outside the source chat')
  return { status: message.deleted ? 'deleted' : 'available', message }
}
function isoTime(value: string): string {
  try { return feishuTime(value) } catch { return value }
}
export function feishuView(message: FeishuMessage): ContextMessage {
  return { id: message.message_id, from: message.sender.name || message.sender.id, at: isoTime(message.create_time),
    text: message.deleted ? '' : withMentionNames(message.content ?? '', message.mentions ?? []),
    ...message.sender.sender_type !== 'user' ? { bot: true } : {}, ...message.deleted ? { deleted: true } : {},
    ...message.parent_id ? { reply_to: message.parent_id } : {}, ...message.message_app_link ? { url: message.message_app_link } : {} }
}
/** Formats a chat history API message for model inspection; the history API identifies senders by `open_id` only. */
function historyView(message: HistoricalMessage): ContextMessage {
  return { id: message.message_id, from: message.sender.id, at: isoTime(message.create_time),
    text: message.deleted ? '' : withMentionNames(historyText(message), message.mentions ?? []),
    ...message.sender.sender_type !== 'user' ? { bot: true } : {}, ...message.deleted ? { deleted: true } : {},
    ...message.parent_id ? { reply_to: message.parent_id } : {}, ...message.message_app_link ? { url: message.message_app_link } : {} }
}
/** Reads chat messages surrounding `ref.at` (five before and five after on initial read, then pages of ten older messages). */
async function chatAround(commands: Commands, ref: FeishuRef, cursor: string | undefined, before = 5,
  after = 5): Promise<FeishuPage<ContextMessage>> {
  const time = Date.parse(ref.at ?? '')
  if (!Number.isFinite(time)) throw new Error('The source Feishu message has no time to read the chat around')
  const list = async (parameters: Record<string, unknown>) => {
    const params = JSON.stringify({ container_id_type: 'chat', container_id: ref.chatId, ...parameters })
    const page = HistoryPageSchema.parse(await commands.lark(['api', 'GET', '/open-apis/im/v1/messages', '--params', params]))
    return { ...page, items: validItems(HistoricalMessageSchema, page.items).filter(item => item.chat_id === ref.chatId) }
  }
  // Feishu takes whole seconds; the source message counts among the earlier items, so `before + 1` holds it and those before it.
  const earlier = await list({ end_time: String(Math.ceil(time / 1000)), sort_type: 'ByCreateTimeDesc', page_size: cursor ? 10 : before + 1,
    ...cursor ? { page_token: cursor } : {} })
  const later = cursor || !after ? []
    : (await list({ start_time: String(Math.floor(time / 1000)), sort_type: 'ByCreateTimeAsc', page_size: after + 1 })).items
  const seen = new Set<string>()
  const messages = [...earlier.items.reverse(), ...later].filter(item => !seen.has(item.message_id) && seen.add(item.message_id))
    .map(historyView)
  const more = earlier.has_more && earlier.page_token && earlier.page_token !== cursor
  const next = more ? `feishu/${ref.triggerId}/around/${encodeURIComponent(earlier.page_token!)}` : null
  return { status: 'available', messages, next_resource: next }
}
export async function feishuRead(commands: Commands, ref: FeishuRef, resource: string,
  pageSize: number): Promise<FeishuPage<ContextMessage> | FeishuOne<ContextMessage>> {
  const request = feishuResource(resource)
  if (request.section === 'around') {
    if (request.triggerId !== ref.triggerId) throw new Error('A Feishu source trigger is required')
    await sourceOf(commands, ref)
    return chatAround(commands, ref, request.cursor)
  }
  const result = await readFeishu(commands, ref, resource, pageSize)
  if ('messages' in result) return { ...result, messages: result.messages.map(feishuView) }
  return { status: result.status, message: result.message ? feishuView(result.message) : null }
}
function sourceRef(trigger: Trigger): FeishuRef {
  const ref = feishuRef(trigger)
  if (!ref) throw new Error('A Feishu source trigger is required')
  return ref
}
export const feishuThreadContext: ThreadContext<{ readPageSize: number }> = {
  messageId: trigger => String(trigger.meta.messageId ?? ''),
  read: async (commands, trigger, part, cursor, config) => {
    const ref = sourceRef(trigger)
    const resource = `feishu/${trigger.id}/${part}${cursor ? '/' + encodeURIComponent(cursor) : ''}`
    const body = await feishuRead(commands, ref, resource, config.readPageSize)
    if (part === 'thread' && body.status === 'no_thread') {
      // Fall back to preceding chat messages when the trigger message does not belong to a topic thread.
      const around = await chatAround(commands, ref, undefined, 5, 0)
      return { messages: around.messages, body: { status: 'chat_neighbours', messages: around.messages }, status: 'chat_neighbours' }
    }
    const messages = 'messages' in body ? body.messages : body.message ? [body.message] : []
    const next = 'next_resource' in body && body.next_resource ? decodeURIComponent(body.next_resource.split('/').at(-1)!) : undefined
    return { messages, next, body: { ...body }, status: body.status }
  },
  images: admissionImageKeys,
  image: (agent, commands, trigger, message, key, stateDir, signal) =>
    readAdmissionImage(agent, commands, { ...sourceRef(trigger), messageId: message.id }, message.text, key, stateDir, signal),
}

// feishu-channel: provider implementation
/** Feishu or Lark AppLink that opens a chat; used when the message's own link was not delivered with the event. */
export const feishuChatLink = (brand: 'feishu' | 'lark', chatId: string): string =>
  `https://applink.${brand === 'lark' ? 'larksuite.com' : 'feishu.cn'}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
/**
 * True when Feishu permanently rejects a reply because the target message was recalled, withdrawn, or not found.
 * Only a Feishu response carrying one of these error codes means the target message is gone; timeouts or crashes do not.
 */
const gone = (error: unknown): boolean => error instanceof CliError && error.code !== undefined && (error.code === 230011
  || /withdrawn/i.test(error.message) || (Math.floor(error.code / 100) === 2300 && /not found/i.test(error.message)))
/** Replies in the topic of the target message; Feishu keeps at most one reply per idempotency key (the outgoing message's `message.id`). */
export async function sendFeishu(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone' | SourceDelivery> {
  const { messageId, chatId, mentionUserId } = message.channel.address
  const userIds = message.mentions?.map(item => item.userId) ?? (mentionUserId ? [mentionUserId] : [])
  const text = checkedImText(message.text)
  let args: string[]
  if (userIds.some(id => !/^ou_[\w-]+$/.test(id))) throw new Error('Invalid Feishu mention target')
  const content = userIds.length ? `${userIds.map(id => `<at user_id="${id}"></at>`).join(' ')} ${text.replaceAll('<', '＜')}` : text
  const payload = ['--msg-type', 'text', '--content', JSON.stringify({ text: content })]
  if (messageId) args = ['im', '+messages-reply', '--message-id', messageId, ...(userIds.length ? payload : ['--markdown', text]), '--reply-in-thread']
  else if (message.kind === 'notice' && /^oc_[\w-]+$/.test(chatId ?? '')) args = ['im', '+messages-send', '--chat-id', chatId!, ...payload]
  else throw new Error('Missing Feishu message target')
  try {
    const receipt = await host.commands.lark<{ message_id?: unknown } | undefined>([...args, '--idempotency-key', message.id])
    if (typeof receipt?.message_id === 'string' && /^om_[\w-]{1,295}$/.test(receipt.message_id))
      return { nativeMessageId: receipt.message_id, ...(userIds.length > 0 && { nativeMention: true }) }
    if (userIds.length) return { nativeMention: true }
  }
  catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
  return 'sent'
}
/** Fallback chat link on the bot's brand; the message's own deep link on its Trigger is preferred when available. */
export const feishuLink = (address: Record<string, string>, links: ChannelLinks): ChannelLink => ({
  url: feishuChatLink(links.feishu?.brand ?? 'feishu', address.chatId ?? ''), label: { zh: '飞书消息', en: 'Feishu message' },
  ...address.messageId ? { triggerId: feishuTriggerId(address.messageId) } : {},
})

// feishu-loops: provider implementation
export const runFeishu = (ctx: SourceContext, signal: AbortSignal): Promise<unknown> =>
  Promise.allSettled([watch, backfillLoop, chatNamesLoop].map(loop => loop(ctx, signal)))
const enabled = (ctx: SourceContext): FeishuConfig | undefined => ctx.config<FeishuConfig>(SOURCE)
const bot = (ctx: SourceContext): FeishuBot => {
  const resolved = ctx.deployment.feishu
  if (!resolved) throw new Error('The Feishu Source has no working bot CLI')
  return resolved
}
async function receive(ctx: SourceContext, trigger: Trigger): Promise<void> {
  await ctx.receive(trigger)
  const chatId = String(trigger.meta.chatId ?? '')
  if (!chatId) return
  const name = ctx.state.get(KV.sources.labels(SOURCE))?.[chatId] ?? chatId
  const chat = trigger.meta.direct === true ? { value: { zh: '私聊', en: 'Direct message' } } : { value: name }
  for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { url: chatLink(ctx, chatId), facts: { chat } })
}
const chatLink = (ctx: SourceContext, chatId: string): string => feishuChatLink(ctx.deployment.feishu?.brand ?? 'feishu', chatId)
function available(ctx: SourceContext): boolean {
  if (ctx.configured() && ctx.deployment.feishu) return true
  const waiting = health('paused', ctx.configured() ? 'feishuCliUnset' : 'setupPending')
  ctx.report('feishu', ctx.problem ? { state: 'paused', detail: ctx.problem.detail } : waiting)
  return false
}
/** Runs the live event consumer only while the Source is enabled; disabling it stops the consumer within five seconds. */
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the bot; until then nothing runs.
  if (!available(ctx)) return
  let retry: number | undefined
  while (!signal.aborted) {
    if (!enabled(ctx)) {
      ctx.report('feishu', health('paused', 'sourceOff'))
      await delay(5000, undefined, { signal }).catch(() => {})
      continue
    }
    const running = new AbortController()
    const check = setInterval(() => { if (!enabled(ctx)) running.abort() }, 5000)
    const stop = () => running.abort()
    signal.addEventListener('abort', stop, { once: true })
    const began = Date.now()
    try { await consume(ctx, running.signal) }
    catch (error) { if (!running.signal.aborted) ctx.report('feishu', { state: 'error', detail: String(error) }) }
    finally { clearInterval(check); signal.removeEventListener('abort', stop) }
    if (running.signal.aborted) continue
    retry = consumerRetry(retry, Date.now() - began)
    await delay(retry, undefined, { signal }).catch(() => {})
  }
}
/** Wait before restarting the event consumer: 1s after a run that stayed up for a minute, otherwise exponential backoff up to 60s. */
export const consumerRetry = (previous: number | undefined, ranMs: number): number =>
  previous === undefined || ranMs >= 60_000 ? 1000 : Math.min(previous * 2, 60_000)
async function consume(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  const child = spawn(bot(ctx).cli, ['event', 'consume', 'im.message.receive_v1', '--as', 'bot'],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } })
  const stdout = createInterface({ input: child.stdout }); const stderr = createInterface({ input: child.stderr })
  let chain = Promise.resolve(); let diagnostic = ''; let ready = false
  const stop = (): void => { child.stdin.end(); child.kill('SIGTERM') }
  signal.addEventListener('abort', stop, { once: true })
  const timeout = setTimeout(() => { diagnostic = 'Feishu event consumer did not become ready within 45 seconds'; stop() }, 45_000)
  stderr.on('line', (line: string) => {
    diagnostic = line.slice(0, 4000)
    if (line.startsWith('[event] ready')) {
      ready = true; clearTimeout(timeout)
      ctx.report('feishu', { state: 'ready', detail: 'Listening for bot events', at: new Date().toISOString() })
    } else if (/WARN|drop|error/.test(line)) ctx.report('feishu', { state: 'error', detail: diagnostic })
  })
  stdout.on('line', (line: string) => {
    chain = chain.then(async () => {
      if (line.length > 1_048_576) throw new Error('Feishu event exceeds 1 MiB')
      const trigger = feishuTrigger(JSON.parse(line), bot(ctx).botId, bot(ctx).appId)
      // Events already read when the Source is disabled are dropped; the consumer stops shortly after.
      if (!trigger || !enabled(ctx)) return
      const chats = ctx.state.get(KV.feishu.chats) ?? {}
      chats[String(trigger.meta.chatId)] = trigger.meta.direct === true
      ctx.state.set(KV.feishu.chats, chats)
      await receive(ctx, trigger)
    }).catch(error => { ctx.report('feishu', { state: 'error', detail: String(error) }) })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      const exited = (code: number | null) => new Error(`Feishu event consumer exited (${code}, ready=${ready}): ${diagnostic}`)
      child.once('close', (code) => signal.aborted ? resolve() : reject(exited(code)))
    })
  } finally { clearTimeout(timeout); signal.removeEventListener('abort', stop); stdout.close(); stderr.close(); await chain }
}
/** Refreshes the map of joined chats (`chat_id -> name`); throws on failure so the previously stored list remains intact. */
export async function refreshChatNames(ctx: SourceContext, signal?: AbortSignal): Promise<Record<string, string>> {
  const commands = ctx.commands.withSignal(signal)
  const result = z.looseObject({ chats: z.array(z.looseObject({ chat_id: z.string(), name: z.string().nullish() })).optional() })
    .parse(await commands.lark(['im', '+chat-list', '--page-all', '--page-size', '100']))
  const names = Object.fromEntries((result.chats ?? []).filter(chat => chat.name).map(chat => [chat.chat_id, chat.name!]))
  ctx.state.set(KV.sources.labels(SOURCE), names)
  return names
}
/** Rereads the chat list every minute independently of history backfill (whose rounds can take much longer), so newly joined chats appear within a minute. */
async function chatNamesLoop(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!available(ctx)) return
  while (!signal.aborted) {
    if (enabled(ctx)) {
      try { await refreshChatNames(ctx, signal) }
      catch { /* Names are a display aid; the stored list stays until a later read succeeds. */ }
    }
    await delay(60_000, undefined, { signal }).catch(() => {})
  }
}
async function backfillLoop(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!available(ctx)) { ctx.report('history', health('paused', 'feishuBotMissing')); return }
  while (!signal.aborted) {
    const config = enabled(ctx)
    if (!config) {
      ctx.report('history', health('paused', 'sourceOff'))
      await delay(60_000, undefined, { signal }).catch(() => {})
      continue
    }
    const seen = ctx.state.get(KV.feishu.chats) ?? {}
    const known = Object.entries(seen).filter(([, direct]) => direct && config.directMessages)
    const chats = { ...Object.fromEntries(config.chats.map(chat => [chat.chatId, false])), ...Object.fromEntries(known) }
    const errors: string[] = []
    const tally = { skipped: 0 }
    for (const [chatId, direct] of Object.entries(chats)) {
      if (signal.aborted) break
      const started = new Date().toISOString()
      const cursorKey = KV.feishu.history(chatId)
      const since = ctx.state.get(cursorKey)
      if (since === undefined) { ctx.state.set(cursorKey, started); continue }
      try {
        await backfillChat(ctx, chatId, direct, since, started, signal, tally)
        if (!signal.aborted) ctx.state.set(cursorKey, cursorAt(started))
      } catch (error) { if (!signal.aborted) errors.push(`${chatId}: ${String(error)}`) }
    }
    await pollThreads(ctx, signal, tally)
    const skipped = tally.skipped ? `; ${tally.skipped} unreadable messages skipped` : ''
    if (!signal.aborted) ctx.report('history', errors.length
      ? { state: 'error', detail: errors.join('\n') }
      : { state: 'ready', detail: `Configured groups and known direct chats recovered${skipped}`, at: new Date().toISOString() })
    await delay(60_000, undefined, { signal }).catch(() => {})
  }
}
/**
 * Backfills chat messages and active topic replies between `since` and `until` before the caller advances the chat cursor.
 * Topics are stored as `{ id: lastSeenAt }`, and unsubscribed topics older than the polling horizon are pruned.
 */
export async function backfillChat(ctx: SourceContext, chatId: string, direct: boolean, since: string, until: string,
  signal: AbortSignal, tally: Tally = { skipped: 0 }): Promise<void> {
  const commands = ctx.commands.withSignal(signal)
  const topicsKey = KV.feishu.topics(chatId)
  const topics = { ...ctx.state.get(topicsKey) }
  const scan = async (kind: 'chat' | 'thread', id: string): Promise<void> => {
    let page: string | undefined
    const pages = new Set<string>()
    do {
      if (signal.aborted) throw signal.reason
      const seconds = (time: string) => String(Math.floor(Date.parse(time) / 1000))
      const parameters = { container_id_type: kind, container_id: id, start_time: seconds(since), end_time: seconds(until),
        sort_type: 'ByCreateTimeAsc', page_size: 50, ...(page ? { page_token: page } : {}) }
      const request = ['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify(parameters)]
      const result = HistoryPageSchema.parse(await commands.lark(request))
      for (const message of validItems(HistoricalMessageSchema, result.items, tally)) {
        const outside = message.chat_id !== chatId || (kind === 'thread' && message.thread_id !== id)
        if (outside) throw new Error('Feishu history returned a message outside the requested chat or thread')
        if (message.deleted) continue
        const at = feishuTime(message.create_time)
        if (message.thread_id && !(Date.parse(topics[message.thread_id] ?? '') >= Date.parse(at))) topics[message.thread_id] = at
        const trigger = feishuTrigger(historyEvent(message, chatId, direct), bot(ctx).botId, bot(ctx).appId)
        if (trigger) await receive(ctx, trigger)
      }
      const stuck = result.has_more && (!result.page_token || pages.has(result.page_token))
      if (stuck) throw new Error('Feishu history pagination did not advance')
      page = result.has_more ? result.page_token : undefined
      if (page) pages.add(page)
    } while (page)
  }
  await scan('chat', chatId)
  // A quiet topic is forgotten unless a subscribed Thread that is still polled follows it.
  const followed = new Set(ctx.threads.subscribed(SOURCE).filter(thread => polled(ctx, thread))
    .map(thread => String(thread.meta.threadId ?? ctx.triggers.latest(thread.key)?.meta.threadId ?? '')))
  for (const [id, seen] of Object.entries(topics)) {
    if (!followed.has(id) && Date.parse(until) - Date.parse(seen) >= POLL_HORIZON_MS) delete topics[id]
  }
  ctx.state.set(topicsKey, topics)
  for (const id of Object.keys(topics)) await scan('thread', id)
  ctx.state.set(topicsKey, topics)
}
/** Resolves the retained source message reference for polling a subscribed thread. */
export function threadRef(ctx: SourceContext, thread: Thread): FeishuRef | undefined {
  const meta = thread.meta as { sourceTriggerId?: string; chatId?: string; messageId?: string }
  if (meta.chatId && meta.messageId && meta.sourceTriggerId) {
    return { triggerId: meta.sourceTriggerId, chatId: meta.chatId, messageId: meta.messageId }
  }
  const trigger = ctx.triggers.latest(thread.key)
  return trigger ? feishuRef(trigger) : undefined
}
/** Polls subscribed Feishu threads within the polling horizon so replies missed by the live stream become triggers. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, tally?: Tally): Promise<void> {
  await pollEach(ctx, SOURCE, () => !!signal?.aborted, thread => pollThread(ctx, thread, signal, tally))
}
async function pollThread(ctx: SourceContext, thread: Thread, signal?: AbortSignal, tally?: Tally): Promise<void> {
  const ref = threadRef(ctx, thread)
  if (!ref) throw new Error('Subscribed thread has no retained source message')
  const config = enabled(ctx)
  // The Source was turned off; the next round polls again.
  if (!config) return
  const commands = ctx.commands.withSignal(signal)
  const pageSize = config.readPageSize
  const checkpoint = KV.feishu.seen(thread.key)
  // Only a completed scan can establish a stopping point for the next poll.
  const committed = new Set(ctx.state.get(checkpoint) ?? [])
  const seen = new Set(committed)
  const initialized = ctx.state.get(KV.feishu.initialized(thread.key))
  if (!initialized) {
    // Mark root and parent messages as seen on first poll so historical context is not ingested as new triggers.
    for (const section of ['root', 'parent']) {
      signal?.throwIfAborted()
      const result = await readFeishu(commands, ref, `feishu/${ref.triggerId}/${section}`, pageSize)
      if ('message' in result && result.message) seen.add(result.message.message_id)
    }
  }
  const direct = ctx.state.get(KV.feishu.chats)?.[ref.chatId] === true
  const since = Date.parse(thread.createdAt)
  const root = thread.ref.id.slice(thread.ref.id.indexOf(':') + 1)
  const pages = new Set<string>()
  let resource: string | null = `feishu/${ref.triggerId}/thread`
  while (resource) {
    signal?.throwIfAborted()
    if (pages.has(resource)) throw new Error('Feishu thread pagination did not advance; history is incomplete')
    pages.add(resource)
    const result = await readFeishu(commands, ref, resource, pageSize, 'desc')
    if (!('messages' in result)) throw new Error('Expected Feishu thread messages')
    if (tally && 'skipped' in result) tally.skipped += result.skipped ?? 0
    if ('thread_id' in result && result.thread_id && thread.meta.threadId !== result.thread_id) {
      ctx.threads.patch(thread.key, { threadId: result.thread_id })
    }
    const { botId, appId } = bot(ctx)
    for (const message of result.messages.toReversed()) {
      signal?.throwIfAborted()
      if (seen.has(message.message_id)) continue
      seen.add(message.message_id)
      if (message.deleted) continue
      const trigger = feishuTrigger(topicEvent(message, ref.chatId, direct, root), botId, appId)
      // Ignore messages older than the thread subscription on initial poll.
      if (!trigger || (!initialized && Date.parse(trigger.at) < since)) continue
      // Earlier pages can already have reached intake even if their scan failed.
      if (!ctx.triggers.get(trigger.id)) await receive(ctx, trigger)
    }
    if (initialized && result.messages.some(message => committed.has(message.message_id))) break
    resource = result.next_resource
  }
  signal?.throwIfAborted()
  ctx.atomic(() => {
    ctx.state.set(checkpoint, [...seen])
    ctx.state.set(KV.feishu.initialized(thread.key), true)
  })
}

// feishu: provider implementation
const MembersSchema = z.looseObject({
  users: z.array(z.looseObject({ member_id: z.string(), name: z.string() })),
  has_more: z.boolean(), truncations: z.array(z.unknown()).optional(),
})
const FeishuConfigSchema = FeishuBotSchema.extend({
  readPageSize: z.number().int().min(1).max(50).default(20),
  linkTimeoutMs: z.number().int().min(1).max(90000).default(5000),
  chats: z.array(z.object({ chatId: z.string().regex(/^oc_[a-zA-Z0-9]+$/), name: z.string().trim().max(60).optional(), listen: z.enum(['mentions', 'all']) }).strict())
    .refine(chats => new Set(chats.map(chat => chat.chatId)).size === chats.length, 'Duplicate chat IDs')
    .default([]),
  directMessages: z.boolean().default(true),
  otherChats: z.enum(['none', 'mentions']).default('none'),
  projectIntakeChat: z.string().regex(/^(oc_[a-zA-Z0-9]+)?$/).default(''),
}).strict()
export type FeishuConfig = z.infer<typeof FeishuConfigSchema>
export const feishuKind: SourceKind<FeishuConfig> = {
  kind: SOURCE,
  refreshLabels: (host, signal) => refreshChatNames(sourceContext(host, feishuKind), signal),
  title: { zh: '飞书', en: 'Feishu' },
  description: { zh: '接收下列群和私聊中发给机器人的消息，补收群历史并轮询订阅的线程。', en: 'Receives messages to the bot in these chats and direct messages, recovers chat history and polls subscribed Threads.' },
  schema: FeishuConfigSchema,
  fields: [
    { key: 'cli', type: 'text', label: { zh: '机器人的 lark-cli', en: 'Bot lark-cli' },
      hint: { zh: '命令名或绝对路径，指向只允许机器人身份（strict mode bot）的 lark-cli 配置；执行器以 lark-cli 调用它。保存时读取应用和机器人，然后重启 dsh-superagent。', en: 'A command name or absolute path of a lark-cli configuration that allows only the bot identity (strict mode bot); the Executor calls it as lark-cli. Saving reads the app and the bot, then restarts dsh-superagent.' } },
    { key: 'chats', type: 'rows', label: { zh: '接收的群', en: 'Chats' },
      hint: { zh: '“仅 @”只接收 @ 机器人的消息和已有工单的线程；“全部消息”也接收其余消息，评估可以按规则从中推断工作，需要机器人有读取全部消息的权限。', en: '"@ only" receives messages that mention the bot and Threads that have Tickets; "All" also receives the rest, from which Eval may infer work under the rules; the bot needs permission to read all messages.' },
      columns: [
        { key: 'chatId', type: 'text', label: { zh: '群', en: 'Chat' }, pattern: 'oc_[a-zA-Z0-9]+', choose: { zh: '选择机器人已加入的群', en: 'Choose a chat the bot has joined' }, refresh: { zh: '刷新群列表', en: 'Refresh chats' } },
        { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' }, options: [{ value: 'mentions', label: { zh: '仅 @', en: '@ only' } }, { value: 'all', label: { zh: '全部消息', en: 'All' } }] },
      ] },
    { key: 'otherChats', type: 'select', label: { zh: '其他群', en: 'Other chats' }, options: [{ value: 'none', label: { zh: '不接收', en: 'Not received' } }, { value: 'mentions', label: { zh: '仅 @', en: '@ only' } }],
      hint: { zh: '机器人已加入、但没列在上面的群。“仅 @”接收那里 @ 机器人的消息；谁的消息能发起工作看策略里的准入。', en: 'Chats the bot has joined that are not listed above. "@ only" receives messages there that mention the bot; whose messages may originate work is the Policy\'s admission.' } },
    { key: 'directMessages', type: 'switch', label: { zh: '接收私聊', en: 'Direct messages' } },
    { key: 'projectIntakeChat', type: 'text', pattern: '^(oc_[a-zA-Z0-9]+)?$', advanced: true,
      label: { zh: '项目建项群', en: 'Project intake chat' },
      hint: { zh: '可选。允许已获来源授权的成员在此群登记并提交首次会议纪要。', en: 'Optional chat for admitted members to enroll and submit initial project minutes.' } },
    { key: 'readPageSize', type: 'number', advanced: true, min: 1, max: 50, label: { zh: '每页消息数', en: 'Messages per page' }, hint: { zh: '智能体读取线程和群历史时，每页的消息数。', en: 'Messages per page when agents read Threads and chat history.' } },
    { key: 'linkTimeoutMs', type: 'number', advanced: true, min: 1, max: 90000, label: { zh: '原消息链接的查询时限 / 毫秒', en: 'Original message link time limit / ms' },
      hint: { zh: '查询原消息链接最多等待的时间；超时后智能体改为直接读取原消息。', en: 'How long to wait for an original message\'s link; after that, agents read the message itself.' } },
  ],
  health: ['feishu', 'history'],
  projectEvents: [projectMessageReceived],
  projectConversation: {
    binding: project => project.feishuChatId,
    room: channel => channel.address.direct === 'true' ? undefined : channel.address.chatId,
    channel(host, project, recipient) {
      const chatId = project.feishuChatId
      const appId = host.deployment.feishu?.appId
      if (!chatId || !appId) return
      const accounts = recipient?.accounts.filter(account => account.provider === SOURCE && account.scope === appId && /^ou_[\w-]+$/.test(account.accountId))
      if (recipient && accounts?.length !== 1) return
      return { source: SOURCE, thread: `feishu:${chatId}`, address: { chatId,
        ...(accounts?.length ? { mentionUserId: accounts[0]!.accountId, mentionUserName: recipient!.name } : {}) } }
    },
    incoming(host, trigger) {
      const appId = host.deployment.feishu?.appId
      const nativeMessageId = trigger.channel?.address.messageId
      const chatId = trigger.channel?.address.chatId
      if (!appId || !nativeMessageId || !chatId || trigger.channel?.address.direct === 'true') return
      const parent = typeof trigger.meta.parentId === 'string' ? trigger.meta.parentId : undefined
      const quoted = parent ? host.triggers.get(feishuTriggerId(parent)) : undefined
      const direct = projectFiles(trigger)
      const sources = [...direct, ...(quoted?.channel?.thread === trigger.channel?.thread && quoted ? projectFiles(quoted) : [])]
      const attachments = sources.slice(0, maxProjectAttachments).map(attachmentDescriptor)
      return { scope: appId, ...(host.config<FeishuConfig>(SOURCE)?.projectIntakeChat === chatId && { intake: { feishuChatId: chatId } }),
        senderName: typeof trigger.meta.senderName === 'string' ? trigger.meta.senderName : undefined,
        mentioned: Array.isArray(trigger.meta.projectMentionIds)
        ? trigger.meta.projectMentionIds.filter((id): id is string => typeof id === 'string') : [],
        message: { nativeMessageId, replyToNativeMessageId: parent,
          sourceUrl: /^https?:\/\//i.test(trigger.url ?? '') ? trigger.url : undefined, attachments,
          ...(direct.length && trigger.meta.messageType === 'image' ? { attachmentOnly: true } : {}) } }
    },
    authorize(host, channel, member) {
      const id = channel.address.projectSenderId
      const appId = host.deployment.feishu?.appId
      return !!id && !!appId && host.isAllowedSender?.({ source: SOURCE, id }) === true &&
        member.accounts.some(account => account.provider === SOURCE && account.scope === appId && account.accountId === id)
    },
    async quotedAttachments(host, message, signal) {
      const parent = message.replyToNativeMessageId
      const original = host.triggers.get(message.messageId)
      const ref = original && feishuRef(original)
      const bot = host.deployment.feishu
      if (!parent || !ref || !bot || original?.meta.parentId !== parent || host.triggers.get(feishuTriggerId(parent)) ||
        original?.channel?.thread !== message.channel.thread) return []
      try {
        const result = await readFeishu(host.commands.withSignal(signal), ref, feishuReferences(ref).parent, 1)
        const quote = 'message' in result ? result.message : undefined
        if (!quote || quote.message_id !== parent || quote.chat_id !== ref.chatId) return []
        const trigger = feishuTrigger(topicEvent(quote, ref.chatId, false, parent), bot.botId, bot.appId)
        if (!trigger) return []
        const files = projectFiles(trigger)
        host.state.set(quotedProjectFiles(message.messageId), files)
        return files.map(attachmentDescriptor)
      } catch { signal.throwIfAborted(); return [] }
    },
    async attachment(host, message, attachment, signal) {
      const current = host.triggers.get(message.messageId)
      const original = host.triggers.get(feishuTriggerId(attachment.nativeMessageId))
      if (!current || current.channel?.thread !== message.channel.thread ||
        (attachment.nativeMessageId !== current.meta.messageId && current.meta.parentId !== attachment.nativeMessageId))
        throw new AttachmentReadError('无法核对飞书附件的会话来源。')
      const files = original?.channel?.thread === message.channel.thread ? projectFiles(original)
        : host.state.get(quotedProjectFiles(message.messageId)) ?? []
      const file = files.find(item => item.id === attachment.id && item.nativeMessageId === attachment.nativeMessageId)
      if (!file) throw new AttachmentReadError('原飞书消息没有可验证的附件。')
      try {
        return (await downloadMessageResource(host.commands, file.nativeMessageId, file.fileKey,
          file.kind === 'image' ? 'image' : 'file', tmpdir(), maxAttachmentBytes, signal)).data
      } catch { signal.throwIfAborted(); throw new AttachmentReadError('飞书附件下载失败，请检查机器人权限或发送导出的副本。') }
    },
    document(host) {
      return {
        recognize: feishuDocumentLink,
        async read(message, link, signal) {
          const canonical = feishuDocumentLink(link)
          const chat = message.channel.source === SOURCE && message.channel.address.chatId
          if (!canonical || !chat || message.channel.address.direct === 'true')
            throw new AttachmentReadError('请在该飞书文档已共享的项目群里请求读取。')
          const token = new URL(canonical).pathname.split('/').at(-1)!
          const commands = host.commands.withSignal(AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
          let collaborators: z.output<typeof DocumentCollaborators>
          try { collaborators = DocumentCollaborators.parse(await commands.lark([
            'api', 'GET', `/open-apis/drive/v1/permissions/${token}/members`, '--params', '{"type":"docx"}',
          ])) } catch { signal.throwIfAborted(); throw new AttachmentReadError('无法核验飞书文档的群协作权限，请检查应用权限。') }
          if (!collaborators.items.some(item => item.member_type === 'openchat' && item.member_id === chat
            && ['view', 'edit', 'full_access'].includes(item.perm)))
            throw new AttachmentReadError('文档未向当前飞书群授予阅读权限，请共享给本群或提供副本。')
          try {
            const { content } = DocumentText.parse(await commands.lark([
              'api', 'GET', `/open-apis/docx/v1/documents/${token}/raw_content`,
            ]))
            return { name: '飞书文档', text: content.slice(0, 18_000), partial: content.length > 18_000 }
          } catch { signal.throwIfAborted(); throw new AttachmentReadError('飞书文档正文读取失败，请检查机器人对该文档的读取权限。') }
        },
      }
    },
  },
  scope({ meta }, config) {
    if (meta.direct === true) return config.directMessages ? { listened: true, observed: false, row: 'direct' } : { listened: false, reason: 'direct_messages_not_allowed' }
    const chat = config.chats.find(item => item.chatId === meta.chatId)
    if (chat) return { listened: true, observed: chat.listen === 'all', row: chat.chatId }
    return config.otherChats === 'mentions' ? { listened: true, observed: false, row: 'other' } : { listened: false, reason: 'chat_not_allowed' }
  },
  // A reply goes only to a chat the Source still receives.
  channel: {
    allowed: (address, config) =>
      feishuKind.scope!({ meta: { chatId: address.chatId ?? '', direct: address.direct === 'true' } }, config).listened,
    send: sendFeishu, link: feishuLink,
  },
  threadContext: feishuThreadContext,
  find: query => ({ threads: [], terms: [...new Set(query.match(/om_[A-Za-z0-9_-]+/g) ?? [])] }),
  // A message's Trigger is named after the message, so the one it answers is named after its parent.
  repliesTo: trigger => typeof trigger.meta.parentId === 'string' ? feishuTriggerId(trigger.meta.parentId) : undefined,
  policy: {
    unnamed: { person: { zh: '飞书用户', en: 'Feishu user' }, bot: { zh: '飞书机器人', en: 'Feishu bot' } },
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().regex(/^ou_[a-zA-Z0-9]+$/), name: z.string().trim().max(100).optional() }).strict())
        .refine(users => new Set(users.map(user => user.id)).size === users.length, 'Duplicate open_ids').default([]),
      syncChat: z.string().regex(/^(oc_[a-zA-Z0-9]+)?$/).default(''),
      bots: z.array(z.object({ id: z.string().regex(/^(cli|ou)_[a-zA-Z0-9]+$/), name: z.string().trim().max(100).optional() }).strict())
        .refine(bots => new Set(bots.map(bot => bot.id)).size === bots.length, 'Duplicate bot ids').optional(),
    }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起工作的飞书用户', en: 'Feishu users who may originate work' },
        columns: [{ key: 'id', type: 'text', label: { zh: 'open_id', en: 'open_id' }, pattern: 'ou_[a-zA-Z0-9]+' }, { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
      { key: 'syncChat', type: 'text', pattern: '(oc_[a-zA-Z0-9]+)?', label: { zh: '同步来源群', en: 'Sync chat' }, choose: { zh: '不同步', en: 'Do not sync' },
        hint: { zh: '同步时，名单变成这个群里的人：新成员加入，离开的人移除，名字取群里的名字。启动时和点同步时进行。', en: 'Syncing makes the list the people in this chat: new members join, people who left are removed, and names follow the chat. It runs at startup and on Sync.' } },
      { key: 'bots', type: 'rows', label: { zh: '消息可以成为候选的机器人', en: 'Bots whose messages may become candidates' },
        hint: { zh: '名单里的机器人在接收的群里发的消息成为推断的候选，交给评估；它们不能发起明确的请求，也不能停止工单。其他机器人的消息不接收。', en: 'Messages of a bot on this list, in chats the Source receives, become inferred candidates for an assessment; they never make an explicit request or stop a ticket. Other bots\' messages are not admitted.' },
        columns: [{ key: 'id', type: 'text', label: { zh: 'App ID 或 open_id', en: 'App ID or open_id' }, pattern: '(cli|ou)_[a-zA-Z0-9]+' },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
    ],
    explicit: { zh: '名单内的人 @ 机器人或私聊机器人，总是明确的请求，不需要配置。', en: 'Someone on the list who mentions the bot or messages it directly always makes an explicit request; that needs no setting.' },
    rows(stored) {
      const config = FeishuConfigSchema.parse(stored)
      const mentions = { zh: '仅 @', en: '@ only' }
      return [
        ...config.chats.map(chat => ({ id: chat.chatId, label: chat.name || chat.chatId, note: chat.listen === 'all' ? { zh: '全部消息', en: 'All' } : mentions,
          cells: { listedUnaddressed: chat.listen === 'all', unlistedAddressed: true, unlistedUnaddressed: chat.listen === 'all' } })),
        { id: 'other', label: { zh: '其他群', en: 'Other chats' }, note: config.otherChats === 'mentions' ? mentions : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: config.otherChats === 'mentions', unlistedUnaddressed: false } },
        { id: 'direct', label: { zh: '私聊', en: 'Direct messages' }, note: config.directMessages ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: config.directMessages, unlistedUnaddressed: false } },
      ]
    },
    sync: {
      label: { zh: '立即同步', en: 'Sync now' },
      ready: part => !!part.syncChat,
      async run(host, part, signal) {
        const commands = sourceContext(host, feishuKind).commands.withSignal(signal)
        const chat = String(part.syncChat)
        const members = ['im', '+chat-members-list', '--chat-id', chat, '--member-types', 'user', '--page-all', '--page-limit', '0']
        const result = MembersSchema.parse(await commands.lark(members))
        if (result.has_more || result.truncations?.length) throw new Error('Feishu returned an incomplete member list')
        // Preserve existing member order so policy version hashes stay stable; update names in place and append new members.
        const users = new Map(result.users.map(user => [user.member_id, user.name]))
        const known = new Set(part.allowed.map(entry => entry.id))
        return { ...part, allowed: [...part.allowed.filter(entry => users.has(entry.id)).map(entry => ({ ...entry, name: users.get(entry.id)! })), ...result.users.filter(user => !known.has(user.member_id)).map(user => ({ id: user.member_id, name: user.name }))] }
      },
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_FEISHU_BOT', description: { zh: '飞书机器人；lark-cli 以它行事', en: 'The Feishu bot; lark-cli acts as it' } },
      { key: 'DSH_SUPERAGENT_FEISHU_CHAT', description: { zh: '接下工单的飞书群 chat_id；工单不是从飞书来的时为空', en: 'chat_id of the Feishu chat that started the ticket; empty when the ticket did not start on Feishu' } },
    ],
    values: ({ deployment, trigger }) => ({ DSH_SUPERAGENT_FEISHU_BOT: deployment.feishu ? deployment.feishu.name || deployment.feishu.botId : '', DSH_SUPERAGENT_FEISHU_CHAT: trigger?.source === SOURCE ? String(trigger.meta.chatId ?? '') : '' }),
  },
  facts: (deployment): Record<string, Localized | string> => deployment?.feishu ? { cli: { zh: `当前机器人 ${deployment.feishu.name || deployment.feishu.botId}`, en: `Current bot ${deployment.feishu.name || deployment.feishu.botId}` } } : {},
}
/** Returns the Feishu Source's settings, falling back to schema defaults while the Feishu plugin is disabled. */
export const feishuSettings = (sources: SourceRegistry): FeishuConfig => sources.instance<FeishuConfig>(SOURCE)?.config ?? FeishuConfigSchema.parse({})
export const name = 'dsh-superagent-feishu'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(feishuKind), 'feishu: source kind')
  ctx.effect(() => {
    const controller = new AbortController()
    const running = runFeishu(sourceContext(ctx.orchestrator, feishuKind), controller.signal)
    return async () => { controller.abort(); await running }
  })
}
