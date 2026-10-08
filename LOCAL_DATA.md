# 本地课程与运行数据

本代码仓库不保存课程视频、PDF、音频、OCR 图片、完整字幕、学习者真实数据或 API Key。所有本地路径统一配置在仓库根目录的 `.env` 中。

## 已为当前电脑配置

`code/.env` 已写入当前测试课程的真实路径，可以直接从 `code/` 运行现有工具和 MVP。

该文件被 `.gitignore` 排除，不会进入 Git。可以安全写入本机路径和测试密钥，但仍不要将它发送给其他人。

可提交 Git 的变量模板位于 `.env.example`。换电脑后，复制模板为 `.env` 并修改路径即可。

## 目录位置

当前实际数据仍保存在代码目录之外：

```text
interactive-learning/
├── code/                    # Git 代码工作区
├── 第01讲.../               # 课程视频和 PDF
├── output/course/           # Course Package 生成物
├── runtime-data/            # 学习者、Session、ASR 评测和缓存
└── tmp/                     # 临时文件
```

已经创建：

- `runtime-data/sessions/`
- `runtime-data/asr-eval/`
- `runtime-data/cache/`

本地学习者与 Session 数据库使用 `.env` 中的 `LEARNER_DB_PATH`。数据库存储稳定逻辑引用和经过校验的合同 JSON，不存储视频、音频、讲义或图片文件本体。

## 环境变量分组

### 当前课程

- `COURSE_ID`：MVP 首选的稳定 course ID；为空或在索引中不存在时选择第一门课程；
- `COURSE_SCAN_ROOT`：Python 课程处理工具扫描课程目录的位置；
- `COURSE_SUBJECT`、`COURSE_LEVEL`、`COURSE_LANGUAGE`：课程处理时写入 Course Profile 的中立课程元数据。

### Course Package

- `COURSE_OUTPUT_ROOT`：所有课程处理结果的根目录；
- `COURSE_PACKAGE_DIR`：`normalize-only` 或 `migrate-existing` 命令的目标课程产物目录；
- `COURSE_INDEX_FILE`：版本化本地课程索引，MVP 从该文件列出和选择 Course Package；
- `COURSE_ASR_LANGUAGE`：课程语音语言代码；为空时由 ASR 自动检测；
- `COURSE_ASR_INITIAL_PROMPT`：当前课程专用的 ASR 术语提示，可为空；
- `COURSE_ASR_LOW_CONFIDENCE_THRESHOLD`：课程批量转写进入人工复核的置信阈值；
- `COURSE_ASR_PREPROCESS`：是否在 Batch ASR 前使用 FFmpeg 生成单声道 16kHz 规范化音频；
- `FFMPEG_PATH`：可选 FFmpeg 可执行文件位置；
- `COURSE_TRANSCRIPT_CORRECTIONS_FILE`：课程专用 ASR 配置，保存术语表以及课程术语、讲义来源、数字/符号修订规则；仍兼容旧字符串纠错映射，文件保存在仓库外；
- `COURSE_KNOWLEDGE_SEED_FILE`：人工审核的知识点 seed JSON，保存在仓库外；
- `TUTOR_PROFILE_FILE`：当前使用的 Tutor Profile；可指向仓库内通用 Profile 或本地 Profile。

### 本地运行数据

- `RUNTIME_DATA_DIR`：所有非课程运行数据的根目录；
- `LEARNER_DB_PATH`：本地学习者与 Session 数据库；
- `LOCAL_LEARNER_ID`：MVP 使用的固定本地 learner ID；首次运行时以通用空知识状态初始化，不包含姓名或其他真实身份信息；
- `SESSION_DATA_DIR`：Session 运行记录；
- `ASR_EVAL_DATA_DIR`：ASR 评测样本与报告；
- `CACHE_DIR`：可重新生成的缓存；
- `TEMP_DIR`：临时处理目录。

### AI 与语音

- `OPENAI_API_KEY`：为空时使用演示模式；
- `OPENAI_BASE_URL`、`OPENAI_MODEL`：兼容接口地址和模型；
- `OPENAI_TRANSCRIBE_MODEL`：实时语音转写模型；
- `OPENAI_TTS_MODEL`、`OPENAI_TTS_VOICE`：朗读模型和声音。

课程 ASR 提示、转写纠错和知识点 seed 属于 Course Understanding 输入，不属于全局程序常量。Tutor Profile 只描述教学行为，不保存课程字幕、媒体路径或学习者记录。

ASR 评测目录可通过 `npm run asr:eval -- init` 创建本地模板。完成后的 `dataset.v1.json`、音频片段、人工确认标准文本、各 Provider 原始结果和报告必须全部保留在 `ASR_EVAL_DATA_DIR`，不得复制到仓库。Whisper medium 和豆包等候选应使用同一份数据集分别生成报告。

