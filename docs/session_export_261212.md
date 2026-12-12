# Session 完整对话导出（2026-12-11 ~ 2026-12-12）

> Conversation ID: `b44f4fc7-4be0-4b00-acf0-7c7280700190`

> 说明：包含本 Session 全部用户输入与助手回复（已过滤底层工具调用中间日志）。

---

## Turn 1 · 用户（2026-12-11 17:34:22）

<USER_REQUEST>
看下 图谱抽取与编排算法重构交接_261211.md 这个文件，然后我们开始聊一聊把，具体的教研算法中关于只是如何组织的问题。
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T17:34:22+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 125
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>
<USER_SETTINGS_CHANGE>
The user changed setting `Model Selection` from None to Gemini 4 Neon (XHigh). No need to comment on this change if the user doesn't ask about it. If reporting what model you are, please use a human readable name instead of the exact string.
</USER_SETTINGS_CHANGE>

---

### 助手回复（2026-12-11 17:35:04）

我已经看完 [图谱抽取与编排算法重构交接_261211.md](file:///data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md)，也对照翻了一遍 [独立知识图谱与教研编排架构261209.md](file:///data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md)、协议定义（[graph-protocol.ts](file:///data/project-other/education_software/wt-ai-tutor/packages/contracts/src/graph-protocol.ts)、[planning-protocol.ts](file:///data/project-other/education_software/wt-ai-tutor/packages/contracts/src/planning-protocol.ts)）和当前的 [step1-llm.ts](file:///data/project-other/education_software/wt-ai-tutor/tools/content-pipeline/src/v6/step1-llm.ts) / [step2-llm.ts](file:///data/project-other/education_software/wt-ai-tutor/tools/content-pipeline/src/v6/step2-llm.ts) / [step3-llm.ts](file:///data/project-other/education_software/wt-ai-tutor/tools/content-pipeline/src/v6/step3-llm.ts)。

开场先顺便确认一个小事：**当前工作区那批已经跑通 336 项测试的多模态管道改造代码，你是想先 commit 留一个干净基线，还是等我们把算法规格聊透后再一起处理？**

---

回到你最核心的问题——**教研算法中“知识到底应该如何组织”**。

把交接文档里的 5 大硬伤串起来看，它们本质上指向同一个源头问题：**当前模型把“作品里出现过的一切语言现象”扁平地塞进了同一个 `concepts` / `themes` 池子里，既没有区分知识本身的结构形态，也没有区分教研上的显著性（主次层级）**。

我觉得要把“知识组织”彻底理顺，最关键的是对齐下面这 **4 个底层设计问题**：

### 1. 知识的“封闭骨架”和“开放血肉”是否应该用两套组织方式？
现在 6 个子型（`phonics` / `sight_word` / `lexeme` / `chunk` / `grammar` / `pragmatics`）在 L1 全是“自由生成 `prototype`”，结果出现两个极端：
- **体系性知识太散**：`phonics`（139 条跨系列连 0 条）、`grammar`（108 条连 4 条），本质上因为拼读规则、语法结构、交际功能、阅读策略在少儿英语里是**有限且有清晰进阶阶梯的“封闭骨架”**——让 LLM 每次看一部新作品自由造名字，再指望 L3 去归并，天生吃力不讨好。
- **反过来，实词与词块才是“开放血肉”**：它们无法穷举，适合自底向上抽取。

> **讨论点**：对于 `phonics`、`grammar`、`pragmatics`（类似现在的 `strategies`），是不是应该在受控标尺里直接给出一棵**细粒度标准能力/规则树**，L1 做“对齐挂载 + 记录本作品真实示范例句”，而不是自由造词？还是保留自由抽取但收紧规范命名？

### 2. 词汇与词块的颗粒度：如何同时避免“碎词爆炸”和“底色词淹没”？
交接单里有两个非常典型的反例：
- **同族裂片**：`peppa_s01e01` 把 `mud / muddy / puddle / jump / jump up and down / jump in muddy puddles` 拆成 7 条平权概念；
- **用途混杂**：视觉高频解码词（`sight_word`: `the / will / some`）、口语底色泛词（`make / look / come on / of course`）、强画面焦点词块（`muddy puddles / wear your boots`）混在一起，导致既污染横连，又让 `sight_word ↔ lexeme` 互相断链。

> **讨论点**：在教研组织上，词汇/词块要不要立两条铁律：
> 1. **教学单元优先，索引词根辅助**：动画/故事里以完整场景词块（`jump in muddy puddles`）作为**教学主节点**，词块下可挂核心组成实词（或只给索引），不把一个画面硬剁成 7 个孤立词条；
> 2. **三类词严格分流**：焦点实词/词块（进核心学习 + 跨系列串联）、解码高频词 `sight_word`（服务自然拼读/认读流，不参与剧情横连，但与 `lexeme` 共享词根索引）、口语底色词（不作主动抓手，由全书架 DF/IDF 自动压权）。

### 3. “作品级焦点” vs “背景暴露” vs “系列常驻设定”的三层隔离
现在很多噪音不是抽错了，而是**把不同层级的事实混在了同一层**：
- 佩奇每集都有妈妈和弟弟 → `family_friends` 是**系列常驻设定（Series-level）**，不是单集主线主题（Work-level）；
- 动画里顺嘴说一句 `is raining` → 它是**语境暴露（Incidental Exposure）**，不是这部作品的**教学示范焦点（Focus）**。

> **讨论点**：知识挂到作品上时，是不是需要把**“用于主动组织教学/串联的抓手（Focus）”**和**“仅用于被动反查的暴露记录（Exposure）”**切开？
> - 主题严格 `1 主（删掉则剧情不成立）+ 至多 1 次`；
> - 知识出现记录按显性层级分流：主动排课、横连钩子只认 **Focus 级**（如教材新授/操练，或动画里反复复现+强画面示范），背景暴露仅留在底层索引里，供孩子学到某词时按需反查“在哪集听过”。

### 4. 四类体裁的“知识组织主轴”是不是天生不同？
同样一份英语材料，教研上能发挥的价值完全不一样：
- **结构化教材（PU1）**：主轴是**显性知识树**（单元词族、语法前置链、Phonics 链、真题陷阱）；
- **分级读本（RAZ）**：主轴是**解码与阅读微技能螺旋**（Phonics + Sight Words + 1–2 个阅读策略 + 科普主题对比 / 隐形角色线）；
- **动画（Peppa）**：主轴是**黄金视听切片 × 强画面口语词块/活语用 + 经典梗**；
- **章节桥梁书（Fly Guy）**：主轴是**分章情节因果链 + 叙事动词/连接词块 + 跨册成长线**。

> **讨论点**：在底层 Schema 保持统一的前提下，我们在 L1/L2 里要不要彻底放弃“四体裁共用同一套抽取目标”，改为**按体裁定义各自的“主组织轴”和“不强抽清单”**？

---

这 4 个点里，你最想先从哪一块切入聊？或者你脑子里对“教研里知识怎么组织”已经有一个整体想法，可以先抛出来，我们顺着你的框架往深里推。

---

## Turn 2 · 用户（2026-12-11 20:58:30）

<USER_REQUEST>
先聊L1抽取的逻辑把.
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T20:58:30+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>

---

## Turn 3 · 用户（2026-12-11 21:01:46）

<USER_REQUEST>
你觉得L1的抽取逻辑应该是什么样的呢？ 你站在一个老师的角度来想想，比如为什么要引入佩奇进行听力训练，为什么要引入fly guy 桥梁书作为泛读。 其他两个他是又完整的指引的没什么好讨论的
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T21:01:46+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>

---

### 助手回复（2026-12-11 21:01:47）

太同意你这个切入点了。**PU1 和 RAZ 本身有完整官方教案**，它们的 L1 逻辑其实很直白——忠实吃进官方大纲、把我们以前程序瞎添的噪音（比如 `wordBank` 自动建新词、正则硬拆 `be_verb`）砍掉、再把 `phonics`/`grammar` 映射到同一套标准规范键以便跨系列对齐，基本就齐活了。

真正需要从第一性原理重新想透的，确实就是**没有官方大纲的《小猪佩奇》和《Fly Guy》**。

我完全跳出代码和数据表，站到一个带 6–8 岁孩子学英语的老师视角来想：**我为什么要把这两套材料放进课表？备课时我眼里到底看重什么、又绝不会干什么？**

---

### 一、站在老师角度：为什么要引入《小猪佩奇》做听力训练？

孩子在 PU1 里听到的都是播音腔、慢速、孤立单句；引入佩奇，核心目的就三件事：**在真实语速与情绪里磨耳朵（音→画直觉）、把整块活口语听熟说顺、让教材里的死词在真实对话里活过来。**

所以一个好老师看一集 5 分钟的佩奇，**绝不会**暂停 25 次拆出一堆单词卡，更**绝不会**因为台词飘过一句 `is raining` 就拉住孩子讲语法。老师备这一集课，真正在意、因此 L1 真正该抽出来的，只有 **4 样东西**：

1. **这一集“独有”的生活主场景（1 个主主题 + 一句话剧情线）**
   - 老师看的是：**“这一集讲了件什么事？”**（比如《Muddy Puddles》是“雨后穿靴子踩泥坑”，《Doctor Brown Bear》是“生病看医生”）。
   - 佩奇每集都有爸妈和乔治，那是世界观背景，不是这集的教学主题。判断标准就一句：**删掉它，这一集还成不成立？**

2. **3–5 个“音画强绑定”的黄金听力切片（3–8 秒，整集 L1 的核心主角！）**
   - 老师选听力片段的标准不是“字幕刚好凑够 5 秒”，而是**听辨价值**：
     - **盲听能唯一对上画面**：听到这句话，脑子里立刻浮现具体动作/物件/场景（适合做“听音辨画面”），而不是两个人站着干聊；
     - **完整话轮 + 真实听觉特征**：有问有答或一句完整指令，带真实英音连读、重音或情绪转折（比如爸爸嘴硬然后翻车的笑点，孩子一听就记住）；
     - **避开片头固定自我介绍**（前十几秒全剧重复，毫无听辨增量）。

3. **5–8 个与画面/切片焊死的“整块活表达”（核心词块 + 极少数焦点实词）**
   - 老师带孩子看《Muddy Puddles》，不会把 `mud / muddy / puddle / jump / jump up and down / jump in muddy puddles` 剁成 7 条孤立词卡；老师眼里孩子耳朵该抓牢的是**整块画面表达**：
     - `jump in muddy puddles`、`wear your boots`、`jump up and down`、核心物件 `boots / puddle`。
   - **老师会果断扔掉的两类噪音**：
     - 已被完整词块包住的碎片拆词（收了 `muddy puddles` 就别再拆 `mud` + `muddy`）；
     - 每集都当润滑剂的口语白噪音（`come on`、`of course`、`oh dear`、`very good`、`big`、`look`）——孩子听多了自然会，绝不值得当单集教学焦点，更不该拿来做跨系列串联钩子。

4. **0–2 个“真正在本集被反复示范的”活语用 / 活句式（宁缺毋滥！）**
   - 只有当一个交际功能或句式在**这集里反复出现 ≥2 次、或直接推动剧情冲突**时，老师才会顺嘴点破：
     - 比如《Muddy Puddles》里佩奇反复向大人请求出门：`Can we go out to play?`（征求许可语用）+ `You must wear your boots`；
     - 如果这一集只是顺嘴说过一次 `is raining` 或 `went`，**直接标 0 个语法，绝不硬贴！**

> **一句话总结佩奇的 L1 逻辑**：**以“场景 + 黄金听力切片”为主轴，而不是以“词表”为主轴。** L1 只沉淀这集最值钱的“听力切片 + 切片上的整块活表达 + 0–2 个真示范语用”；至于台词里顺带飘过的其他普通词，完整字幕原文就在库里，需要按词反查时走全文检索（FTS）就够了，不需要把 200 个词都污染成图谱概念。

---

### 二、站在老师角度：为什么要引入《Fly Guy》桥梁书做泛读？

孩子读 RAZ 是“带着拐杖练精读”（篇幅短、句式控死、目标明确练拼读/高频词/做题）；引入 Fly Guy，核心目的是帮孩子**跨过“从绘本到章节书”的第一道门槛**：体验阅读心流、记住跨章节的连贯剧情、看懂幽默反转、敢开口复述故事，并在大量好玩输入中自然攒下叙事语感。

所以一个好老师带孩子泛读 Fly Guy，**绝不会**把它当第二套教材抠语法（全天下英文故事书都是过去时，20 本全贴 `past_simple_narrative` 毫无意义！），也**绝不会**逼孩子默写生词表破坏阅读快感。老师备一本 Fly Guy，真正抓住的也是 **4 样东西**：

1. **本册核心事件主主题（1 主 + 0~1 次）+ 角色与笑点增量（为 L2 留纵线）**
   - **绝不能 20 本机械全贴 `bugs_creatures`**！老师眼里，每本 Fly Guy 都有独立的冒险主题（如 `#01` 参加宠物展 `pets_animals`、`Space` 是太空探索、学校日是 `school_classroom`）。
   - 同时记录“这本新出场了谁、Fly Guy 展露了什么新本事/闹了什么新笑话”，方便读下一本时老师一句话唤醒前情：“还记得上一本 Fly Guy 在宠物展拿奖吗？”

2. **按章（Ch1 / Ch2 / Ch3）的“轻互动泛读支架”（桥梁书 L1 的灵魂！）**
   - 桥梁书最容易掉链子的地方是“读到第 3 章忘了第 1 章”。
   - 所以老师在每章末尾只停 1 分钟，做两件事：
     - **抓主线与因果/图文笑点**：一个极轻的细节确认 + 一个因果/推理/预测问题。**这里 L1 必须看插画**——Fly Guy 大量笑点是“文字写得很淡定，插画画得鸡飞狗跳”（图文反差），只看纯文本根本抽不出真正的因果推理！
     - **口头复述脚手架（Retell Frame）**：给 2–3 个极简故事衔接提示（`First... Then... Finally...` / `Because...`），让孩子顺着说一遍这章发生了什么。

3. **把泛读词汇严格区分成两类，且总量克制（每册 6–10 个）**
   - 好老师带泛读时，心里把书里出现的词分得很清：
     - **A 类：高迁移“叙事骨架词块”（最值钱，值得跨册沉淀和串联）**——比如动作短语、生动叙事动词、情绪反应（`look for`, `fly away`, `came to the rescue`, `shook his head`, `couldn't believe`, `at last`）。学会它们，读下一本桥梁书和神奇树屋直接变顺；
     - **B 类：推动本册剧情的“核心扫障词”（看图秒懂即可，不强求默写）**——比如 `#01` 里的 `jar`, `swatter`, `judge`, `award`。不认识就看不懂笑点，但它们在插画里直接画出来了，伴读时老师指图一点即过；
   - **绝不抽的**：基础泛词（`went / said / then / big / good`）、以及常规过去时底色。

4. **真正突出体现的 1–2 个阅读思维策略（而不是每本硬塞 4 个）**
   - 现在规则版给 Fly Guy 20 本全写死了 `Retell + Sequence + Cause and effect + Analyze characters` 4 个平权策略。
   - 站在老师视角，每本其实有最突出的侧重：有的特别适合练 **预测/反转（`make_predictions`）**，有的特别适合练 **问题与解决（`problem_and_solution`）**，有的适合 **分析人物态度变化（`analyze_characters`）**。每本收紧到 **1–2 个最贴切的阅读策略**，伴学提问才不会千篇一律。

---

### 三、从老师视角反推：L1 的整体抽取原则可以一句话收口

如果把这四套材料放到同一个老师眼里看，**L1 的核心哲学其实是把“备课抓手（Pedagogical Handles）”和“原文底料（Raw Corpus）”彻底切开**：

- **PU1 / RAZ（有官方指引）**：以官方教案/大纲为真源，**去程序噪音 + 做规范键对齐（打通 `phonics`/`grammar`）+ 补主次主题/粗义项/精准题点归因**；
- **Peppa（听力）**：以**“单集独特场景 + 3–5 个音画强绑定黄金听力切片 + 5–8 个画面焊死活表达 + 0–2 个反复示范语用”**为核心产出，砍掉碎词、底色词、路过语法；
- **Fly Guy（泛读）**：以**“单册独立事件主题 + 看插画生成的分章因果/笑点问答与复述支架 + 6–10 个叙事词块/核心扫障词 + 1–2 个突出策略”**为核心产出，不抠语法、不拆生词表；
- **兜底机制**：原文台词、书页文本本来就在图谱/原材里，如果未来需要按任意普通词去翻“佩奇哪集提过 `apple`”，靠**原文全文检索（FTS）**按需召回即可，绝不为了“怕漏”就把 L1 知识概念表做成垃圾分词桶。

---

站在老师这个视角来看，你觉得我对**佩奇（听力）**和**Fly Guy（泛读）**的 L1 抓取重心，有没有偏掉的地方？或者在实际带孩子用这两套材料时，还有哪些**老师非常看重、但我上面漏掉的教学抓手**？

---

## Turn 4 · 用户（2026-12-11 21:54:23）

<USER_REQUEST>
嗯可以的。好的再来 聊L2，依然 站在老师角度，你觉得需要纵向串联的是什么（当然是以L1刚才聊的为基准）
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T21:54:23+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>

---

## Turn 5 · 用户（2026-12-11 22:00:26）

<USER_REQUEST>
继续啊
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T22:00:26+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>

---

## Turn 6 · 用户（2026-12-11 22:01:08）

<USER_REQUEST>
嗯可以的。好的再来 聊L2，依然 站在老师角度，你觉得需要纵向串联的是什么（当然是以L1刚才聊的为基准）
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T22:01:08+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>

---

## Turn 7 · 用户（2026-12-11 22:06:58）

<USER_REQUEST>
嗯可以的。好的再来 聊L2，依然 站在老师角度，你觉得需要纵向串联的是什么（当然是以L1刚才聊的为基准）
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T22:06:58+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>

---

### 助手回复（2026-12-11 22:06:58）

你这条关于 L2 的消息刚刚又重复发过来一次，可能是客户端或网络重发了。先跟你同步一下进度，免得你那边漏看消息：

1. **L2（单系列纵向串联）** 我在前面已经展开聊完了（按 4 套体裁分治：PU1 的真学科前置 `requires` / 规则例词网 / 跨单元易混多义、RAZ 的 Phonics 螺旋 / 解码易混对 / 隐藏角色小宇宙、Peppa 的活词块跨集耳朵复现 / 极克制真梗续集、Fly Guy 的角色成长线 / 跨册叙事词块 vs 单册扫障词）；
2. 顺着你刚才的“继续啊”，上一条我也已经把 **L3（轻快高精书架底座 + DF/IDF + `sight_word ↔ lexeme` 软打通 + 原文 FTS 兜底）** 以及 **模块 3 排课语境精排 / 模块 4 伴学止血与四条知识边消费** 全部展开聊完了。

你确认一下界面上是不是**没刷出我前两条回复**？
- 如果没看到，说一声，我马上把 L2 或 L3+下游消费的核心要点精简重发给你；
- 如果都看到了、大方向也没问题，我们就可以直接收口进入下一步：**确认极克制的契约微调 + 制定可量化抽检验收标准**（以及决定要不要先把当前工作区代码 commit 留基线），还是你想针对 L1/L2/L3 里的某一个具体细节再深抠一下？

---

## Turn 8 · 用户（2026-12-11 22:08:07）

<USER_REQUEST>
没看到你先说L2，L3先不要说，
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T22:08:07+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>

---

### 助手回复（2026-12-11 22:08:07）

收到，先把 L3 放一边，专门聊 **L2（单系列纵向串联）**，依然完全站在老师视角、承接我们刚才定好的 L1 基准。

---

### 先想清楚老师视角下 L2 的本质

只知道“第 1 集看完看第 2 集、第 1 单元学完学第 2 单元”（序号 `precedes`）的，是播放器；**好老师脑子里装着整套材料**，所以每次带孩子翻开新的一课/一集/一本时，老师清楚三件事：
1. **今天的新东西，跟孩子前面在这套材料里学过的哪一处能接上？**（以旧带新、滚雪球）
2. **如果孩子今天在这里卡壳，病根在前面哪一课？**（精准倒查）
3. **今天的新词/新用法，容易跟前面学过的哪个词混在一起？**（提前打预防针）

另外，因为 L1 是“蒙着眼睛一次只看 1 作品”抽出来的，L2 在串任何纵线之前，都要先做**第 0 步：系列内轻微漂移归并**（比如佩奇第 3 集抽了 `put on your boots`、第 19 集抽了 `put on boots`，Fly Guy 一本抽了 `flew away`、另一本抽了 `fly away`）。这一步一收干净，程序就能 100% 准确拉出每个表达在本系列里的**“首遇 → 二遇 → 三遇”真实复现时间线**。

在此基础上，**四套材料因为定位不同，老师在 L2 纵向串联的东西完全不一样：**

---

### 1. Power Up 1（体系教材）：纵轴是“查病根、滚雪球、防串戏”

1. **真正能“倒查病根”的学科前置链（`requires`）**
   - 教 U7 现在进行时（`She is playing tennis`），孩子卡壳写成 `She playing tennis`，老师脑子里立刻回溯：`be 动词搭配（U0/U1）` + `动词 -ing 变形` → `现在进行时陈述` → `进行时问答`。
   - **铁律**：单元目录先后走 `precedes`，**`requires` 只连客观学科必然前置**（前面没懂、后面必然卡壳的语法/拼读链），绝不把“U3 学动物 → U4 学食物”混成前置依赖。
2. **规则 ↔ 全册例词/搭配网（`combines_with`）**
   - 把整册 U0–U9 里所有符合同一条 Phonics 规则（如 `i_e`）的词、所有套进同一个句型的搭配（如 `play + 球类`），全部挂到这条规则下。
   - 老师到 U7 教 `i_e`（bike / kite）时，顺手把 U2 学过的 `five / nine / white` 拎出来一起拼读，这才是教材的滚雪球复习。
3. **跨单元易混对比（`confusable_with`）+ 一词多义（`polysemy_link`）**
   - 孩子学第 1 个词时不会混，**学到后面单元出现“长相近 / 意思近 / 同词变义”的第 2 个词时才开始串戏**：
     - U3 农场动物 `chicken` → U4 食物 `chicken`（`polysemy_link`，老师顺势点破“上次在农场咯咯叫，今天在盘子里了”）；
     - `bath ↔ bathroom`、`bed ↔ bedroom`、`have got ↔ has got`、`can[能力] ↔ can[许可]`、`in front of ↔ behind`（`confusable_with`，防错提醒 + 辨析题弹药）。
4. **极克制的农场故事衔接**
   - 只在 Friendly Farm 漫画确实有前后事件承接时连极简一句前情，绝不把毫不相干的两个单元硬贴成连续剧。

---

### 2. RAZ-F（77 本分级精读）：纵轴是“解码螺旋、易混认读、隐藏角色小宇宙、科普对比”

RAZ-F 的 77 本书彼此大多独立，但老师眼里藏着 4 条极高价值的纵线（以前 L2 几乎全漏了）：

1. **Phonics 复现螺旋 + 例词网（`combines_with`）**
   - 77 本书围绕一套拼读技能螺旋复现（如多本练 `digraph sh/ch`、多本练 `long vowel CVCe`、多本练 `consonant blends`）。一旦 L1 把 Phonics 规范化，L2 自动串出“哪几本 RAZ 在反复练同一个音素 + 覆盖了哪些例词”，孩子拼读哪块弱，老师能顺藤摸瓜。
2. **面向阅读解码的易混词对（`confusable_with`）**
   - RAZ 是认读解码主战场，孩子最常读串行的是**形近视觉词和拼读最小对**（比如 `where / were / here / there`、`saw / was`、`then / than / when`、`from / for`、`cap / cape`、`hop / hope`）。L2 专门把这批解码易混对挖出来，比随便硬凑 6 对词有用得多。
3. **隐藏在 77 本里的“角色小系列”（真 `continues_story`）**
   - RAZ-F 里藏着小怪兽家族（Jupe / Zog / Bonk / Lurk / Uzzle）等常驻主角小宇宙。老师只把这些**真同角色系列**用 `continues_story` 串起来，绝不乱连无关科普书。孩子刷到下一本小怪兽书时，伴学一句“上次小怪兽闹了什么笑话还记得吗”，代入感拉满。
4. **阅读策略螺旋 & 科普主题对比群**
   - 77 本里反复练的阅读策略（如多本练 `Compare & Contrast`、`Cause & Effect`）和同主主题的科普群（如动物过冬/迁徙、天气、科学发现），依靠 L1 精准的 `strategyIds` 和 `primaryThemeId` 自然形成纵向前后对比链（确定性派生，不造冗余边）。

---

### 3. 小猪佩奇 S1–S2（104 集听力）：纵轴是“活词块耳朵复现 + 极少数真续集/名梗”，绝不硬造连续剧

1. **高价值活词块的“跨集耳朵自复现”（最核心听力纵线）**
   - 孩子靠佩奇听出语感，本质是同一个高价值活表达（比如 `look for`、`put on your ...`、`watch out`、`it's my turn`、`ready or not`）在第 1 集、第 14 集、第 33 集的不同生活场景里一次次撞进耳朵。
   - 经过 L1 去白噪音 + L2 同义归并，程序自然拉出每个活表达的复现时间线——孩子再次听到时，老师一句“以前找恐龙先生那集也听过 `look for` 哦”，耳朵立刻接通。
2. **极度克制的 `continues_story`（砍掉假续集！）**
   - 佩奇 85% 以上都是独立单元剧，以前 S1 52 集首尾硬连 51 条纯属噪音。
   - 老师眼里全 104 集里真正值得连 `continues_story` 的，只有**十几条珍贵连接**：
     - **真续集 / 明确前后事件呼应**（新角色如 Polly Parrot 初登场→再出场；修船/买鞋等明确呼应）；
     - **标志性角色名梗（Running Gag）**（比如 George 对 Mr. Dinosaur 的执念、Daddy Pig 自称专家翻车——只在两集都以此为核心桥段时才连，带一句俏皮前情梗）。
3. **同生活场景主主题呼应**（由 L1 精准 `primaryThemeId` 自然派生，如雨天/看医生/游乐场/生日）。
4. **坚决 `requires = 0`**：自然听力浸泡没有语法前置树，绝不强造。

---

### 4. Fly Guy（#01–#20 桥梁书泛读）：纵轴是“故事成长粘性 + 区分高频叙事词块与单册扫障词”

1. **真实的故事宇宙与角色成长线（`continues_story` —— Fly Guy 的灵魂！）**
   - 跟佩奇不同，Fly Guy 是孩子真正当成“连载追更”的桥梁书：`#01` 建立收养关系和“最聪明宠物”设定，后面陆续登场 Fly Girl、Liz、宠物展回归、太空/博物馆/超级英雄新身份。
   - L2 不做机械 `i → i+1` 敷衍连线，而是勾出**起源锚点 + 角色回归/事件呼应 + 每本极简前情衔接**，保住孩子“读完一本迫不及待开下一本”的心流。
2. **跨册复现自动分层：区分“高频叙事骨架词块” vs “单册扫障词”**
   - 这点在泛读教研上特别值钱！L2 把 20 册里 L1 抽出的词块一汇总，立刻自动分清两类词：
     - **在 ≥2–3 册反复出现的生动叙事词块**（如 `look for`、`fly away`、`came to the rescue`、`shook his head`、`at last`）——这是孩子读完 Fly Guy 真正沉淀下来、帮他读顺下一套桥梁书的**高迁移语感资产**；
     - **只在单册出现 1 次的情节扫障词**（如某册的 `swatter`、`astronaut`）——看图懂笑点即可，**绝不逼孩子死背或高频复测**！
3. **经典反转套路/策略的跨册呼应**（如 Fly Guy 招牌的“遭嫌弃 → 出危机 → 误打误撞立大功 → 全场惊叹”结构，方便老师在第 5、10 本带孩子做故事套路对比）。
4. **同样坚决 `requires = 0`**：泛读不强造语法依赖树。

---

### 顺带在算法执行上也彻底治好了“850 概念一锅端”的老毛病

按这 4 套体裁分治后，L2 建图不再把整个系列 850 个概念一口气塞进单次 Prompt 让 LLM 敷衍漏连，而是按体裁拆成 **2–3 个极聚焦的小步骤**：
- **步 1（系列内同义归并）**：只把相似原型/同桶候选喂给 LLM 合并轻微漂移；
- **步 2（真故事延续 `continues_story`）**：只喂作品标题 + 一句话梗概 + 角色/新梗（几 KB），模型一眼看穿真假续集，不再瞎连；
- **步 3（按体裁聚焦挖知识边）**：PU1 只把几十条语法/Phonics 骨架拿出来挖 `requires`，再按同桶/同词族分批挖 `confusable_with` / `combines_with`；RAZ 专攻解码形近易混对 + Phonics 挂词；Peppa 和 Fly Guy 直接跳过语法树，把算力全留给词块归并与真故事/梗呼应。

---

站在老师带完一整套材料的视角，你觉得这 4 套各自的 **L2 纵向串联重点** 抓得对不对味？有没有哪一套你觉得还要加减什么？你拍板 L2 后我们再接着聊 L3。

---

## Turn 9 · 用户（2026-12-11 22:16:22）

<USER_REQUEST>
我觉得在纵向上有一点需要有一点重点的（其实后面L3横向的也是），那就是 语法（以pu的为主，raz中也有一些），常见词（RAZ因为设计了就是滚动的，所以它能很好的进行词汇学习，天然是纵向的），另外就是PU的单词是比较少 的，但是是必须掌握的，raz的单词尤其是高频常见词主要就是靠他来学习了。 其他两个我还没想好该如何纵向练习，比如佩奇是生活常用语，或者是听力的技巧，比如连读什么的，这个才是重点 ，我指的是纵向，，fly guy是你说的故事情节（训练小朋友的长篇能力？）
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T22:16:22+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>

---

### 助手回复（2026-12-11 22:16:22）

你刚才这一段把整套英语学习的**底层教研分工**彻底点透了——尤其是你抓住了我前面差点漏掉的两个极关键的重心：

1. **PU1 vs RAZ 的词汇分工太准了**：
   - **PU1 是“语法主骨架 + 词少但必精（听/说/读/拼全过关）”**。以前我们代码把练习题 `wordBank` 里的杂碎词也塞进 PU1 概念表（膨到 850+ 个），反而把 PU1“词少但必精”的清晰感淹没了；
   - **RAZ 才是“高频常见词 + 高频实词的天然滚动习得引擎”**（同时辅带非常扎实的 `Grammar & Mechanics` 语法力学和 Phonics 解码）。我前面差点把 RAZ 的高频常见词窄化成了“只管认读解码”，你一把拉回来非常关键——**孩子扩大词汇量、把高频常见词滚熟，主力靠的就是 RAZ 的纵向滚动！**

2. **顺着你的思路，我把你还没完全定型的那两块——“佩奇的纵向”和“Fly Guy 的纵向”——从老师角度帮你彻底想实：**

---

### 一、小猪佩奇的“纵向”到底练什么？—— 你说对了，就是【生活常用语】+【真实听力技巧】

如果说 RAZ 在纵向滚动沉淀“书面常见词”，那佩奇在纵向上就是完全对称的另一半：**滚动沉淀“生活常用语”，并打通“真实听力微技能”**。

1. **纵轴 A：生活常用语与交际反应（跨场景泛化，从听懂到脱口而出）**
   - 教材教书面标准句，佩奇教英国孩子每天挂在嘴边的真实生活表达：
     - **日常动作短语**：`put on ...`、`take off ...`、`look for ...`、`tidy up`、`fall over`、`jump up and down`
     - **商量/提醒/轮流/情绪反应**：`Can I have a go?`、`Watch out!`、`Wait a minute!`、`It's my turn!`、`Don't worry!`、`What a mess!`、`That's not fair!`
   - **为什么这是纵向练习？** 第 1 次在《泥坑》听到 `put on your boots`，孩子只绑定了靴子；后来在《下雪》听到 `put on your scarf`，在《游泳》听到 `put on your swimsuit`——**跨集在不同生活场景下滚动 3–5 次，孩子才能真正把“生活常用语”泛化成脱口而出的口语本能！**

2. **纵轴 B：真实听力微技能（你点到的连读、弱读、语调、抗干扰！）**
   - 很多小孩教材慢速听力全对，一听原版动画就懵，卡的正是 **4 个真实听力技巧**：
     - **连读与弱读**：如 `put it on` 连成 `pu-ti-ton`、`jump up and down` 辅元连读、`what are you doing` 弱读、`lots of`、`want to`；
     - **肯否定重音辨听**：英音里 `can` 极轻弱读 `/kən/` vs `can't` 重读长音 `/kɑːnt/`，孩子最容易听反；
     - **语调与情绪隐含义**：疑问升调、催促/撒娇/爸爸嘴硬翻车的语气反差；
     - **语速与多角色对话坡度**：104 集里有的语速慢、动作单一，有的多角色抢话、信息密。
   - **回扣到 L1 和 L2 怎么落地**：
     - **L1 选 3–5 个黄金听力切片时**，顺手让 LLM 标出每个切片最值得练的 **1 个听力特征标签 + 一句话听辨点**（比如 `"连读：jump up and down"`、`"英音重音：can't 的否定听辨"`）；
     - **L2 在 104 集纵向视角上**：按这些听力技巧标签和生活常用语，把切片串成**可复现的耳朵训练线**（外加极克制的十几条真续集/名梗呼应）。这样以后伴学或复习放 5 秒切片时，老师就能真正点拨孩子：“注意听这句，爸爸把 `put it on` 连一块读了，再听一遍！”

---

### 二、Fly Guy 的“纵向”到底练什么？—— 对，核心就是【长篇叙事阅读能力】

孩子从 RAZ（一页 1–2 句、几分钟读完）跨向真正章节书，中间差的就是**“长篇阅读能力”**。Fly Guy 20 本书在纵向上练的不是背单词、不是抠语法，而是 **3 项可逐册进阶的长篇阅读基本功**：

1. **跨页/跨章的情节工作记忆与“三幕结构感”**
   - 绘本看一页忘一页没关系；章节书第 1 章埋的伏笔，要撑到第 3 章才反转闭环。
   - 20 本书在纵向上其实可以带着孩子爬一个很自然的阶梯：
     - **前几本**：练**单章顺序复述**（`First → Next → Then`，讲清这一章发生了什么）；
     - **中间册**：练**跨章因果与预测**（第 3 章为什么会这样？呼应了第 1 章什么伏笔？读完第 1 章猜第 2 章）；
     - **后半程**：练**整本书口头概括 + 对比不同册的故事套路**（发现 Fly Guy 招牌的“被嫌弃 → 出危机 → 误打误撞立大功 → 全场惊叹”结构）。
2. **泛读心流与“猜词耐力”**
   - L2 把 20 册的叙事表达汇总后，自然分成两层：
     - **跨多册滚动复现的叙事骨架词块**（如 `look for`、`fly away`、`shook his head`、`came to the rescue`、`at last`）——这是帮孩子读顺下一套章节书（比如《神奇树屋》）的流利度资产；
     - **单册一次性情节词**（如某本里的 `swatter`、`trophy`）——只用来练“看插画+上下文猜词不卡壳”，绝不打断心流去死背！
3. **20 册连续世界观与人物成长粘性（`continues_story`）**
   - 角色（Buzz、Fly Guy、Fly Girl、Liz、爸妈）和宠物展等设定跨册回归，既保住孩子的追更上瘾感，也让孩子越往后越能读懂**字面没直说、藏在图文反差里的人物心理反转**。

---

### 三、把四套材料的“纵向能力分工”排成一张总表，一下就全通透了

| 材料 | 纵向主打能力（它不可替代的纵轴） | L2 纵向核心串联对象 |
|---|---|---|
| **Power Up 1**<br>(体系教材) | **语法主骨架 + 少量但必精的核心词** | ① 客观语法前置链 `requires`（查病根）<br>② 精炼必会核心词/句型滚雪球 + `combines_with` 规则挂词<br>③ 跨单元易混 `confusable_with` + 一词多义 `polysemy_link` |
| **RAZ-F**<br>(分级精读) | **高频常见词与阅读词汇滚动习得 + 辅线语法力学 + 拼读解码** | ① **高频常见词 & 高频实词的跨本滚动复现线**（词汇量主战场）<br>② Phonics 拼读螺旋 + 解码形近易混词对（`where/were`, `saw/was`）<br>③ 辅线语法/句法力学（`Grammar & Mechanics`）螺旋<br>④ 隐藏角色小系列 + 科普主题/策略对比 |
| **小猪佩奇 S1–S2**<br>(真实动画听力) | **生活常用语滚动习得 + 真实听力微技能** | ① **生活常用语/交际词块跨集跨场景泛化线**<br>② **听力微技能切片纵线**（连读弱读、重音辨听、语调、语速坡度）<br>③ 极克制的真续集/标志性名梗 `continues_story` |
| **Fly Guy #01–#20**<br>(桥梁书泛读) | **长篇叙事阅读能力（跨向章节书）** | ① **20 册连续故事宇宙与角色成长线 `continues_story`**<br>② **长篇理解纵阶**（单章复述 → 跨章因果预测 → 整书概括与套路对比）<br>③ **跨册叙事词块复现线**（自动区别于仅看图猜词的单册扫障词） |

---

这一步把 **PU1（语法骨架+精词）、RAZ（常见词滚动+辅线语法+拼读）、佩奇（生活常用语+听力技巧）、Fly Guy（长篇叙事能力）** 四根纵柱彻底立稳了，彼此不打架、各扛一块真能力。

你看看这四根纵柱（特别是佩奇的“生活常用语 + 听力微技能”和 Fly Guy 的“长篇叙事三步阶梯”）是不是正好对上你心里的感觉？如果 L1 + L2 这两层我们对齐了，我就接着只聊 **L3（横向串联）**！

---

## Turn 10 · 用户（2026-12-11 23:06:49）

<USER_REQUEST>
好的，现在聊L3
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T23:06:49+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>

---

### 助手回复（2026-12-11 23:06:49）

好，现在专门聊 **L3（跨系列横向串联）**，依然站在老师视角，紧扣你刚才定下来的四根纵柱（**PU1 语法骨架+精词、RAZ 常见词滚动+辅线语法+拼读、佩奇生活常用语+听力技巧、Fly Guy 长篇叙事**）。

---

### 先想清楚老师视角下 L3 的本质：横向串联不是“凑巧出现同一个词”，而是【多维度立体印证】

一个好老师同时用 4 套材料教同一个孩子，**绝不会**因为“PU1 和佩奇里都出现过 `make` 或 `the`”就把它们硬扯到一起。老师真正想要跨系列打通的，是让孩子在**不同维度反复撞见同一个核心点，把“纸上死记”变成“立体活掌握”**：

- **语法**：在 PU1 系统学规则 → 在 RAZ 的 `Grammar & Mechanics` 里顺手巩固 → 在佩奇极少数强示范片段里听见真人脱口而出；
- **词汇**：在 PU1 精学必会核心词 / 在 RAZ 滚动认熟高频常见词 → 在佩奇的黄金切片里听出真实英音连读 → 在 Fly Guy 的逗乐情节里自然读懂；
- **拼读**：在 PU1 学一条 Phonics 规则 → 立刻能对应到 RAZ-F 里同样练这条规则的那几本拼读读本；
- **生活场景**：在 PU1 学一个生活单元主题 → 精准对应到同生活场景的佩奇单集和 RAZ 科普书。

---

### 具体到 L3，必须打通的 5 条高价值横桥（彻底治好以前的“两头失灵”）

#### 1. 语法与语用横桥（你刚才专门点出来的横向重点！）
- 以前全书架 108 条语法跨系列只连了 **4 条**，核心原因是 PU1、RAZ、佩奇各写各的英文长名字。
- 现在我们在 L1 把 **PU1 的主线语法、RAZ 教案里的辅线语法（`Grammar & Mechanics`）、佩奇极少数反复示范的活语用** 都对齐到同一套受控规范原型表，到了 L3 **天然无缝合流**！
- 老师立刻能一眼看穿：PU1 U7 教的现在进行时 / U9 教的 `can` 许可，在 RAZ 哪几本里有语法呼应、在佩奇哪集有最地道的活对话示范。

#### 2. Phonics 拼读横桥（PU1 ↔ RAZ-F，以前是 0 连接，白白浪费！）
- 同理，一旦 L1 把 PU1 和 RAZ 的拼读规则映射到同一套标准音素/拼读规范键（如 `long_i_magic_e`、`digraph_sh`、`blend_st`），L3 零成本打通。
- 孩子在 PU1 学完 `i_e` 规则，L3 直接连通 RAZ-F 里同规则的读本和例词网。

#### 3. 词汇与词块横桥（重点解决三件事：RAZ 常见词软打通 + 无桶词块合并 + 跨系列多义保护）
- **① 彻底治好 `sight_word ↔ lexeme` 跨子型断链（以前 113 个全为 0）**：
  - RAZ 里的 `highFrequencyWords`（常见词）在老师眼里分两拨：
    - **纯功能虚词**（`the / and / a / in / to / is / they`）：在 RAZ 内部纵向上非常重要（天天练认读），但 **L3 明确禁止拿来做跨系列剧情/钩子推荐**（绝不能说“佩奇这集也有 `the`”）；
    - **高频实词/核心动词/形容词/数词**（`jump / play / find / blue / four / under / eat / fly`）：在 RAZ 里是常见词，在 PU1/佩奇/Fly Guy 里是核心实词！**L3 通过词根软桥（`same_lemma`）把它们打通**——系统立刻知道“孩子在 RAZ 早就滚熟了 `jump / under`，在 PU1 或佩奇里重逢时正好接上线”！
- **② 补齐无桶生活/动作词块的轻量合并 + 英美同义归并**：
  - 实词层：英美拼写与称谓自动归一（`bike ↔ bicycle`、`football ↔ soccer`、`mum ↔ mummy ↔ mom`、`colour ↔ color`）；
  - 词块层：以前 L3 只合并挂了语法桶的 43 个词块，漏掉了 700 多个生活/叙事词块。L1 压纯、L2 去重后，L3 按**共享核心实词/动词**分小簇，让轻量 LLM 只归并极少数真等价表达（如 `ride a bike ↔ ride a bicycle`、`watch TV ↔ watch television`），不乱合并近义词。
- **③ 严守多义红线 + 自动生成跨系列 `polysemy_link`**：
  - 绝不把 PU1 农场的动物 `chicken` 和佩奇饭桌的食物 `chicken` 合并，也绝不把 Fly Guy 里的昆虫 `fly` 和 PU1/RAZ 里的动词 `fly` 合并；
  - 反而由 L3 程序自动扫描同原型不同粗义项，**零 LLM 成本自动产出跨系列 `polysemy_link`**——专门用来提醒老师给孩子做“旧词新义”点破！

#### 4. 主次主题分轨索引（告别 143 部大水漫灌）
- L3 分别按 **`primaryThemeId`（主主题强共振）** 和 **`secondaryThemeIds`（次主题弱参考）** 建跨系列主题索引。
- 平时跨系列找同生活场景作品，**优先只认主主题对主主题**（比如 PU1 农场单元 ↔ 佩奇逛农场集 ↔ RAZ 农场科普书），信噪比瞬间拉满。

#### 5. 给书架配一把老师直觉里的“稀缺度标尺（DF / IDF）”+ 投影全局知识边
- **稀缺度标尺（DF / IDF）**：程序统计每个概念在全书架多少部作品里作为焦点出现。
  - 像 `puddle`、`piano`、`scarecrow`、`astronaut`、`digraph_sh` 这种**只在少数几部作品里当焦点的高稀缺词**，跨系列重逢时记忆锚点极强，是顶级横向钩子；
  - 像 `happy`、`big`、`play` 这种高频泛词，稀缺度自动压底，绝不抢戏。
- **投影 L2 知识拓扑边**：把 PU1 和 RAZ 的 `requires / combines_with / confusable_with / polysemy_link` 经别名表投影到全局概念空间（若不同教材出现 `requires` 环路则自动降级记录审阅，不中断构建）。

---

### L3 最重要的一条克制边界：“离线建高精地图，绝不离线焊死配对”

这一点必须卡死：
- **L3 是客观、只读、轻快的书架总索引**——它只回答“书架上哪些东西本质相通、谁稀缺谁泛滥、哪两个词易混/多义”；
- **L3 绝不写死“PU1 U7 必须绑定佩奇哪一集”**，也不为了凑横向去动摇任何一套系列的纵向顺推书序；
- 至于某天孩子临时问一个没进焦点的普通词（比如“佩奇哪集提过 `umbrella`？”），直接走**原文/字幕全文索引（FTS）**被动反查兜底，不污染图谱概念表。

---

你看，站在老师视角把 **L3** 收成这 **5 条横桥 + 1 条克制边界**，跟你刚才强调的“语法横桥 + 常见词/核心词打通 + 不被泛词噪音淹没”是不是严丝合缝？

你看看 L3 这块还有没有要补充或调整的——如果 L3 也拍板了，我们最后再聊 **下游（模块 3 排课 & 模块 4 伴学）怎么真正消费 L1/L2/L3 和那 4 种知识边**！

---

## Turn 11 · 用户（2026-12-11 23:13:16）

<USER_REQUEST>
@[Quote] 稍微有点问题，就是这里虚词你说的对的，但是你这里的高频词有点太简单了，像是under 这种介词倒还好需要经常练习，但是blue， play这种也太简单了吧，没啥好练习的，所以 这里如何取舍呢
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T23:13:16+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)

