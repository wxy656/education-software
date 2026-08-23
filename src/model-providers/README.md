# Model Providers

本目录实现 AI Harness 之外的首批模型接入：

- `DemoModelProvider`：无模型配置时的确定性完整流程；
- `RemoteAPIModelProvider`：OpenAI-compatible Chat Completions HTTP 适配；
- `LocalModelProvider`：不绑定具体本地进程的 transport 边界；
- `probeChromeBuiltInAI`：Chrome Prompt API 可用性探测，不触发下载；
- `ExtensionBridgeModelProvider`：网页到受控 Chrome 扩展的版本化 JSON 消息桥。

Chrome Prompt API 探测遵循官方的 [`LanguageModel.availability()`](https://developer.chrome.com/docs/ai/prompt-api) 形态，并把需要下载与下载中状态报告为降级能力。模型创建仍需要用户激活，探测不能被当作后台模型已经可用。

网页只能在扩展通过 [`externally_connectable`](https://developer.chrome.com/docs/extensions/reference/manifest/externally-connectable) 明确授权 origin 后使用 `chrome.runtime.sendMessage`。Chrome 消息采用 JSON 序列化，因此 Bridge 协议拒绝函数、循环引用和其他非 JSON 数据。

第三方侧边栏只有公开、稳定、获授权的调用接口时才能增加对应 Provider。正式集成禁止 DOM 抓取、模拟点击、键盘自动化、读取第三方 UI 或依赖未公开的内部消息协议。
