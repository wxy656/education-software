# 家庭 AI 学习平台 V2.4 前端接线

以下路径均相对 `/api/v2`。同源请求，路径参数用 `encodeURIComponent` 编码。GET 用查询串，写入用 JSON 对象。学习数据请求可带 `learnerId`，省略时使用本机默认成员。成员创建例外，省略 ID 会新建成员。时间用 ISO 8601，版本用整数。成功默认 200。示例展示前端关心的字段，省略部分嵌套字段和长数组，实际 ID 由服务端生成。

错误体如 `{"error":"Playlist version changed"}`。400 表示输入无效，403 表示跨源、文件越界或未打开调试，404 表示路由、资源或可用题目不存在，409 表示版本冲突或导入占用，503 表示图谱或远端服务不可用。413 表示请求过大，422 表示方案无法执行，502 表示语音上游响应异常。遇到 409 时重新读取并让用户确认。

## V2.4 全局知识图鉴与集中复习

下表路径相对 `/api/v2/subjects/:subjectId/atlas`。除词条来源明细外，GET 可传 `seriesId`，默认 `all`，支持单系列（如 `series:raz_f`）及多季/多级家族聚合范围（如 `family:peppa_pig`）。`GraphSeries` 可选填 `familyKey`（家族标识）、`familyTitle`（家族名）、`levelLabel`（级别或季）。`scopes[]` 带可选 `familyKey / familyLabel / subLabel / seriesIds` 供前端渲染来源级联筛选。后端按 `(graphRevision, subjectId, seriesId)` 缓存静态拓扑、题池与搜索倒排索引，热缓存响应 `< 10ms`。普通学习记录仅用于只读线索、只读筛选和防剧透回看。

| 方法与子路径 | 参数 | 返回 |
|---|---|---|
| GET 根路径 | 可选 `seriesId` | L0 的 `scopes / activeScope / round / progress / modules`。模块支持 `metro_radial / path_track / medallion_grid / capsule_stream`；节点含 `zone / tier / coords / platformCount / sourceSeriesLabels / relatedNodeIds / hasOrdinaryClue / hasOrdinaryMistake / reviewedConceptIds`；`metro_radial` 附带交际与教材单元 `overlays`。收起 `hiddenByGenre` 板块，空板块展示 `emptyHint` |
| GET /search | `q`（关键词），可选 `seriesId` | `{query,totalCount,nodeIds,hits}`。全图搜索节点、站台与具体词条，命中项含定位字段 `moduleId / nodeId / platformId? / conceptId? / tier? / tierIndex?`，按匹配度排序返回前 40 条 |
| GET /modules/:moduleId | 可选 `seriesId`、`groupId`（取自 `subgroups` 或 `childGroupId`） | L1 全量或组内节点、轨道、边、`overlays` 和进度 |
| GET /nodes/:nodeId | 节点 ID；词汇节点可选 `tier`（默认 `all`，核心词排前；兼容 `core / extension`）、`page`（默认 1）、`pageSize`（默认 30，上限 100）、`q` | L2 的 `items / traps / platforms? / relatedNodes? / vocabPagination? / replayAnchors / quizAvailability / conceptIds / reviewedConceptIds`。`traps[]` 对照历史错题置顶并标 `triggeredHistorically`。`replayAnchors[]` 可带 `startMs`、`endMs`（片段起止毫秒）、`conceptId`（绘本原文定位）和 `unsegmented`（为 true 时标注「整节录播未分段」）。 `reader_page` 严格仅限存在 `reader-packs` 的绘本（绝不返回单元测试卷 PDF）；PU1 纸质教材仅提供纯文本 `paperBookHint`。未曝光动画不参与回看和电子抽题 |
| GET /concepts/:conceptId/sources | 必填单系列 `seriesId`，缺失返回 400，未知概念或系列返回 404 | 从节点 `items[].sourceSeries[]`（`seriesId / title / count`，保留 `sourceSeriesLabels`）进入。返回 `{conceptId,displayText,meaningBrief,seriesId,seriesTitle,lockedCount,entries}`。按课节、单元、书或集去重，未观看动画只计入 `lockedCount`。每条含标题、已学状态及可选的原文、`replayAnchor` 或 `paperBookHint` |
| PUT /marks | `{"marks":[{"conceptId":"cat","status":"reviewed","markSource":"quick_scan"}],"scopeKey":"all","seriesId":"all","moduleId":"vocab_clusters","nodeId":"vocab_clusters:farm_animals"}` | `{marks,scopeProgress,moduleProgress?,nodeProgress?,nodeStatus?,platformProgress?}`。返回增量进度供前端原地局部更新 DOM。状态为 `unreviewed / needs_work / reviewed`，来源默认 `manual` |
| POST /reset | `scope` 为 `subject / series / module / node`，后三种分别传 `seriesId / moduleId / nodeId`，板块和节点可同时限定系列 | `{round,resetCount,previousLitCount}`。仅删除范围内图鉴标记并递增该范围轮次。概念在系列间共享标记 |
| POST /quiz | 传 `conceptIds`、`nodeId` 或 `moduleId`，可选 `seriesId / maxItems`（默认 10） | `{available,set,guidanceHint?}`。按「`needs_work` > 未复习且平时有线索 > 普通未复习 > 已点亮」权重轮询覆盖并打散；优先电子题，词汇电子题不足 `maxItems` 时用未覆盖词汇的确定性听音选义题补齐，语法/拼读/交际无题返回 `available:false, set:null` |