The user has mentioned some items in the form @[ITEM]. Here is extra information about the items that were mentioned by the user, in the order that they appear:

@[Quote] is a [Text Block]:
纯功能虚词（the / and / a / in / to / is / they）：在 RAZ 内部纵向上非常重要（天天练认读），但 L3 明确禁止拿来做跨系列剧情/钩子推荐（绝不能说“佩奇这集也有 the”）；
高频实词/核心动词/形容词/数词（jump / play / find / blue / four / under / eat / fly）：在 RAZ 里是常见词，在 PU1/佩奇/Fly Guy 里是核心实词！L3 通过词根软桥（same_lemma）把它们打通——系统立刻知道“孩子在 RAZ 早就滚熟了 jump / under，在 PU1 或佩奇里重逢时正好接上线”！
</ADDITIONAL_METADATA>

---

### 助手回复（2026-12-11 23:13:16）

你抓得特别准！刚才我举 `blue / play` 那个例子确实没举好——对学到 PU1 / RAZ-F 的孩子来说，`blue`、`play`、`four` 早就像呼吸一样熟了，如果系统还傻傻地跳出来说“诶，佩奇里也有 `play` 哦，咱们练一下 `play`”，老师和孩子都会觉得这系统很笨；而 `under`（方位介词）、`before / after`、`because`、`between`、`always`、`where / were` 这类词，确实需要跨场景反复练。

