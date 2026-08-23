# 视频课程 AI 辅导 MVP

这是基于开源 Video.js 的本地MVP。它把当前课程视频、字幕、讲义OCR和知识点时间轴接到一个页面里：

- 播放器使用 Video.js，不自研播放器；
- 播放到知识点起点会自动暂停并显示主动提问；
- 孩子可以直接输入或语音提问；
- 可以请求换一种讲法、出一道题或继续播放；
- 未配置AI密钥时使用演示模式，配置后调用OpenAI兼容接口；可选接入语音转写和语音合成。

教学语气、讲解方法、提示阶梯和掌握要求从 `TUTOR_PROFILE_FILE` 指向的 Tutor Profile 读取。默认使用 `profiles/tutors/primary-math-lower-grades.v1.json`，这些行为不再写在服务端全局提示词中。

课程列表从 `COURSE_INDEX_FILE` 加载。页面可以在索引中的 Course Package 之间切换；视频、原始转写和讲义路径只由服务端从本地索引绑定解析，不会包含在 Course Package 或发送给浏览器。

## 启动

项目根目录的 `.env` 已配置课程路径和 AI Provider。执行：

```powershell
node mvp/server.mjs
```

启动前需先用 `python process_course.py` 生成课程索引，或用 `python process_course.py --migrate-existing` 迁移已有产物。

然后打开 `http://127.0.0.1:4173`。

## 接入真实AI

编辑项目根目录的 `.env`：

```dotenv
OPENAI_API_KEY=你的API密钥
OPENAI_MODEL=gpt-4o-mini
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_TRANSCRIBE_MODEL=whisper-1
OPENAI_TTS_MODEL=gpt-4o-mini-tts
OPENAI_TTS_VOICE=alloy
TUTOR_PROFILE_FILE=profiles/tutors/primary-math-lower-grades.v1.json
```

保存后运行 `node mvp/server.mjs`。服务会自动读取 `.env`；操作系统中已设置的同名变量优先。

`OPENAI_BASE_URL` 可以换成其他兼容 OpenAI API 的服务地址；至少需要支持 `/chat/completions`。如果服务还支持 `/audio/transcriptions` 和 `/audio/speech`，就能使用AI语音输入和输出，否则语音输入会回退到浏览器识别，AI回答会回退到浏览器朗读。

`.env` 已被 Git 忽略。密钥只在本地服务端使用，不写进网页代码。没有密钥时仍可测试播放器、时间轴、暂停和演示对话流程。
