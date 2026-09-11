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
├── src/contracts/               # 通用核心对象协议、类型与校验
├── src/modules/                 # 七个通用模块的 ports 与 Session 阶段边界
├── src/local-data/              # SQLite 迁移、本地存储与备份恢复
├── src/course-catalog/          # 课程索引与 Course Package 加载器
├── src/ai-harness/              # 教学任务编排、Provider 路由、校验与调用追踪
├── src/model-providers/          # Demo、Remote、本地 transport 与浏览器 Provider 适配
├── src/session-planner/          # 课程底稿、个性化 Session Plan 与调整
├── src/pre-session/              # 课前备课、热身与开课事件协调
├── src/tutor-runtime/             # 确定性课中状态机与播放器/事件 effect
├── src/evidence-engine/           # 候选证据判定、Learner Model 更新与复习建议
├── src/post-session/              # 课后验证、事实摘要与事件构造协调
├── experiments/                 # 受控 Chrome Extension Bridge smoke test
├── contracts/                   # JSON Schema、协议文档和合成示例
├── profiles/tutors/             # 可复用 Tutor Profile 配置
├── tests/contracts/             # 协议与学习证据链测试
├── tests/local-data/            # 重启、事务、迁移和备份恢复测试
├── tests/model-providers/        # Provider 故障、降级、探测与 Bridge 协议测试
├── tests/session-planner/         # 个性化计划、Evidence 调整与持久化测试
├── scripts/                     # 协议导出等开发脚本
├── process_course.py            # PDF OCR、视频转写与课程包生成工具
├── course_package.py            # 旧课程产物到 Course Package v1 的迁移
├── package.json                 # TypeScript 合同层依赖与验证命令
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
- 版本化的 Course Package、Learner Model、Session、Evidence、Provider 和 ASR 协议；
- 小学数学与成人英语两套合成 Session，以及跨对象证据链校验。
- 七个通用模块的输入输出 ports，以及与课程领域无关的 Session 阶段图。
- 可重复迁移的 SQLite 本地数据层，支持固定 learner、课程索引、Session 进度、事件和证据恢复。
- 本地数据库一致性备份、校验与显式恢复命令。
- 从多课程索引校验、选择和加载 Course Package，并在 MVP 中切换课程。
- 旧知识点与时间片段迁移、稳定实体 ID，以及原始/规范化转写并存。
- 五类教学任务的 AI Harness，支持能力路由、结构化输出校验、超时、取消、重试、降级和调用追踪。
- 确定性 Demo、通用 Remote API、本地模型 transport、Chrome Built-in AI 探测和受控 Extension Bridge。
- 供应商无关的 ASR 评测基线工具，支持版本化私有数据集、Whisper/豆包统一导入边界、关键数字与恢复指标。
- Provider 中立的 Course Batch ASR，支持可选音频预处理、低置信复核、可追溯自动/人工修订和旧播放器兼容投影。
- 可复用课程底稿与确定性 Session Planner，支持按 Learner Model 个性化计划及可追溯课中调整。
- 可降级的课前后台备课、计划摘要与可跳过热身，并将课前过程持久化为 Session 事件。
- 可恢复的课中状态机，统一管理播放、倾听、提问、计划介入、练习、提示、回看和恢复，并持久化完整事件顺序。
- 可恢复的课后复盘，按计划目标执行少量验证：AI 只能提议候选证据，确定性规则判定采纳/拒绝后更新 Learner Model，并生成学习者可读总结与下次复习建议。
- 已用成人职场英语（en-US）完成第二类课程通用性验证：同一套服务、模块、Tutor Runtime、AI Harness、Provider、Evidence Engine 与本地数据层跑通完整课前—课中—课后闭环，仅靠课程数据、Tutor Profile 和按课程语言选择的兜底总结 locale 接入，未复制任何应用代码。

当前尚未完成已延期的真实语音 ASR 质量验收和具体本地模型后端。真实 ASR 评测不阻塞 Speech Runtime 接口开发，但在 Provider 选型和高权重学习证据启用前必须完成。后续实施顺序以 `TODO.md` 为准。

## 核心协议验证

安装 Node.js 依赖并验证 TypeScript、JSON Schema 导出、合成示例和证据链：

```bash
npm install
npm run verify
```

协议规则和版本策略见 [Core Contracts v1](contracts/README.md)。

## 本地数据

本地数据命令默认从 `.env` 读取 `LEARNER_DB_PATH`，也可以通过 `--db` 显式指定。初始化或重复执行迁移：

```bash
npm run data -- init
```

创建一致性备份：

```bash
npm run data -- backup --to /path/to/backup.sqlite
```

恢复前必须关闭 MVP 和其他数据库连接，并显式确认替换目标：

```bash
npm run data -- restore --from /path/to/backup.sqlite --replace
```

数据库和备份都应保存在仓库之外。详细路径约定见 [本地课程与运行数据](LOCAL_DATA.md)。

## 本地运行

安装 Python 内容处理依赖：

```powershell
python -m pip install -r requirements.txt
```

处理本地课程：

```powershell
python process_course.py
```

处理器会为每个课程目录生成 `course-package.v1.json`，并刷新 `COURSE_INDEX_FILE`。只迁移已有的当前课程产物：

```powershell
python process_course.py --migrate-existing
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