怎么把这种“老师一眼就知道哪个该练、哪个不该练”的直觉变成干净的算法规则？其实靠 **一个核心区分 + 三层筛子** 就能彻底定死，完全不用人肉去写死几百个词的名单：

---

### 先立一个核心区分：**“图谱底层打通词根” ≠ “教学上拿它来做横向练习”**

为什么哪怕像 `blue / play` 这种简单词，L3 底层也建议留一条 **`same_lemma` 软桥**（连起 RAZ 的 `sight_word` 和 PU1 的 `lexeme`）？
**恰恰是为了“帮系统闭嘴”！**
- 如果底层不打通，孩子在 RAZ 里早就把 `blue` 滚读了 20 遍，学情库只记在 `sight_word:blue` 上，等到 PU1 出现 `lexeme:blue` 时，系统以为这是个“从未掌握的新词”，反而瞎推送练习；
- 底层一打通，系统就知道“这俩是同一个词，孩子早就熟透了”，**直接静音跳过**！

---

### 真正决定“值不值得拿出来做横向串联/练习”的三层筛子

#### 第 1 层筛：语言本身有没有“认知摩擦”（天然把 `under` 和 `blue/play` 分开）
站在英语教研视角，常见词天然分成三档：
1. **纯功能虚词**（`the / a / and / is / to / it / in`）：只走 RAZ 纵向认读，**L3 直接标记不参与横向串联**；
2. **高认知摩擦词（横向联动 VIP！）**：就是你点到的 **`under` 这一类**——包括**空间方位介词**（`under / behind / between / next to / through`）、**时间/因果/逻辑连接词**（`before / after / because / until`）、**情态/频度/抽象副词**（`always / never / sometimes / could / enough`）、以及**有 `confusable_with`（易混）或 `polysemy_link`（多义）或 `trap`（真题陷阱）的词**（`where / were`、`their / there`、`chicken`、`can`）。它们靠指一张图片讲不清，必须在多个生活场景里反复撞见才能内化，**横向串联权重给最高**！
3. **低摩擦透明基础实词**（`blue / red / play / four / dog / big`）：词义单一、无陷阱、全书架高频（低 IDF）——
   - **单字本身绝不主动抓来做横向练习**；
   - 只有两种情况例外：① 它进入了**有结构价值的搭配词块**（比如单独的 `play` 不练，但 `play football` vs `play the piano` 值得练！）；② 它恰好是**本周主线教材的新授目标**（比如一个零基础娃本周正在学 PU1 U0 颜色，那 `blue` 本周才短暂有价值）。