V06B 沿用 `/api/v2/exercise-sets/:setId`。以 `atlas-quiz:` 开头的动态题组按学习者隔离，内存保留最近 100 套，失效后返回 404 由前端引导一键重开或返回图鉴。GET 补齐媒体地址并返回 `attempt:null`。语音题沿用 `POST /evaluate-speech`。调用 `POST /submit-online` 返回 `{attempt:{totalItems,answeredItems,correctItems,accuracy,itemOutcomes},conceptLabels,marks,scopeProgress,moduleProgress?,nodeProgress?,nodeStatus?,platformProgress?,isAtlasQuiz:true,aiInterventionNeeded,outcome,coachingContext?}`，正确标记为已复习，同次提交中错题或求助优先标记为需巩固。结算只写 `atlas_review_marks`，不写 `exercise_set_attempts`、`dimensional_mastery` 或 FSRS。重置同样保留所有普通学习记录。

## V01 家庭首页

| 方法和路径 | 请求示例与参数 | 响应示例 |
|---|---|---|
| GET /members | 无参数，首次读取自动创建默认成员 | `{"activeLearnerId":"lin","members":[{"learnerId":"lin","displayName":"学习者","role":"learner","enabledSubjects":["english","math","classical_poetry"]}],"subjectProfiles":{"english":{"subjectId":"english","label":"英语"}}}` |
| POST /members | `{"learnerId":"lin","displayName":"小林","role":"learner","enabledSubjects":["english"]}`，仅 displayName 必填，同 ID 更新 | 201 `{"learnerId":"lin","displayName":"小林","role":"learner","enabledSubjects":["english"]}` |
| GET /home | `?learnerId=lin` | `{"learner":{"learnerId":"lin","displayName":"小林"},"subjects":[{"subjectId":"english","label":"英语","activeMaterialCount":1,"focusMaterial":{"seriesId":"raz"},"pendingReviewCount":2,"availablePaperCount":3,"completedPaperCount":1}]}` |

每科独立一张卡，按成员的 enabledSubjects 排列。可选 stagePluginId 来自学科配置。无在学资料时 focusMaterial 为 null。

## 远端与本地内容目录

**GET /catalog**　返回 `CONTENT_ROOT/catalog.json`，含各系列元数据、分层体积、`coverRelPath` 和 `manifestRelPath`。目录文件不存在时返回 404。