## 运行方式

在 `code/` 目录执行：

```powershell
python process_course.py
node mvp/server.mjs
```

两个程序都会自动读取 `code/.env`。操作系统中已经设置的同名环境变量优先于 `.env`，因此仍可在单次运行时临时覆盖配置。

Python 处理器会在每个课程产物目录生成 `course-package.v1.json` 和不可提交的稳定身份映射，并在 `COURSE_INDEX_FILE` 生成课程目录。输入目录中新增第二门课程后重新执行处理器，MVP 即可从课程选择器加载，无需修改服务端代码。

课程 Batch ASR 同时生成 `asr-transcript.v1.json`、`asr-review.v1.json` 和旧播放器兼容字幕。编辑复核文件中的 `reviewedAt`、`reviewStatus` 与可选 `humanText` 后，可执行：

```powershell
python process_course.py --apply-asr-review --package-dir D:/path/to/private-course-output
```

该命令校验复核文件与自动转写版本，追加人工修订并重新生成兼容字幕；Provider 原始文本始终保留。真实转写、复核文件、预处理音频和字幕投影全部属于仓库外生成课程数据。

只迁移已有单课产物时可执行：

```powershell
python process_course.py --migrate-existing
```

该命令使用 `COURSE_PACKAGE_DIR` 与 `COURSE_INDEX_FILE`，不重新运行 OCR 或 ASR。

## 本地数据库命令

命令默认读取 `LEARNER_DB_PATH`：

```powershell
npm run data -- init
npm run data -- backup --to D:/path/to/private-backups/learner-backup.sqlite
npm run data -- restore --from D:/path/to/private-backups/learner-backup.sqlite --replace
```

`init` 可重复执行，只会应用尚未执行的迁移。`backup` 使用 SQLite 在线备份生成一致性快照。`restore` 会替换目标数据库；执行前必须关闭本地 MVP 和其他数据库连接，且命令要求显式传入 `--replace`。也可用 `--db` 为上述任何命令指定其他仓库外路径。

## Git 边界

以下内容始终保留在仓库外或被忽略：

- `.env` 与密钥；
- 课程视频、PDF 和真实音频；
- `output/`、`runtime-data/`、`tmp/`；
- 本地数据库、日志和缓存；
- `HISTORY/`、`PROJECT_STATE.md`；
- 学习者真实语音、聊天和学习记录。

## 网页课程库

`COURSE_LIBRARY_ROOT` 指向仓库外课程目录，默认 `../courses`；只读取「系列目录/视频文件」。`COURSE_LIBRARY_OUTPUT` 默认 `../output/course-library`，按稳定视频 ID 和任务版本保存模拟产物。`COURSE_LIBRARY_DB` 默认 `../runtime-data/course-library.sqlite`，保存目录身份与分析队列。网页入口为 `/library.html`；分析完成后可点击“播放”进入主播放页，在播放目录中切换视频。本阶段使用模拟内容，不更新真实学习记录。


## Memory 本地数据边界（持久化与课中对话入口已实现）

[Memory 模块](PRODUCT_ARCHITECTURE.md#memory) 的教学对话事件、本课摘要、暂定观察、未解决事项及来源/版本信息属于学习者运行数据，随现有本地数据层迁移与备份策略保存于仓库外。第 3 版迁移增加可从已接受动作事件重建的对话视图和追加式本课记忆版本；旧版备份恢复后可在打开时升级。不得提交真实对话或生成摘要；摘要压缩不等于删除事实记录。不新增音频留存或跨视频记忆采集。当前已实现存储接口、课中对话入口及材料与历史召回；召回审计保存逻辑来源、材料内容版本和未覆盖范围，不保存文件绝对路径。已接入分段整理与来源事件更正后的摘要失效重建；课中判答候选证据暂保存在反馈事件中，证据采纳接线尚未完成。执行设计见 [开发细节](开发细节.md#memory-development)。


## 真实视频接入的数据边界（待实现）

[真实视频接入与连续教学](PRODUCT_ARCHITECTURE.md#real-video-teaching) 的原始转写、OCR、课中问题、复核修订、Course Package 和版本绑定均保留在仓库外。沿用现有课程库资源/输出路径与 learner 数据边界，不混用 mock 与真实学习数据。实际输入的视频与可选字幕/讲义需明确关联，不能仅因同目录就自动认定归属。

Session 固定内容版本与媒体指纹；旧发布产物应保持可供原 Session 恢复，新分析失败不覆盖旧版。源视频被修改且旧媒体不可用时明确恢复限制，不默认复制大媒体或以新视频替换旧时间轴。课后题目准备仅为预留规划，本次不产生对应新数据管线。