#### 第 2 层筛：L1 源头干净 + L3 稀缺度（DF / IDF）自动压权
- 按我们刚才定的 L1 原则，佩奇和 Fly Guy 压根**不会把孤立的 `play`、`blue` 抽成焦点词**（抽的是具体画面词块或核心情节词），源头上就不会到处撞车；
- 再叠加上 L3 的全书架稀缺度标尺（IDF）：像 `blue / play / big` 这种到处出现的泛词，分值天然被压到地板；而稀缺具体词（`puddle / piano / scarecrow`）和高摩擦关系词（`under / behind / because`）自然浮到顶部。

#### 第 3 层筛：学情动态门控（模块 2 `learner.sqlite` 一票否决！）
这是最贴近真人老师的终极闸门——排课和伴学挑每节课那宝贵的 2–3 个横向钩子时，先看孩子档案：
- **凡是孩子已经 `mastered` 且没到遗忘期的词（比如早就会的 `blue / play`），一票否决，绝不排进横向练习，也不占伴学钩子名额！**
- 只有 **“本周新授 + 正在学习（`learning`）+ 不稳（`unstable`）+ 有错因（`misconception`）+ 遗忘到期（`review_due`）”** 这五类活状态里的词，才有资格触发横向联动！

---

你看这样一收口，是不是就既不死板、又特别符合真实教学直觉？
- 孩子还小不会 `blue` 时（PU1 U0 新授），系统能配合；
- 孩子一旦滚熟 `blue / play`，L3 词根打通 + 学情门控 + 认知摩擦分级三重保险，系统**绝对不会拿这种弱智词来烦孩子**，把宝贵的横向联动名额全留给 `under / behind / because`、易混词、多义词、搭配词块（`play the piano`）、Phonics 规则和语法骨架！

