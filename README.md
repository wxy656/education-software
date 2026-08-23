# 一对一 AI 助教

一个以用户自选视频课程为载体的、全年龄和全课程通用的一对一 AI 助教项目。

系统目标是围绕单个学习者完成课前准备、课中伴学与答疑、课后总结和复习，并将学习证据持续沉淀到长期 Learner Model 中。

当前版本是使用一节小学一年级数学课程构建的本地 MVP。小学数学是第一套 Tutor Profile，不是产品基建中的固定假设。

## 开始工作前

后续开发者或编码 Agent 应依次阅读：

1. [编码 Agent 约束](AGENTS.md)
2. [产品理念与总体架构](PRODUCT_ARCHITECTURE.md)
3. [AI Harness、模型 Provider 与语音架构](AI_HARNESS_AND_SPEECH.md)
4. [后续开发任务清单](TODO.md)
5. [本地课程数据说明](LOCAL_DATA.md)

产品方向、模块边界或关键数据协议发生变化时，应先更新对应文档，再修改实现。

## 当前目录

```text
.
├── mvp/                         # 当前本地播放器和 AI 对话原型
│   ├── public/                  # 浏览器页面
│   ├── server.mjs               # 本地服务
│   └── README.md                # MVP 运行说明
├── process_course.py            # PDF OCR、视频转写与课程包生成工具
├── requirements.txt             # Python 内容处理依赖
├── PRODUCT_ARCHITECTURE.md      # 产品理念与总体架构
├── AI_HARNESS_AND_SPEECH.md     # AI 与语音架构
├── TODO.md                      # 分阶段开发清单
├── LOCAL_DATA.md                # 外部课程数据约定
├── AGENTS.md                    # 后续编码 Agent 的项目约束
└── .gitignore                   # Git 排除规则
```

## 当前能力

- 扫描讲义 OCR 和逐页结构化数据；
- 视频语音转写、时间轴字幕和课程上下文；
- 知识点、主动介入和微练习数据；
- 基于 Video.js 的本地播放器；
- 固定知识点暂停、文字/语音提问、AI 解释、出题和朗读原型。

当前尚未完成 Learner Model、课前—课中—课后状态机、AI Harness/Provider 分层、可恢复 Session 和可靠的 ASR 评测体系。后续实施顺序以 `TODO.md` 为准。

## 本地运行

安装 Python 内容处理依赖：

```powershell
python -m pip install -r requirements.txt
```

处理本地课程：

```powershell
python process_course.py
```

运行当前 MVP：

```powershell
node mvp/server.mjs
```

然后打开 `http://127.0.0.1:4173`。

两个程序都会自动读取仓库根目录的 `.env`。当前测试课程路径已经配置完成；换课程或换电脑时修改 `.env` 即可，具体变量见 `LOCAL_DATA.md`。

课程视频、PDF、生成字幕和学习者数据不属于 Git 仓库。

## Git 边界

仓库应提交：

- 程序源码和依赖声明；
- 架构、需求和开发任务文档；
- 不含真实课程内容与个人数据的测试夹具。

仓库不应提交：

- 课程视频、PDF、音频和完整字幕；
- OCR 图片、处理输出和缓存；
- API Key、环境变量和本地数据库；
- 学习者真实语音、聊天和学习记录；
- Codex Work Session 的 `PROJECT_STATE.md` 与 `HISTORY/`。

以上内容由 `.gitignore` 提供基础保护，提交前仍需人工检查变更清单。