**GET / HEAD /content/series/:seriesKey/cover.webp**　GET 返回 `CONTENT_ROOT/series/:seriesKey/cover.webp` 封面图，HEAD 仅返回响应头。

## V02 学科首页

**GET /subjects/:subjectId/home**　如 `/subjects/english/home?learnerId=lin`。没有保存过待学列表时，按目录顺序展示最多五套在学资料。保存后以待学列表为准。一次性优先标记在实际学习后消耗，其后按 lastStudiedAt 倒序。优先聚焦还有待学内容的资料。

```json
{
  "learnerId":"lin","subjectProfile":{"subjectId":"english","label":"英语"},
  "focusMaterial":{"seriesId":"raz","currentWork":{"workId":"a","title":"A Cat"}},
  "activeMaterials":[{"seriesId":"raz","title":"RAZ","genre":"graded_reader","status":"active","version":1,"nextPriority":null,"cursorWorkId":"a","currentWork":{"workId":"a","title":"A Cat"},"remainingCount":1,"completedCount":0,"preferences":{},"extensionSuggestion":null,"primaryAction":"开始"}],
  "reviewSummary":{"targetMinutes":10,"batchCount":3,"dueCount":2,"deferredCount":0,"exposedPoolCount":4},
  "availablePaperCount":3,"completedPaperCount":1
}
```

primaryAction 取「开始」「继续学习」「记进度」「顺延追加」。availablePaperCount 为学科试卷总数，completedPaperCount 为已完成数。教材卡片的 currentLesson、cursorAtomId 和 remainingCount 对应当前视频与剩余课节数。

## V03 复习与巩固

**GET /subjects/:subjectId/review/batch**　如 `/subjects/english/review/batch?learnerId=lin&minutes=3`。minutes 默认 10，也接受 3、5 或其他正数。渲染 batch 即可。reviewQueue 和 pendingSpotChecks 是预算截取前的两个池，exposedMaterialPool 只列已接触作品 ID。

```json
{"targetMinutes":3,"budgetSeconds":180,"estimatedSeconds":30,"totalTrackedCount":1,"deferredCount":0,"exposedMaterialPool":["a"],"batch":[{"pool":"pending_spot_check","conceptId":"cat","displayText":"cat","meaningBrief":"猫","skillDimension":"decoding_reading","estimatedSeconds":30,"source":{"pool":"pending_spot_check","workId":"a","seriesId":"raz","title":"A Cat"}}]}
```

**POST /subjects/:subjectId/review/submit**　必填 kind、conceptId、skillDimension、isCorrect、evidenceSource。可带 sourceAnchor、submittedAt 和用于重试去重的 attemptId。flashcard 支持 self_rating、unprompted_recall、human_verified。自评不计入跨日提取。practice 支持 validated_quiz、assisted_correct，另需 questionId，可带 interactionFormId、verificationAspect。

| 请求示例 | 响应示例 |
|---|---|
| `{"kind":"flashcard","conceptId":"dog","skillDimension":"decoding_reading","isCorrect":true,"evidenceSource":"unprompted_recall","attemptId":"day3","submittedAt":"2026-12-15T08:00:00Z"}` | `{"mastery":{"unitKey":"dog","status":"cross_day_extracted_stable","unpromptedStreakCount":3},"promotedToMastered":false,"promotedToCrossDayStable":true}` |
| `{"kind":"practice","conceptId":"cat","skillDimension":"decoding_reading","questionId":"q","isCorrect":false,"evidenceSource":"validated_quiz"}` | `{"mastery":{"unitKey":"cat","status":"unstable"},"promotedToMastered":false,"promotedToCrossDayStable":false}` |