这个取舍逻辑你看行不行？如果 L3 这块也彻底捋顺了，我们就接着聊最后一环：**下游模块 3（排课编排）和模块 4（伴学老师）怎么真正把 L1/L2/L3 用活**！

---

## Turn 12 · 用户（2026-12-11 23:19:43）

<USER_REQUEST>
好的l3可以了，瞎子说下下游模块3
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T23:19:43+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>

---

### 助手回复（2026-12-11 23:19:43）

好，现在专门聊 **模块 3（独立教研编排引擎 / 周排课 `PlanSolver`）**。

其实你回看交接单里模块 3 现在的毛病，就一句话：**硬骨架（顺推、时长预算、跨 24h 复测、`external_completed`）搭好了，但“教研脑子”还是空的**——4 条知识边一行没用、439 对垃圾 hook 照单全收、给 LLM 做精排只传了裸 ID 让模型盲猜、课次目标和任务卡全是机械模板。

记住我们架构的一个大优势：**周排课是低频异步备课，完全允许程序硬计算 + LLM 深度思考跑几十秒到几分钟！** 站到一位特级教研老师周日晚上给孩子排下周课表的视角，模块 3 应该严格按下面 **4 步** 干活：

---

### 第 1 步：纵向立骨（程序确定性算死，绝不乱序）
这一步延续现有硬骨架，稳住我们刚才定好的四根纵柱：
- **PU1**：按单元原子序（新授 → AB 练习 → 反馈 → 单测）推进；线下上过课标了 `external_completed` 的，自动跳过新授视频，但完整保留练习和单测；
- **RAZ-F**：按书序顺推，自然滚动高频常见词与 Phonics，读完解锁 Quiz；
- **佩奇**：按集序顺推看新集磨耳朵；
- **Fly Guy**：按章（Ch1 → Ch2 → Ch3）分天顺推，每章紧跟轻互动因果问答与复述支架。
- 严格守住平日/周末时长预算、优先结转上周未完、以及“先读后测 / 异题复测间隔 ≥24h”。

