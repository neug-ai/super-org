# Super-Org 钉钉回执卡片

钉钉通常以文本或 Markdown 发送项目消息。启用 AI 卡片后，支持绑定卡片的工单轮次可在同一卡片里累计显示接收回执、Agent 确认与实际结果。卡片以工单和会话为范围，新的追问可以产生新的处理轮次。 [钉钉项目群部署](../docs/deployment.zh-CN.md#钉钉项目群)

## 导入并发布

1. 为机器人应用授予 `Card.Instance.Write` 权限，在平台创建「消息卡片 → AI 卡片」。
2. 使用编辑器的「导入卡片模板」导入完整的 [发布模板](dingtalk-superagent.json)。结构可在 [编辑器源文件](dingtalk-superagent.editor.json)查看。
3. 确认只有一个 AI 根节点，其下是「输出中」和「完成」两个并列状态，`flowStatus` 分别为 `2` 和 `3`。
4. 在变量 Mock 中保存平铺的公开数据，例如 `{"markdown":"已收到，正在确认。"}`。预览输出中和完成状态。输出中在累计正文后显示「处理中…」，完成状态保留原文并移除等待提示。
5. 发布模板，在 `.env` 设置 `DINGTALK_CARD_TEMPLATE_ID` 和实际机器人名称 `DINGTALK_ROBOT_NAME`，重启服务。模板变更后需重新发布。

## 引用卡片继续原工单

在客户端使用原生「回复／引用回复」，@ 机器人后发送补充信息。卡片摘要和正文都包含 `#<12 位工单短 ID>`，客户端回调如果包含原消息摘要，来源适配器可以在同群恢复工单。若引用内容只有不透明 ID，在消息中带上卡片上的工单短 ID。当前指令和引用原文分别读取。

在同群有两条工单时，用真实客户端分别引用卡片，检查补充输入进入正确的工单。桌面和移动端可能携带不同字段，编辑器预览只用于检查布局。诊断时可核对入站记录的 `referenceSource` 和 `referenceResolved`。

## 投递与状态

工单的首条平台回执创建卡片。后续通过卡片实例更新发送完整 Markdown 正文，完成时保留累计内容。工单处理状态来自执行记录，卡片的「处理中」表示本轮尚在等待结果。

项目群对话通过 Stream 接收入站消息并确认接收。最终回复的收件人由项目处理结果决定。对于需要原生 @ 的群回复，优先使用同一群有效的 sessionWebhook，以一条文字消息发送正文和所有收件人。会话地址来自入站消息，无需另行配置。没有 @ 的项目回复仍可使用已发布的卡片模板。升级时已发出「处理中」卡片的在途请求会在定向回复后更新旧卡片的状态。

会话地址不可用或请求明确被拒绝时，定向回复可使用自定义回复模板和已配置的主动投递通道。[群卡片投放](https://pkg.go.dev/github.com/alibabacloud-go/dingtalk/card_1_0#CreateAndDeliverRequestImGroupOpenDeliverModel)支持在首次发送时提供 \`atUserIds\`。[更新卡片](https://pkg.go.dev/github.com/alibabacloud-go/dingtalk/card_1_0#UpdateCardRequest)只更新内容等信息。限流由出站队列处理。已发请求超时、返回 5xx 或缺少可核对的回执时，系统记录投递结果未知，避免改用其他通道重复发送。

状态、消息 ID 和累计正文由钉钉适配器维护，出站队列保存实际投递结果。模板为空时使用常规发送方式。 [沟通事件与发送回执](../docs/events/communication.zh-CN.md)

## 验证主动 @

卡片模式的主动定向提醒优先使用同一群仍有效的会话 webhook 发送文本 @。没有可用会话地址时，通过「创建并投放卡片」发送，在 `imGroupOpenDeliverModel.atUserIds` 中按企业用户 ID 指定收件人。该通道使用钉钉公开的 AI 卡片模板，需要互动卡片实例写权限。普通 AI 回执沿用已配置的模板。[会话 Webhook](https://dingtalk.apifox.cn/doc-3528064) · [群卡片投放接口](https://dingtalk.apifox.cn/api-142252940)

把验收任务指派给已绑定钉钉账号的成员，从任务详情发起「跟进进展」，或等待项目的自动检查。通知回执应显示实际通道 `session-webhook` 或 `group-mention-card`，以及「已请求原生 @」。请收件人核对群里能否点开提及、是否收到「有人 @ 你」，并确认只收到一条提醒。
