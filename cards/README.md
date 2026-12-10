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

首条平台回执创建卡片。后续通过卡片实例更新发送完整 Markdown 正文，完成时保留累计内容。工单处理状态来自执行记录，卡片的「处理中」表示本轮尚在等待结果。

状态、消息 ID 和累计正文由钉钉适配器维护，出站队列保存实际投递结果。模板为空时使用常规发送方式。 [沟通事件与发送回执](../docs/events/communication.zh-CN.md)

## 验证主动 @

主动定向提醒使用钉钉内置的 [普通版互动卡片](https://open.dingtalk.com/document/orgapp/robots-send-interactive-cards)。发送时按[钉钉 Stream SDK 的做法](https://github.com/open-dingtalk/dingtalk-stream-sdk-python/blob/main/dingtalk_stream/chatbot.py)在 `sendOptions.atUserListJson` 指定接收人的企业用户 ID 和昵称，`atAll` 为 false。普通 AI 回执沿用原模板。

在授权测试群登记一个测试账号，将一项测试任务分配给该成员。等待会话 webhook 过期，定时触发定向进展跟进。查看同一条提醒在群里是否显示可点开的 `@姓名`，收件人是否收到「有人 @ 你」，并核对只有一条提醒。会话 webhook 缺失时也应验证。可用 `DINGTALK_PROACTIVE_MENTION=group-api` 比较主动群发，同时保留普通回执卡片。通知回执的「已请求原生 @」及通道 `standard-card` 用于核对发送路径，客户端效果由收件人确认。