---

### 第 2 步：学情体检 + 4 条知识边真正上岗！（从“排时间表”变成“会看病的老师”）

纵向骨架一出，排课器手里同时握着两份东西：**本周要学的内容** + **孩子私有档案（`learner.sqlite`：掌握度 `mastered/learning/unstable/review_due`、活跃错因 `misconception`、已看旧池 `ExposedWorkPool`）**。

这时，排课器正式消费 L2/L3 的 **4 条知识边**（并且严格执行我们刚才定的**学情门控：已 `mastered` 且未到期的直接静音，绝不瞎折腾**）：

1. **`requires`（查病根 → 拉出前置补漏焦点）**
   - 看本周主线新授点 & 孩子活跃错因点（比如本周教 `现在进行时`，或孩子在 `There are` 上反复错）；
   - 沿 `requires` 往回查 **1 跳**（如 `be 动词`、`名词单复数`）；
   - 查孩子档案：如果前置点早 `mastered`，跳过；如果前置点本身处于 `unstable / review_due / misconception`，**自动拉入本周前置热身目标 + 优先在题池里配 1–2 道补漏题**！
2. **`confusable_with`（防串戏 → 生成易混辨析提醒 + 题池加权）**
   - 看本周在学/不稳的词或结构（如 `under`、`where`、`bathroom`、`can_permission`）；
   - 沿 `confusable_with` 查易混兄弟，**只保留“孩子已经学过或本周同时在学”的那一对**（没学过的不提，免得提前搅糊涂）；
   - 生成教案里的易混对比提醒（比如“今天练 `bathroom`，顺手对比前面学过的 `bath`”），并给题池里涉及这对易混词的辨析题加权。
3. **`polysemy_link`（点多义 → 生成“旧词新义”高光提醒）**
   - 看本周遇到多义词的新义项（比如食物 `chicken`、昆虫 `fly`），查孩子档案里是不是**已经接触过它的另一个义项**（农场小鸡 `chicken`、动词 `fly`）；
   - 只要命中，自动打入高光提醒：“孩子之前在 PU1 农场学过 `chicken` 是小鸡，今天在餐桌场景变鸡肉了，顺势点破效果极好！”
4. **`combines_with`（滚雪球 → 拉出跨系列熟词例词表）**
   - 当本周 PU1 或 RAZ 教一条 Phonics 规则（如 `long_i_magic_e`）或句型规则（`play + 球类` vs `play the + 乐器`），沿 `combines_with` 跨系列拉出 **3–5 个孩子接触过的熟词实例**，打包进课前拼读/口语热身卡片，带着孩子举一反三！

---

### 第 3 步：横向借力漏斗 —— “多路粗召回 → 带完整语境的 LLM 教研精排”

这一步彻底根治原来的“439 对垃圾 hook”和“只传裸 ID 让 LLM 盲猜”：

