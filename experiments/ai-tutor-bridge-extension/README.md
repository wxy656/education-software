# Controlled Chrome Extension Bridge smoke test

该 Manifest V3 扩展只用于验证本地网页与受控扩展之间的结构化消息往返，不调用第三方侧边栏，也不执行任何教学动作。

1. 在 Chrome 的扩展管理页开启开发者模式；
2. 选择“加载已解压的扩展程序”，指向本目录；
3. 复制 Chrome 分配的扩展 ID，并用它创建 `ChromeExtensionRuntimeTransport`；
4. 从 `http://127.0.0.1:4173` 或 `http://localhost:4173` 发起 `model.invoke` 请求；
5. 确认返回同一 `requestId` 的 `model.result`。

可在本地 MVP 页面的 DevTools Console 执行以下一次性探测，并把 ID 替换为 Chrome 显示的实际值：

```js
chrome.runtime.sendMessage('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', {
  protocolVersion: '1.0.0',
  kind: 'model.invoke',
  requestId: crypto.randomUUID(),
  request: {
    taskType: 'in_session_question',
    instructions: ['Return the controlled bridge smoke response.'],
    requiredCapabilities: ['text_generation'],
    outputMode: 'text',
    context: [],
    inputRefs: ['session-context://bridge-smoke/request-01'],
    tools: [],
  },
}).then(console.log);
```

扩展不申请权限、不注入 content script，只接受 manifest 与 service worker 双重白名单中的本地 origin。实际模型后端应通过受控公开接口实现，不能替换为 DOM 抓取、模拟点击、键盘自动化或读取第三方侧边栏 UI。