**POST /subjects/:subjectId/mastery/human-pass**　请求 `{"conceptId":"cat","skillDimension":"decoding_reading","action":"confirm","confirmedBy":"parent","note":"已口头核对"}`。action 默认为 confirm，confirmedBy 和 note 可省略；当该概念尚无 `dimensional_mastery` 记录（如 `pendingSpotChecks` 待抽查词）时自动初始化基础状态后写入 `humanOverride`（不再返 404）。响应 `{"mastery":{"status":"unstable","humanOverride":{"pauseReviewReminders":true,"confirmedBy":"parent"}}}`。用同一概念和维度提交 `"action":"revoke"` 恢复提醒（无记录时返 404），保留原始证据和系统状态。答错降级为 `unstable` 时 `nextReviewAt` 设为当次 `submittedAt`（当天可立即回炉）。重点速记本 `POST /subjects/:subjectId/deck/:key/review` 同步课程 FSRS 时，仅 `known` 传 `isCorrect: true`（`fuzzy` 与 `unknown` 均传 `false`），且 `evidenceSource` 统一为 `self_rating`。

## V04 视频、V05 阅读器与单条目小测

| 方法和路径 | 请求示例与参数 | 响应示例 |
|---|---|---|
| GET /works/:workId | `/works/a?learnerId=lin`，成员可省略 | 返回 work、series、hasReaderPack、preferences（默认 `{}`）、mediaItems（含配对音频和字幕地址）、quizItems（优先改编稿）、concepts（去重，最多 60 项）。作品不存在返回 404 |
| GET /readers/:workId | `/readers/a?learnerId=lin` | `{"pack":{"workId":"a","seriesId":"raz","audioUrl":"/api/assets/audio/media","pages":[{"pageNumber":1,"text":"Cat","imageRelPath":"/api/v2/reader-packs/one.png"}]},"preferences":{"autoPlayAudio":false,"showChineseGloss":false},"wordLookups":[],"stuckMarks":[],"quizItems":[{"atomId":"q","atomType":"reader_quiz_item","prompt":"Which animal says meow?"}]}` |
| GET / HEAD /reader-packs/* | `/reader-packs/one.png` 或 `/reader-packs/a.json`。分离打包模式下支持通过 `/reader-packs/series/:seriesKey/*` 前缀 O(1) 定位 | GET 返回图片字节或原始 JSON，如 `{"workId":"a","pageCount":1}`。HEAD 仅返回响应头。页面使用 pack 里的改写 URL |
| POST /readers/:workId/word-lookup | `{"surfaceText":"Cat","conceptId":"cat","pageNumber":1,"tokenIndex":0,"explicitStuck":true}`，仅 surfaceText 必填，支持单词或短语，去除首尾空白并合并连续空白。可用 revokeStuck 撤回 | `{"workId":"a","conceptId":"cat","signalLevel":"explicit_stuck","lookupCount":3,"displayText":"cat","meaningBrief":"猫","relatedPhrases":[{"phrase":"big cat","glossZh":"大猫"}]}` |
| POST /readers/:workId/explain-phrase | `{"phrase":"big cat","sentenceText":"I see a big cat.","pageNumber":2,"pageText":"I see a big cat."}`，仅 phrase 必填（1–120 字符，不能全为空白） | 返回 phrase、simpleEnglishExplain、examples（1–3 句）、kidPrompt、parentHintZh 和 source。按需调用模型（live_llm），未配置时使用本地提示（fallback） |
| POST /items/complete | `{"workId":"a","seriesId":"raz","quizResults":[{"questionId":"q","conceptIds":["cat"],"skillDimension":"decoding_reading","isCorrect":true}]}` | `{"outcome":"passed_silently","aiInterventionNeeded":false,"quizStatus":"submitted","recordedCount":1,"conceptLabels":{"cat":"cat · 猫"},"nextItem":{"workId":"b","title":"A Dog"},"extensionSuggestion":null}` |

单项测验的 `quizResults[].conceptIds` 必填，可为 `[]`。无知识点的题仍计入判定，任一答错即返回 `needs_ai_coaching`、`aiInterventionNeeded:true`，错题 ID 收入 `coachingContext.wrongQuestionIds`。全部答对且无求助或卡点时返回 `passed_silently`。`conceptLabels` 将知识点 ID 映射为可读名称。

查词时优先取指定页的 phraseGlosses 或 wordGlosses，再查其他页，最后取知识图谱释义。relatedPhrases 列出当前页中包含所查完整单词的短语，无匹配时为空数组。

查词先为 quick_lookup，重复后为 lookup_weak_signal，主动标卡才为 explicit_stuck。完课必填 workId，可带 subjectId、seriesId、atomId、completedAt、skippedQuiz、quizResults、explicitStuckConceptIds。每条作答还可带 attemptId、assisted、interactionFormId、verificationAspect、sourceAnchor。跳过或未作答时可返回 completed_unverified 和 unverified。有错、求助或主动卡点触发 needs_ai_coaching，附 coachingContext。末项 nextItem 为 null。

**GET /lessons/:lessonId** 返回 lesson、work、series、mediaItem、hasReaderPack、preferences、concepts 和 practiceSet。mediaItem 按 primaryAtomId 定位。practiceSet 为 null 或含 setId、title、itemCount、modalityCounts、completed 的摘要。

**POST /items/complete** 教材传 `{"workId":"pu1_u7","atomId":"pu1_u7:aj_42"}`。响应含 lessonId、lessonRole、sectionGroupId、practiceSetId、practiceCompleted、shouldPromptPractice。正文结束提示练习，跳过后 AB 讲评结束再提示，同组完成后不再提示。nextItem 示例为 `{"workId":"pu1_u7","atomId":"pu1_u7:aj_43","lessonId":"pu1_u7:aj_43","title":"43--p82 AB.mp4"}`。

## V06A 试卷库

**GET /subjects/:subjectId/papers** 仅返回本学科 unit_paper，按 `series[] → units[] → papers[]` 分组。每个系列含 currentUnitId（当前课节的单元 ID，缺省取 cursorWorkId，无进度时为 null）。每卷含 setId、title、itemCount、modalityCounts、可选 printableUrl 和 attemptSummary。摘要示例为 `{"status":"unstarted","answeredItems":0,"totalItems":4,"correctItems":0,"accuracy":null,"modesUsed":[],"completedAt":null}`。

## V06B 电子练习与拍照批改

以下路径相对 `/exercise-sets/:setId`。同一成员同一题组按 itemKey 合并，重复题号以最近提交为准。已答题数达到总题数或显式 markCompleted 时状态为 completed，否则为 in_progress。

| 方法和子路径 | 请求 | 响应 |
|---|---|---|
| GET 根路径 | 可带 learnerId | `{set,attempt,conceptLabels}`，`conceptLabels` 为知识点 ID 到可读名称的映射。set.sections[].items[] 含可用的 imageUrl、audioUrl，set.printableUrl 可选。首次 attempt 为 null，提交后含 itemOutcomes、modesUsed、统计和时间 |
| POST /evaluate-speech | `{"itemKey":"2","transcript":"It is a cat"}`，也可传 audioBase64、mimeType | 返回 passed、transcript、evidenceSource。asr_speech 返回 expectedText、diffTokens，ai_oral_retell 返回 score、feedbackZh、可选 followUpHintZh、matchedKeywords、missingPoints。评估本身不入库 |
| POST /submit-online | `{"outcomes":[{"itemKey":"1","isCorrect":true}],"markCompleted":false}`，可带 assisted、learnerResponse、transcript、aiFeedback、errorKind、submittedAt | attempt、conceptLabels（同 GET）、outcome（passed_silently、needs_ai_coaching 或 completed）、aiInterventionNeeded，需辅导时含 coachingContext，随堂练习有后续课节时可带 nextItem。概念、维度和证据来源按题目确定 |
| POST /photo-grade/analyze | `{"photos":["data:image/jpeg;base64,YWJj"]}`，1–12 张 PNG、JPEG 或 WebP，请求上限 20 MiB | PhotoGradeDraft 含 setId、analyzedAt、photoRefs、items、可选 summaryZh。未配置模型时预选全对，需人工核对 |
| POST /photo-grade/confirm | `{"items":[{"itemKey":"4","status":"wrong"}]}`，题目可带 detectedAnswer、errorKind、errorReasonZh，请求可带 photoRefs、submittedAt | 返回 attempt、correctCount、wrongCount。correct 和 wrong 写入，unanswered 保留已有答案。确认后标记完成 |

## V07 助教

| 方法和路径 | 请求示例与参数 | 响应示例 |
|---|---|---|
| POST /tutor/sessions | `{"sessionKind":"lesson_bound","subjectId":"english","workId":"a","atomId":"read","inputKind":"web_player"}` | `{"sessionId":"s1","sessionKind":"lesson_bound","workId":"a","alignment":{"sessionId":"s1","mode":"planned"}}` |
| POST /tutor/sessions | `{"sessionKind":"homework_photo","photoDataUrl":"data:image/png;base64,YWJj","questionText":"帮我检查这道题"}`，也可用 free_ask。无需绑定作品，可带 subjectId、inputKind | `{"sessionId":"s2","sessionKind":"homework_photo","alignment":{"sessionId":"s2","mode":"adhoc"}}` |
| POST /tutor/followup-attempt | 同单条小测作答，可带 sessionId、atomId、submittedAt。如 `{"sessionId":"s2","questionId":"variant1","conceptIds":["cat"],"skillDimension":"decoding_reading","isCorrect":true}` | `{"recorded":true,"evidenceSource":"tutor_followup"}` |

## V08 资料库与规划顾问

| 方法和路径 | 请求示例与参数 | 响应示例 |
|---|---|---|
| GET /subjects/:subjectId/playlists | `?learnerId=lin&track=graded_reader&status=active`，track 按 genre 筛选，status 按生命周期筛选 | `{"subjectProfile":{"subjectId":"english"},"active":[{"seriesId":"raz","status":"active","version":1}],"paused":[],"available":[]}` |
| GET /subjects/:subjectId/playlists/:seriesId | `/subjects/english/playlists/raz?learnerId=lin` | `{"playlist":{"version":1,"items":[{"workId":"a","order":0,"status":"completed"}]},"series":{"seriesId":"raz","title":"RAZ"},"catalogWorks":[{"workId":"a","status":"completed"},{"workId":"b","status":"pending"}],"extensionSuggestion":{"seriesId":"raz","suggestedWorkIds":["b"],"count":1,"reason":"playlist_exhausted"}}` |
| PATCH /subjects/:subjectId/playlists/:seriesId | `{"expectedVersion":0,"addWorkIds":["a"],"jumpToWorkId":"a","jumpToAtomId":"read","status":"active","nextPriority":{"note":"先读这本"},"preferences":{"showChineseGloss":true}}` | `{"playlist":{"seriesId":"raz","version":1,"cursorWorkId":"a","nextPriority":{"setAt":"2026-12-15T08:00:00.000Z","expiresAfterSingleSession":true}},"extensionSuggestion":null}` |
| POST /subjects/:subjectId/playlists/:seriesId/extend | `{"expectedVersion":3,"batchSize":5}`，也可明确传 workIds 数组。默认追加建议的前五项 | `{"playlist":{"seriesId":"raz","version":4,"items":[{"workId":"a","order":0,"status":"completed"},{"workId":"b","order":1,"status":"pending"}]},"extensionSuggestion":null}` |

教材列表 GET、PATCH、POST 均返回 catalogLessons，每项含 unitId、unitTitle、lessonId、workId、atomId、title、lessonRole、sectionGroupId、practiceSetId 和 status。PATCH 或 POST 使用 `{"addItems":[{"workId":"pu1_u7","atomId":"pu1_u7:aj_42"}]}`，removeItems 和 reorderItems 同格式，重排须列全。跳转同时指定 jumpToWorkId 与 jumpToAtomId。规划顾问可用 items 指定课节。教材的顺延建议使用 suggestedItems，按课节追加。

首次写入使用 expectedVersion 0，并保留同学科其他默认启用系列及其待学内容。首次编辑目标系列时，未指定追加内容且未暂停则沿用默认待学队列。PATCH 各字段可选，removeWorkIds 删除条目，reorderWorkIds 应完整列出编辑后的作品 ID。nextPriority 为 null 时取消优先。preferences 按 MaterialPreference 合并，可设 autoPlayAudio、showChineseGloss、videoPlaybackMode 及跟踪开关。

**POST /advisor/chat**　用 fetch POST 流式读取 text/event-stream。请求 `{"learnerId":"lin","subjectId":"english","sessionId":"plan1","text":"追加一本读物"}`，追问可带 clarificationResponse。透传 DSH 事件，服务不可用时返回 503 JSON，如 `{"error":"学习规划顾问服务未启动，您仍可直接在本页表单调整排课。"}`。用同一成员、学科和 sessionId 预览及确认。

| 方法和路径 | 请求示例 | 响应示例 |
|---|---|---|
| GET /advisor/proposal | `?learnerId=lin&subjectId=english&sessionId=plan1` | `{"sessionId":"plan1","preview":{"valid":true,"issues":[],"basePlaylistVersions":{"raz":3},"changes":[{"seriesId":"raz","baseVersion":3,"added":[{"workId":"b","title":"A Dog"}]}]}}` |
| POST /advisor/apply | `{"subjectId":"english","sessionId":"plan1","expectedBaseVersions":{"raz":3}}`，建议回传预览版本 | `{"playlists":[{"seriesId":"raz","version":4}]}` |

### 线下进度

| 方法和路径 | 请求示例与参数 | 响应示例 |
|---|---|---|
| POST /offline/paper-checkin | `{"workId":"a","atomId":"read","stuckConceptIds":["cat"],"stuckPolarity":"hesitation_or_hint"}`，仅 workId 必填。可带 note、completedAt，卡点也可用 confirmed_gap | 201 `{"ok":true,"workId":"a","atomId":"read","recordedStuckCount":1,"companionQuickCheckUrl":"/companion.html?mode=planned&inputKind=camera&workId=a&atomId=read&checkinId=paper-checkin%3A1&title=A&seriesId=raz"}` |
| POST /works/:workId/external-completion | 作品 ID 取自路径，其余参数同下 | 同下 |
| POST /offline/external-completed | `{"workId":"video","atomIds":["watch"],"note":"已在线下看完"}`，省略 atomIds 时记录整部作品 | `{"workId":"video","atomIds":["watch"],"status":"external_completed"}` |

两个接口均支持传 `{"completed":false,"resetCompleted":true}` 将平台已完成的课节标回 `not_started`。可用 `atomIds` 指定课节，`/offline/external-completed` 还需在请求体传 `workId`。

外部完成只更新进度及已有待学列表，不把未观看视频加入可引用素材池。

## V09 横向学情

completedPaperCount 统计窗口内完成的试卷，paperAccuracy 为其中答对题数除以已答题数，无已答题时为 null。未做的选做卷不影响正确率。概念时间线包含 kind 为 exercise_set 的作答记录。

| 方法和路径 | 请求示例与参数 | 响应示例 |
|---|---|---|
| GET /subjects/:subjectId/analytics | `?learnerId=lin&window=7d`，默认 7d，也可 30d 或 all | `{"window":"7d","decisionCards":{"gapCount":1,"items":[{"conceptId":"dog","displayText":"dog","strongStatus":"cross_day_extracted_stable","weakStatus":"unknown","inExposedPool":false}]},"seriesSummary":[{"seriesId":"raz","cursorWorkId":"b","cursorTitle":"Big Cats","periodCompletions":2,"quizzedWorks":1,"quizCoverage":0.5,"independentAccuracy":0.5,"activeGapCount":1,"completedPaperCount":1,"paperAccuracy":0.75}]}` |
| GET /subjects/:subjectId/concepts/:conceptId/tristate | `/subjects/english/concepts/cat/tristate?learnerId=lin` | `{"conceptId":"cat","dimensions":[{"skillDimension":"decoding_reading","teachingObjective":{"required":true,"requiredBySeriesIds":["raz"]},"masteryEvidence":{"status":"unstable"},"reviewState":{"pool":"review_queue"}}],"timeline":[{"kind":"lookup","workId":"a","seriesId":"raz","at":"2026-12-15T08:00:00Z","data":{"surfaceText":"Cat"}}]}` |
| POST /subjects/:subjectId/analytics/generate-targeted-practice | `{"conceptIds":["cat"],"skillDimension":"decoding_reading","title":"读词练习"}`，仅 conceptIds 必填 | `{"bankId":"target-5b07246a-f285-431f-8bf9-eb6f3808287b","title":"读词练习","questionCount":1,"bankUrl":"/api/practice/banks/target-5b07246a-f285-431f-8bf9-eb6f3808287b.json","launchUrl":"/practice/?bankId=target-5b07246a-f285-431f-8bf9-eb6f3808287b"}` |

期间完成按作品去重。覆盖率为有小测的作品数除以完成作品数，独立正确率只计算独立作答，分母为零时返回 null。小测统计从记录单条目作答明细后开始。专项练习使用图谱中有题干、文字选项和答案的可用题目，排除未接触的动画。直接打开 launchUrl 启动练习。

## V10 设置与开发调试

| 方法和路径 | 请求示例与参数 | 响应示例 |
|---|---|---|
| GET /settings/providers | 无参数 | `{"semanticMode":"rule","llm":{"model":"gpt-4o-mini","hasApiKey":false,"ready":false},"vision":{"provider":"openai","hasApiKey":false},"asr":{"provider":"openai","hasApiKey":false},"tts":{"resolvedProvider":"openai","voice":"alloy","hasApiKey":false},"realtime":{"readiness":"coming_soon","hasApiKey":false}}` |
| PUT /settings/providers | `{"semanticMode":"llm","llm":{"model":"gpt-4o-mini","apiKeyEnv":"OPENAI_API_KEY"},"tts":{"provider":"openai","mode":"remote","voice":"echo","apiKeyEnv":"OPENAI_TTS_API_KEY"}}` | 同 GET，如 `{"semanticMode":"llm","tts":{"resolvedProvider":"openai","voice":"echo","hasApiKey":true,"ready":true}}` |
| POST /settings/tts-preview | `{"text":"Hello, Lin!"}` | 返回音频字节，如 audio/mpeg，X-TTS-Provider 标明厂商。未配置返回 503 |
| GET /debug/traces | `?sessionId=s2&debug=1`，也可用请求头 `x-debug-drawer: 1` 代替 debug 参数 | `[{"sessionId":"s2","kind":"companion","redacted":true,"toolCalls":[],"systemPrompt":"[redacted]"}]`，未打开调试返回 403 |

PUT 按字段合并。semanticMode 取 rule 或 llm。模型配置可写 model、baseUrl、apiKey、apiKeyEnv、clearApiKey。llm 使用 OpenAI 兼容接口，vision、asr、realtime 可指定 openai 或 doubao。TTS 支持 OpenAI 与豆包 Seed-TTS 3.0，provider 可用 auto、openai、doubao，mode 可用 auto、remote、browser，另可设 voice。密钥只写入，不回显。hasApiKey 表示存在凭据，ready 表示本地配置就绪，均不保证上游连通。