#### 阶段 3A：确定性多路粗召回（每课只出 Top 10–15 干净候选）
先立死 **两条硬红线**：
- **红线 1（记忆边界）**：横向召唤的复习切片和伴学钩子，**100% 只能来自 `ExposedWorkPool`（孩子真看过/读过的旧材料）∪ 本周已排入课表的其他系列作品**！绝不提孩子压根没看过的佩奇集数。
- **红线 2（学情与噪音门控）**：只围绕**本周活跃需求集**（本周新授 + `learning / unstable / review_due` + 活跃错因 + 第 2 步拉出的薄弱前置）召回；**自动屏蔽纯虚词 `sight_word` 和已 `mastered` 的透明简单词（`blue / play`）**。

然后用**复合打分**替代原来那个一刀切的 `Math.max`：
- 综合计算：**命中活跃概念个数 ×（IDF 稀缺度 + 认知摩擦/错因紧迫度）+ 主主题共振加成 + 听力微技能匹配加成**。
- 比如：一段孩子以前看过的佩奇黄金切片，既命中了本周活跃的 `under`（高摩擦方位介词），又刚好示范了连读或 `can't` 重音，它的得分会断层碾压只命中 1 个泛词的片段。

#### 阶段 3B：带完整教研语境的 LLM 深度精排 & 备课（模块 3 最值钱的一步！）
把**真实教研现场包**（而不是裸 ID！）一次性喂给 LLM：
- 本周各课次的体裁、标题、一句话剧情、本课焦点、孩子近期错因；
- 第 2 步筛出的 4 类拓扑提醒（薄弱前置 / 易混对 / 一词多义 / 规则熟词）；
- 第 3A 步粗召回出的 Top 10–15 候选（**带真实台词原句、画面场景描述 `sceneSummary`、听力微技能标签、命中概念与稀缺度**）。

让 LLM 像特级教研员一样一次性做出 **3 项精准教研决策**（严格白名单 ID 校验，零幻觉）：
1. **精选本周复习听力切片（每周最多 3–4 段，放进本周复习槽位与听辨题池）**：
   - 挑出语境最贴、画面最直观、最能帮孩子“叮”一下顿悟的佩奇黄金切片，并写一句人话理由（`rationale`）。
2. **为每节课精选 Top 0–3 条 `crossSeriesHooks`（宁缺毋滥，没有好钩子就给 0 条！）**：
   - 每条钩子带一句**伴学老师能直接开口的自然串联话术（`teacherCue`）**，例如：`"孩子之前看过佩奇《Muddy Puddles》，妈妈说 'wear your boots'，可以借这个踩泥坑画面顺手把 boots 和 wear 串起来"`——彻底告别干巴巴的 `"Peppa S01E01 (boots)"`！
3. **生成“分体裁、说人话”的课次目标（`objectives`）和线下纸笔/口语任务卡（`OfflineTaskCards`）**：
   - **PU1 课**：聚焦核心词拼写/句型精准输出、易混辨析与真题防错；
   - **RAZ 课**：聚焦高频常见词认读巩固、本本阅读策略提问与 Phonics 迁移；
   - **佩奇课**：聚焦听懂生活场景脉络、捕捉本集听力微技能（如某处连读或 `can't` 重音）、跟读 2–3 句生活常用语；
   - **Fly Guy 课**：聚焦分章因果/图文反转口头复述（按阶段走单章顺序 → 跨章因果 → 整书概括），绝不逼孩子默写单册扫障词！

---

### 第 4 步：确定性护栏（`PlanValidator`）+ 家长 3 分钟快审锁版
LLM 精排完成后，依然由确定性校验闸门做最后封口：
- 100% 核验所有 ID 真实存在、横向钩子 100% 落于 `ExposedWorkPool ∪ 本周已排作品`、零冲突原题、时长与先后解锁全部合规；
- 家长在后台看到的是**清清爽爽的周表 + 每条串联为什么这么选的人话理由 + 预备好的原声/原图预览**，快审锁版输出协议 C（`WeeklyDeliveryBundle`）。

