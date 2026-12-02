# 视频课程 AI 辅导 MVP

这是基于开源 Video.js 的本地MVP。它把当前课程视频、字幕、讲义OCR和知识点时间轴接到一个页面里：

- 播放器使用 Video.js，不自研播放器；
- 选课后先在后台生成当次 Session Plan，进入视频前显示学习重点、介入条件和课后目标；
- 仅在计划要求前置检查时显示最多两道热身，学习者始终可以跳过并直接开始视频；
- 播放进入 Session Plan 的介入片段时，由确定性 Tutor Runtime 校验并暂停，重复时间事件不会重复创建同一互动；
- 学习者可以随时输入文字，或确认/修正语音识别后提问；
- 可以请求换一种讲法、按计划出题、使用有限提示、回看片段或明确返回播放；
- 视频结束后自动开始课后复盘：按计划目标做少量验证，展示判定结论，最后生成学习者可读总结与下次复习建议；
- 页面刷新或本地服务重启后，会从 SQLite 恢复当前 phase、播放位置和未完成互动（包括进行中的课后验证与已完成的总结）；
- 未配置AI密钥时使用演示模式，配置后调用OpenAI兼容接口；可选接入语音转写和语音合成。

教学语气、讲解方法、提示阶梯和掌握要求从 `TUTOR_PROFILE_FILE` 指向的 Tutor Profile 读取。默认使用 `profiles/tutors/primary-math-lower-grades.v1.json`，这些行为不再写在服务端全局提示词中。

课程列表从 `COURSE_INDEX_FILE` 加载。页面可以在索引中的 Course Package 之间切换；视频、原始转写和讲义路径只由服务端从本地索引绑定解析，不会包含在 Course Package 或发送给浏览器。

课前备课使用 `LOCAL_LEARNER_ID` 对应的固定本地 Learner Model，并把 Session Plan、课前状态、热身回答或跳过和开始播放事件写入 `LEARNER_DB_PATH`。热身原文只属于本次 Session，不会直接生成 Learning Evidence 或修改长期 Learner Model。

开课后，浏览器不再直接调用模型接口或自行决定 Session 迁移。课中文字/确认语音提问统一进入 AI Harness；计划介入、提示、回答、ASR 修正、回看和播放恢复由 Tutor Runtime 形成顺序事件并保存进同一个 Session。Phase 4.3 只记录事实，不生成 Learning Evidence，也不改变 Learner Model revision。

视频结束后进入课后复盘：按计划验证目标执行少量验证题，提示受计划上限约束，作答后 AI 只能提议候选 Learning Evidence，由确定性 Evidence Engine 按事件链、证据类型和提示/独立性一致性判定采纳或拒绝；只有已采纳证据更新 Learner Model 并驱动复习建议。AI 不可用时进入可恢复状态，完成时生成确定性兜底总结且模型保持不更新。总结、复习建议与完整事件链持久化在 SQLite，重启后可恢复进行中的验证队列或已完成的总结。

## 启动

在 monorepo 根目录用 TypeScript CLI 生成课程索引，然后启动 MVP：

```bash
npm --workspace=ai-tutor run course:process
npm --workspace=ai-tutor run dev
```

默认课程处理调用云端转写和讲义分析接口。已有产物可用 `npm --workspace=ai-tutor run course:process -- --migrate-existing` 离线迁移，或用 `--normalize-only` 应用字幕纠错并刷新索引。配置见 [本地课程与运行数据](../LOCAL_DATA.md)。`process_course.py`、`batch_asr.py` 和 `course_package.py` 已归档，可选用于本地 Whisper/OCR。

然后打开 `http://127.0.0.1:4173`。在 `ai-tutor/` 中可用 `npm run build` 编译，再用 `npm start` 启动。

## 接入真实AI

编辑 `ai-tutor/.env`：

```dotenv
OPENAI_API_KEY=你的API密钥
OPENAI_MODEL=gpt-4o-mini
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_TRANSCRIBE_MODEL=whisper-1
OPENAI_TTS_MODEL=gpt-4o-mini-tts
OPENAI_TTS_VOICE=alloy
TUTOR_PROFILE_FILE=profiles/tutors/primary-math-lower-grades.v1.json
```

保存后运行 `npm run dev`。服务会自动读取 `.env`；操作系统中已设置的同名变量优先。

`OPENAI_BASE_URL` 可以换成其他兼容 OpenAI API 的服务地址；至少需要支持 `/chat/completions`。如果服务还支持 `/audio/transcriptions` 和 `/audio/speech`，就能使用AI语音输入和输出，否则语音输入会使用浏览器识别，AI回答会回退到浏览器朗读。

实时语音输入由独立 Speech Runtime 管理。配置远端转写时，当前 MVP 使用整段音频上传适配器，并明确声明它不支持音频分块、中间结果或服务端端点检测；未配置时，浏览器 Speech Recognition 可显示中间结果。两条路径都会在录音时降低视频音量，并把最终文字放进可编辑确认区。识别文字不会直接发送，只有点击“确认使用”后才进入问题输入框；可以重说、修正或取消。

置信度缺失、置信度偏低或候选关键数字不一致会显示具体复核原因。所有语音候选在学习者确认前都不可形成高权重学习证据；学习者确认只是必要条件，不会直接修改 Learner Model。当前 Phase 3.1 的真实 ASR 质量评测仍延期，因此 MVP 的独立质量闸门固定关闭，确认后的语音也不会被标记为高权重可用。

AI 回答会先完整显示文字，再由回答旁的朗读按钮启动 TTS。同一时间只播放一段语音，再次点击当前按钮可以停止，点击另一段回答会抢占旧朗读。远端 TTS 不可用时自动回退浏览器 SpeechSynthesis；浏览器也不可用或播放失败时保持纯文字并恢复按钮。当前只保证中文可理解、可取消和失败不阻断，不优化角色音色或情感表现。

`.env` 已被 Git 忽略。密钥只在本地服务端使用，不写进网页代码。服务端限制单次语音片段、TTS 文字和返回音频大小，且不保存音频；使用远端转写时，本轮音频会发送给所配置的 Provider，点击远端朗读时对应 AI 回答文字会发送给 TTS Provider，使用浏览器语音能力时还需遵循浏览器自身的语音服务与隐私策略。没有密钥时仍可测试播放器、时间轴、暂停和演示对话流程。
