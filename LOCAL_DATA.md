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

- `COURSE_ID`：当前课程标识和显示名称；
- `COURSE_SCAN_ROOT`：Python 课程处理工具扫描课程目录的位置；
- `COURSE_SOURCE_DIR`：当前课程原始资料目录；
- `COURSE_VIDEO_FILE`：当前测试视频的完整路径；
- `COURSE_HANDOUT_FILE`：当前讲义 PDF 的完整路径。

### Course Package

- `COURSE_OUTPUT_ROOT`：所有课程处理结果的根目录；
- `COURSE_PACKAGE_DIR`：当前课程的结构化产物目录；
- `COURSE_INDEX_FILE`：课程索引文件。
- `COURSE_ASR_LANGUAGE`：课程语音语言代码；为空时由 ASR 自动检测；
- `COURSE_ASR_INITIAL_PROMPT`：当前课程专用的 ASR 术语提示，可为空；
- `COURSE_TRANSCRIPT_CORRECTIONS_FILE`：课程专用转写纠错 JSON，保存在仓库外；
- `COURSE_KNOWLEDGE_SEED_FILE`：人工审核的知识点 seed JSON，保存在仓库外；
- `TUTOR_PROFILE_FILE`：当前使用的 Tutor Profile；可指向仓库内通用 Profile 或本地 Profile。

### 本地运行数据

- `RUNTIME_DATA_DIR`：所有非课程运行数据的根目录；
- `LEARNER_DB_PATH`：未来的本地学习者数据库；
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

## 运行方式

在 `code/` 目录执行：

```powershell
python process_course.py
node mvp/server.mjs
```

两个程序都会自动读取 `code/.env`。操作系统中已经设置的同名环境变量优先于 `.env`，因此仍可在单次运行时临时覆盖配置。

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