*(契约改动也极克制：只需在 [LessonBriefSchema](file:///data/project-other/education_software/wt-ai-tutor/packages/contracts/src/planning-protocol.ts#L146-L172) 里给 `crossSeriesHooks` 补一个可选的 `teacherCue`，并加一个轻量的可选 `pedagogicalNotes` 装前置/易混/多义/规则例词/听力微技能提示，就能无损交给下游伴学端！)*

---

站在老师每周备课的视角，你觉得模块 3 这套 **“纵向立骨 → 4 条知识边体检 → 严守已看旧池的多路粗召回 → 带完整台词/剧情的 LLM 教研精排与分体裁备课”** 怎么样？有没有哪一步你想调、或者想加减什么？

---

## Turn 13 · 用户（2026-12-11 23:34:50）

<USER_REQUEST>
还有两个模块等下聊。现在到这里基本上静态的提前工作至少再目标上我们有共识了，但是准备怎么实现到代码上呢，你不要回复具体代码，你先说逻辑
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T23:34:50+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>

---

## Turn 14 · 用户（2026-12-11 23:42:15）

<USER_REQUEST>
还有两个模块等下聊。现在到这里基本上静态的提前工作至少再目标上我们有共识了，但是准备怎么实现到代码上呢，你不要回复具体代码，你先说逻辑
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T23:42:15+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>

---

### 助手回复（2026-12-11 23:42:16）

刚才那条回复你可能又没刷出来，我把 **静态建图（L1 → L2 → L3）的代码实现逻辑** 精炼成清晰步骤发给你（纯逻辑，不贴代码）：

---

### 零、底座微调：受控标尺表 + 极克制字段增量（不推翻现有四模块与两库架构）

1. **升级 3 张内嵌受控标尺表**：
   - **`phonicsRules`（约 50–70 项标准拼读原型）**：覆盖单辅音、短元音、长元音 `magic_e`、字母组合 `digraph_sh/ch/th`、连缀 `blend`、元音队、R 控元音等。PU1 和 RAZ 统统对齐映射到同一张表，原教材写法留作 `displayText`，从源头治好 139 条 0 连接。
   - **`grammarPragmaticsRules`（在 20 个大桶下细分约 40–60 个标准结构原型）**：如 `present_continuous_statement / wh / yes_no`、`can_ability / can_permission`、`prepositions_of_place`、`capitalization_punctuation` 等。PU1 主线语法、RAZ 辅线语法、佩奇活语用全部映射到同一标准 ID。
   - **`listeningSkills`（新增 5–6 项）**：专供佩奇黄金切片标注听力微技能（连读弱读、肯否定重音、语调情绪反差、快节奏多轮对话、音画直觉匹配）。

2. **5 处极简数据增量**：
   - **`Work`**：拆出 `primaryThemeId`（必选 1 个）+ `secondaryThemeIds`（0–1 个，跨学科教材至多 2 个）+ `storyArcNote`（单作品留给 L2 判真续集的新角色/新梗摘要）。
   - **佩奇切片原子**：增可选 `listeningSkillId`、`listeningFocusNote`（一句中文听辨提示）、`sceneSummary`（画面描述）。
   - **`Concept`**：增词根 `lemma` 与跨系列桥接策略 `bridgePolicy`（`blocked` 纯虚词 / `high_friction` 方位·逻辑·频度·情态及带易混或陷阱词 / `normal` 普通词）。
   - **`ShelfBridge`（L3 产物）**：增程序算出的 `conceptStats`（全书架 DF / IDF 稀缺度 + 单系列内复现次数）和 `crossSubtypeLemmaLinks`（`sight_word ↔ lexeme` 词根软桥）。
   - **只读库补一张原文全文检索表 `atom_text_fts`**：专门承接被动按需反查（“佩奇哪集提过 `umbrella`”），解放 L1 概念表不再当分词垃圾桶。

---

### 一、Step 1（L1 单作品独立抽取）实现逻辑

**总原则**：程序锁死一切物理真源（页码、毫秒时间码、原题、官方大纲）与硬校验防线；LLM 只做“看图+读文本的教研判断与规范映射”；**4 类体裁走 4 条专属管道，绝不共用笼统 Prompt**。

1. **多模态喂图策略（省 token 且不漏关键画面）**：
   - **佩奇**：程序剔除前 ~15 秒固定 intro；正文抽帧拼成 1–2 张带时间码与 `cueIndex` 水印的故事板拼图。
   - **RAZ-F（10–14 页薄书）**：2×3 拼页生成 **2 张图直接覆盖全书每一页**，不漏跨页句型和结局。
   - **Fly Guy（30 页 3 章）**：每章 1–2 张插画网格拼图（整本 3–5 张）+ 逐页文本，保证看懂图文反差笑点。
   - **PU1**：拆成两次轻调用——第 1 次看 SB 核心双页定大纲规范化与单元故事；第 2 次仅对带 `hasVisualRequired` 的题目喂对应图页做精准归因与陷阱抽取。

2. **四体裁各自执行逻辑（程序 vs LLM 切分）**：
   - **PU1（守住“词少必精”）**：程序直取原子与官方大纲，**彻底砍掉旧代码里把练习题 `wordBank`/答案词/正则 `be_verb` 自动升级为概念的逻辑**；LLM 负责同单元大纲去重、映射标准 `phonics/grammar` ID、补多义粗义项、定 1 主主题、做题目→大纲精准归因与真题实证陷阱。
   - **RAZ-F（忠实官方教案 + 规范打通）**：程序直取官方教案（高频常见词、故事词、Phonics/Grammar、策略）与 Quiz 冲突标记；LLM 看全书拼图，将原始 Phonics/Grammar 长标题映射进标准表、补释义与虚词/高摩擦标注、补抽 1–3 个跨页高频重复句型框架、识别隐形角色线并做 Quiz 归因。
   - **Peppa（听力切片 + 生活常用语 + 听力微技能）**：程序锁 `cue` 时间戳并屏蔽片头；LLM 忽略常驻家庭定 1 主主题与新梗摘要，甄选 3–5 个 3–8 秒不重叠音画强绑定黄金切片（带画面描述 + `listeningSkillId` + 一句话听辨提示），仅抽 5–8 个强画面生活常用语词块/极少核心实词 + 0–2 个反复示范的活语用（未达复现/冲突门槛必须给 0 个）。
   - **Fly Guy（长篇阅读支架 + 叙事词块）**：程序按章锁页码文本；LLM 看全文+插画拼图，按本册事件定 1 主主题（禁全贴 `bugs_creatures`）与角色变化，选 1–2 个突出策略，生成每章轻互动泛读支架（细节 + 图文因果/反转/预测 + 口头复述句架），抽 6–10 个高迁移叙事词块与核心情节扫障词（不标泛过去时）。

3. **L1 确定性硬校验防线**：
   - 校验主次主题数量配额、非教材 `grammar + pragmatics ≤ 2`、同词块子词碎片拦截、口语白噪音拦截、锚点/时间码/逐字引文 100% 真源回锁、受控标尺 ID 合法性；不通过则带精确报错理由让 LLM 定向重试（最多 2 轮），仍不通过直接报错，绝不静默塞垃圾。

---

### 二、Step 2（L2 单系列纵向建图）实现逻辑

**总原则**：彻底废除“把 850 个概念一锅端扔给 LLM”的做法，改为 **“程序骨架 + 按体裁分治的 3 个极轻聚焦微任务”**，全流程严格封闭在单系列内。

1. **步 0：系列内概念漂移归并（程序粗聚 → 轻量 LLM 裁决）**
   - 程序先按精确规范键合并完全一致项，再只挑出同子型下共享核心词根或同语法桶的 2–5 条近似候选簇交 LLM 归并，同步重写 `appearances/traps` 指向；
   - 归并完程序立刻自动算出本系列内每个概念的**出现时间线与跨作品复现次数**（自动把 Fly Guy 跨册高频叙事词块与单册扫障词分层）。

2. **步 1：确定性纵线（100% 程序算完，零 LLM）**
   - 全部 `precedes`、同系主主题对比/策略螺旋/佩奇听力微技能切片纵线、佩奇客观语速复杂度标尺，以及同系列同原型不同粗义项的 `polysemy_link`。

3. **步 2：真·故事与角色延续 `continues_story`（极轻小任务）**
   - 只把全系列几 KB 的 `{ workId, order, title, synopsis, characters, storyArcNote }` 喂给 LLM（绝不喂概念表），按体裁下严苛指令：
     - **Peppa**：明确大部分是独立单元剧，仅连真续集/新角色回归/核心名梗（硬控比例）；
     - **RAZ-F**：只连共享同一隐形角色宇宙的小书，禁连无关科普书；
     - **Fly Guy**：勾出起源锚点 + 关键角色/设定回归与成长衔接；
     - **PU1**：仅在 Friendly Farm 真有剧情承接处连极简前情。
   - 程序硬校 `from.order < to.order` 且无环。

4. **步 3：按体裁分桶挖知识边（小批高精，治好漏连）**
   - **`requires`（仅 PU1 跑）**：只抽几十条 `grammar / pragmatics / phonics` 骨架喂给 LLM（不掺几百个普通名词），挖客观学科前置并做 DAG 无环校验；
   - **`combines_with`（PU1 & RAZ 跑）**：程序按音素/拼写模式或同语法桶初筛候选词，轻量 LLM 剔除例外发音词（如 `give/live` 不属于长元音 `i_e`）后精准挂边；
   - **`confusable_with`（PU1 & RAZ 跑）**：程序按 **4 路高命中候选**（真题 `traps` 共现、同语法桶、拼写编辑距离 ≤ 2 形近对如 `where/were`·`saw/was`·`cap/cape`、同单元词群）生成极小候选对，轻量 LLM 精选真易混对并写一句辨析要点；
   - **Peppa & Fly Guy**：直接跳过语法前置树和大规模拼读挂词。

---

### 三、Step 3（L3 跨系列轻快书架底座）实现逻辑

**总原则**：只读多份已封版 `SeriesGraph`，零改写 L1/L2，**85% 确定性程序计算 + 15% 极轻词块等价裁决**。

1. **跨系列合流与轻量别名表**：
   - 已对齐受控表的 `phonics / grammar / pragmatics` **同键自动合流**；
   - `lexeme` 自动跑英美拼写/称谓映射（`bike ↔ bicycle`、`football ↔ soccer`、`colour ↔ color` 等），强制校检 `sense` 一致防多义误合；
   - 跨系列无桶 `chunk` 由程序按“去虚词后共享核心实词/动词”聚成几十个 2–4 条小簇，交轻量 LLM 只合并真正等价变体，写入静态只读 `concept_aliases`。

2. **软桥、稀缺度标尺与分轨索引（100% 程序计算）**：
   - 自动匹配 `sight_word` 与 `lexeme` 相同 `lemma` 写入 `crossSubtypeLemmaLinks`，并按语言特征与是否带易混/陷阱边确定 `bridgePolicy`；
   - 计算每个规范概念的全书架 `workDf`、`seriesCount`、`idfScore` 稀缺度标尺与单系列复现次数；
   - 严格按 `primaryThemeId` 和 `secondaryThemeIds` 分轨建跨系列主题索引；
   - 构建 `atom_text_fts` 原文全文检索索引。

3. **统一拓扑投影 + 自动跨系列多义边（100% 程序计算）**：
   - 将各系列 L2 边经别名表投影到全局概念空间并保留来源系列标记（若多教材 `requires` 跨系列成环，自动降级为 `related_to` 进审阅队列）；
   - 程序扫描全局概念表，自动为同原型不同粗义项补齐**跨系列 `polysemy_link`**（如 Fly Guy 昆虫 `fly` ↔ PU1/RAZ 动词 `fly`）。

---

你看这套 **底层标尺微调 → L1 四体裁管道 → L2 三步微任务 → L3 轻快底座** 的实现逻辑，有没有觉得哪块太绕、想砍薄，或者有遗漏的边界？如果这套静态建图实现逻辑确认没问题，咱们就接着聊剩下那两个运行时模块（模块 3 排课 & 模块 4 伴学）！

---

## Turn 15 · 用户（2026-12-11 23:49:11）

<USER_REQUEST>
生成一个md文件吧，先把这些都写进去（包括是上面的共识，和你这个准备怎么再代码中实现），后续我们继续聊，然后更新这个md文件
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-11T23:49:11+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/图谱抽取与编排算法重构交接_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 46
Other open documents:
- /data/project-other/education_software/wt-ai-tutor/ai-tutor/COMPANION_ARCHITECTURE.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/教学软件开发框架261207.md (LANGUAGE_UNSPECIFIED)
- /data/project-other/education_software/wt-ai-tutor/docs/独立知识图谱与教研编排架构261209.md (LANGUAGE_UNSPECIFIED)
</ADDITIONAL_METADATA>

---

### 助手回复（2026-12-11 23:50:39）

已生成规格文档：[教研知识组织与图谱编排算法规格_261211.md](file:///data/project-other/education_software/wt-ai-tutor/docs/教研知识组织与图谱编排算法规格_261211.md)。

目前已写入并标为“已对齐”的内容包括：
- **第一章**：教研第一性原理（四类材料的纵向能力分工 + “主动抓手 vs 原文底料”与“底层连通 vs 动态取舍”两条铁律）
- **第二章**：L1 / L2 / L3 的完整教研共识（含佩奇听力微技能、Fly Guy 长篇阅读纵阶、RAZ 高频常见词滚动、L3 五条横桥及 `under` vs `blue/play` 三层取舍筛子）
- **第三章**：底层受控标尺表升级与数据契约最小增量
- **第四章**：静态建图（Step 1 / Step 2 / Step 3）的完整代码实现逻辑与流程图（纯逻辑，含多模态喂图、分体裁管道、微任务拆分与确定性硬护栏）

同时预留了待续议的三章占位：**第五章（模块 3 教研排课与语境精排）**、**第六章（模块 4 实时伴学与终端消费）**、**第七章（可量化验收基准）**，后面我们每聊定一块就持续回写更新这份文档。

你先扫一眼文档，有想微调的地方随时改；没问题的话咱们就接着聊 **模块 3（教研排课）**！

---

## Turn 16 · 用户（2026-12-12 13:18:59）

<USER_REQUEST>
将这个session全部导出到一个md文件
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-12T13:18:59+08:00.

The user's current state is as follows:
Active Document: /data/project-other/education_software/wt-ai-tutor/docs/教研知识组织与图谱编排算法规格_261211.md (LANGUAGE_UNSPECIFIED)
Cursor is on line: 1
</ADDITIONAL_METADATA>
<USER_SETTINGS_CHANGE>
The user changed setting `Model Selection` from Gemini 4 Neon (XHigh) to Gemini 4 Neon (Low). No need to comment on this change if the user doesn't ask about it. If reporting what model you are, please use a human readable name instead of the exact string.
</USER_SETTINGS_CHANGE>

---
