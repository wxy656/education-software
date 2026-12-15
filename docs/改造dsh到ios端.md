** 你的目标完全可以实现：把 Fish Pocket(https://github.com/imsai-sh/fish-pocket?utm_source=chatgpt.com) 的 iOS Runtime 做成一个独立的 Swift Package，DSH Engine 则作为独立的、可更换版本的运行时资源。两者不要绑定在一起。

我看了 Fish Pocket 当前的架构文档和实际构建脚本，具体判断如下。

## **1. Fish Pocket 的 iOS 运行环境可以独立抽离**

Fish Pocket 当前实际上已经有比较清晰的三层边界：

| 层               | 当前目录                                                            | 是否抽离    |
| --------------- | --------------------------------------------------------------- | ------- |
| iOS Runtime     | `native/`、`engine/runtime/`、`engine/shims/`                     | 保留      |
| DSH 适配层         | `engine/plugins/subprocess-ios/`、`sandbox-ios/`、`ios.patch.yml` | 保留并整理   |
| Fish Pocket 产品层 | `app/`                                                          | 不需要整体移植 |

其中 iOS Runtime 主要包含四部分：

**建议抽离为 FishPocketRuntime**

**Node.js Runtime**\
`NodeMobile.xcframework`

在 iOS App 进程内运行 Node.js。

**Runtime Bootstrap**\
`NodeEngine.swift`、`EnginePaths.swift`、`main.mjs`、`boot.mjs`

负责启动、目录映射、线程管理、Engine 重启。

**iOS Compatibility**\
`subprocess-ios`、`sandbox-ios`、`runtime/`、`shims/`

负责适配 iOS 不支持的系统能力。

**Engine Packaging**\
`build-engine.sh`、依赖安装、资源打包、版本锁定。

将指定版本的 DSH 及其依赖放入 App。

注意：`ios-native` 中的日历、健康、照片、浏览器等功能属于 Fish Pocket 的产品能力，不是运行 Node.js 和 DSH 的必要条件。可以全部移出基础 Runtime，按宿主 App 的需求提供可选扩展。

参考：[Fish Pocket Architecture](https://github.com/imsai-sh/fish-pocket/blob/main/docs/architecture.md?utm_source=chatgpt.com)。

## **2. DSH 官方版本可以独立选择和升级**

这是你最关心的部分。

Fish Pocket 目前已经采用了版本锁定机制。

它的 `engine/package.json` 中：

```
{
  "dependencies": {
    "@deepseek-ai/dsh": "0.2.2-rc.5"
  },
  "overrides": {
    "@deepseek-ai/dsh-llm": "0.2.2-rc.5",
    "@deepseek-ai/dsh-tools": "0.2.2-rc.5",
    "@deepseek-ai/dsh-sandbox": "0.2.2-rc.5"
  }
}
```

这里是当前仓库的实际版本示意，完整配置还包含其他 DSH 子包。

它的 `scripts/build-engine.sh` 会：

1. 复制 Engine 的 package.json 和 lock 文件。
2. 安装指定版本的 DSH。
3. 安装对应依赖。
4. 删除 iOS 不支持的原生二进制。
5. 将最终 Engine 打包到 iOS App。

这意味着：**DSH Engine 本身并没有和 NodeMobile 绑定为一个不可拆分的整体。**

你完全可以把 DSH 版本变成构建参数。

例如：

| 构建版本        | DSH Engine | iOS Runtime |
| ----------- | ---------- | ----------- |
| Meituan 1.0 | DSH 0.2.x  | Runtime 1.0 |
| Meituan 1.1 | DSH 0.2.y  | Runtime 1.0 |
| Meituan 1.2 | DSH 0.3.x  | Runtime 1.1 |

当然，这只是建议的版本管理方式。

**有一个重要限制：更换 DSH 版本不意味着一定兼容。**

Fish Pocket 的 `ios.patch.yml` 明确针对官方 `web` Profile。它会替换官方的 `subprocess`、`sandbox` 等服务。

如果官方升级修改了这些服务的接口，或者改变了插件 ID，iOS 适配层就需要同步调整。

因此建议：

- DSH Engine 独立锁定版本。
- iOS Runtime 独立维护版本。
- 每次升级 DSH，运行兼容性测试。
- 不兼容时只修改适配层，而不是修改 DSH 核心代码。

这样就可以持续跟随官方 DSH 升级，而不是维护一份永久分叉的 DSH。

## **3. 你这个业务场景，还能进一步简化 iOS Runtime**

这一点很重要。

Fish Pocket 是一个 Coding Agent 产品，因此它需要：

- Shell / Bash
- Node / pnpm
- Python
- Git
- FFmpeg
- 文件系统操作
- Subprocess
- Sandbox

但你的 App 主要使用内部 MCP，不需要这些开发工具。

我建议做两种 Runtime 组件：

| 组件           | Fish Pocket 完整版 | 你的 App    |
| ------------ | --------------- | --------- |
| Node.js      | 必须              | 必须        |
| 文件系统         | 完整              | 保留必要部分    |
| Worker       | 保留              | 保留        |
| Shell / Bash | 保留              | 删除        |
| Python       | 保留              | 删除        |
| Git          | 保留              | 删除        |
| FFmpeg       | 保留              | 删除        |
| Subprocess   | 完整模拟            | 最小实现或禁用   |
| Sandbox      | 文件与执行隔离         | 根据启用的工具决定 |
| 原生系统桥接       | 多种能力            | 按需提供      |

如果选择 DSH 的精简 Profile，例如评估官方 `sdk-minimal`，再配置 MCP Client 和必要的 Agent 插件，那么 iOS 兼容层也可以相应缩小。

这里我特别强调：不要直接把 Fish Pocket 的 `web` Profile 当成你的最终配置。它是为 Fish Pocket 自己的 Web API 和完整功能设计的。你应该针对所选 DSH 版本构建一个自己的 Profile。

## **4. 最终应该形成什么样的代码结构？**

我建议目标结构是：

```
MeituanApp/
│
├── App/
│   └── 美团原生业务代码
│
├── Packages/
│   │
│   ├── FishPocketRuntime/
│   │   ├── NodeMobile.xcframework
│   │   ├── NodeEngine.swift
│   │   ├── EngineBootstrap/
│   │   ├── FileSystem/
│   │   └── IOSCompatibility/
│   │
│   └── DSHEmbedded/
│       ├── EngineBundle/
│       │   └── DSH 官方指定版本
│       ├── Profiles/
│       │   └── meituan/
│       └── IOSAdapter/
│
└── Resources/
```

这里最重要的是两个独立版本号：

- `FishPocketRuntime`：控制 iOS Node.js 运行环境和系统适配。
- `DSHEmbedded`：控制 DSH Engine 版本和 Profile。

这样，未来官方发布 DSH 新版本，你只需要升级 Engine Bundle 和必要的适配层，不需要重新开发 NodeMobile。



我的判断

**技术路线可行，且比 Swift 重写 DSH 更符合你现在的目标。**



但有一个实际前置条件：Fish Pocket 仓库虽然以 MIT 为基础，当前 `LICENSE` 还有附加条款，明确规定商业使用需要作者事先书面授权。美团商业 App 集成前，需要取得授权；不能只看 MIT 这三个字就直接商用。[Fish Pocket License](https://github.com/imsai-sh/fish-pocket/blob/main/LICENSE?utm_source=chatgpt.com)。

**我认为下一步应该只做一件事：对 Fish Pocket 进行一次 Runtime Extraction Analysis，把&#x20;**`native/`**、**`engine/runtime/`**、**`engine/shims/`**&#x20;和&#x20;**`engine/plugins/`**&#x20;逐个拆分为「必须保留」「可以删除」「需要改造成通用接口」三类。** 这样就能得到一个明确的、可以独立维护并跟随官方 DSH 升级的 iOS Runtime SDK 方案。