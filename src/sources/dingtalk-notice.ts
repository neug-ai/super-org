import type { OutboundMessage } from '../core/index.ts'
import { taskReference } from '../app/project-task-context.ts'

const caption = (text: string) => '<font size=12 color=common_level3_base_color>' + text + '</font>'
// Labels come from the member directory and task list, not from the Markdown author.
const literal = (text: string) => text.replace(/\s+/gu, ' ').trim().replace(/&/g, '&amp;')
  .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/([\\_*\[\]`])/g, '\\$1')

/** Format at delivery time. Keep the original outbox text for quoting, retries and other IM channels. */
export function dingTalkNotice(message: OutboundMessage, body: string, names?: string) {
  const { dailyProgressSlot: slot, teamCheckMember, teamId } = message.channel.address
  let title = message.title || (slot === 'morning' ? '进展晨报' : slot === 'evening' ? '今日进展'
    : teamCheckMember ? '团队提醒' : '项目更新')
  let text = body
  let reference = ''
  const task = message.origin?.taskId
  // Only lift the exact standalone reference for this task. Numbered team reminders stay intact.
  if (task && !teamId && !message.channel.address.triggerId) {
    const ref = taskReference(task)
    if (/^[a-f0-9]{8}$/i.test(task.slice(0, 8)) && text.endsWith('\n\n' + ref)) {
      reference = ref
      text = text.slice(0, -ref.length - 2)
    }
  }
  if (!teamId && !message.channel.address.triggerId) {
    const [first, ...lines] = text.split('\n')
    const rest = lines.join('\n').trimStart()
    if (first && rest) {
      if (first === title || first === '**' + title + '**') {
        // Long titles wrap in the body instead of being clipped by the card header.
        if (title.length <= 24) text = rest
        else {
          text = '**' + literal(title) + '**\n\n' + rest
          title = '任务动态'
        }
      } else if (slot) {
        text = '**' + literal(first) + '**\n\n' + rest
      } else if (reference && message.title && first.endsWith(message.title)) {
        const subject = first.slice(0, -message.title.length).trim().replace(/^「(.+)」$/u, '$1')
        if (subject) text = '**' + literal(subject) + '**\n\n' + rest
      }
    }
  }
  const recipient = names && literal(names)
  const footer = [recipient && (caption('提醒对象') + '　<font size=14 color=common_blue1_color>' + recipient + '</font>'),
    reference && caption(reference)].filter(Boolean).join('　')
  const cardData = {
    config: { autoLayout: true, enableForward: false },
    header: { title: { type: 'text', text: title } },
    contents: [
      { type: 'markdown', id: 'notice', text },
      ...(footer ? [{ type: 'divider', id: 'separator' }, { type: 'markdown', id: 'context', text: footer }] : []),
    ],
  }
  // The ordinary group Markdown message must work independently of the card-only font tokens.
  const context = [recipient && '提醒对象　' + recipient, reference].filter(Boolean).join('　')
  const markdown = ['**' + literal(title) + '**', text, context].filter(Boolean).join('\n\n')
  return { cardData, title, markdown: markdown.length <= 4000 ? markdown : body }
}
