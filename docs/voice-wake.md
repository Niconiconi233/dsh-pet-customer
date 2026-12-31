# 语音唤醒（Wake Word）设计草案

> 状态：**已实现第一版**（2026-12-30）。宿主服务/路由、网页端与桌面小窗端唤醒、自动断句识别发送、
> 聆听动画、设置页「语音唤醒」卡片均已完成；全量测试与独立模式端到端验证通过。实现要点与偏差见文末「实现状态」。
> 目标：为 dsh-pet 新增**纯本地**唤醒词监听：说出唤醒词「大肥鱼」→ 宠物切到「聆听」动画
> → 自动录音、自动断句 → 后台识别 → **自动作为消息发送**给宠物 → 回复照常走气泡 / 语音。
> **全程不打开对话窗，不出现输入框。**

## 1. 体验目标（已确认）

1. 用户对桌宠说「大肥鱼」。
2. 宠物立刻切到「聆听」动画并保持（循环播放），同时开始录音；**不弹对话窗、不弹输入框**。
3. 用户继续说完 → 检测到静音尾段自动结束录音（无需按键）；最长录音兜底自动结束。
4. 录到的音频交给宿主现有 ASR（`POST /voice/hear`）→ 文字。
5. 文字**自动**作为一条消息提交（`POST /chat`）：写入记忆、生成回复（人设/模型/环境背景与现有对话完全一致）。
6. 回复按现有链路展示：气泡 + 可选语音播报（`voiceEnabled`）+ 对话配图/动作联动。
7. 聆听动画在“录音结束”时恢复为正常动画（随机链 / 工作状态）；之后回复气泡照旧。
8. 未开启功能时不申请麦克风、不启动任何监听；开启由用户在设置页点击触发授权。

## 2. 引擎选型

| 候选 | 结论 | 理由 |
| --- | --- | --- |
| **sherpa-onnx KWS** | ✅ 选用 | Apache-2.0；离线 CPU 推理；官方提供 Node 原生包与 WASM；中英双语 KWS zipformer 模型；**自定义唤醒词无需重训练**，只改 keywords 文件 |
| Porcupine (Picovoice) | ✗ | 需 AccessKey，商业授权不利于开源分发 |
| openWakeWord | ✗ | 中文支持不成熟，自定义需训练 |
| Vosk | ✗ | 模型偏大，唤醒场景不如专用 KWS |
| Web Speech API | ✗ | 方案 2，依赖浏览器与网络，已排除 |

推荐模型：`sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20`（中英双语）
或中文专用 `sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01`。

- 体积：int8 权重约 5–6MB（fp32 约 13MB）；chunk-8 约 160ms 延迟，chunk-16 约 320ms。
- 关键词格式（wenetspeech 模型示例）：`d à f éi y ú @大肥鱼`；token 以模型 `tokens.txt` 为准。
- 中文短语 → 拼音 → token 拆分用拼音库（如 `pinyin-pro`），逐 token 校验存在于 `tokens.txt`；
  默认唤醒词「大肥鱼」预生成 keywords 文件，自定义词后续开放输入并现场生成。
- 上线前确认模型许可证与再分发条款，记录下载源 sha256。

## 3. 架构：宿主侦测 + 渲染端采音

沿用仓库现有分工（ASR/TTS 在宿主、麦克风采集在端侧）：

```
dsh-pet 客户端（DSH 页面 / 独立模式页 / 未来桌面 helper）
  ├─ AudioContext 16kHz 单声道采集
  ├─ 常驻：每 ~160ms 一帧 PCM16 → POST /dsh-pet-7340/wake/audio?session=…&pet=…
  │        └─ 返回 { hit: true, keyword: "大肥鱼" }
  └─ 命中 → 切聆听动画（本地卡片句柄）→ 进入“自动聆听会话”

自动聆听会话（全部在客户端编排）
  ├─ 录音：保留 ~600ms 前摇缓冲（Pre-roll）→ 命中前的最后一段音频不丢
  ├─ 端点检测（VAD）：能量门限 + 尾静音 ~700–900ms；最短语音 300ms；最长 20s 兜底
  ├─ 结束 → 拼 WAV（16k 单声道 PCM16）
  ├─ POST /voice/hear {audio: base64} → 文字
  ├─ 去掉开头的唤醒词（ASR 可能把「大肥鱼」也转出来）
  └─ POST /chat?pet=<id>&surface=any {text} → 回复由宿主写入 say 叶子 → 气泡/TTS/动画照旧

dsh-pet 宿主 (Node)
  ├─ sherpa-onnx-node KeywordSpotter（动态 import）
  ├─ 会话表：sessionId → { stream, lastFrameAt, petId }
  ├─ 模型管理：$DSH_HOME/dsh-pet/wake-model/<model>/（首次启用时下载，带校验）
  └─ 路由：/wake/audio、/wake/model/download、/wake/status（详见 §6）
```

为什么不在浏览器里直接跑 WASM or 不在宿主采音：

- 宿主一份实现即可覆盖 dsh web、DSH 桌面应用主窗口、未来独立模式与桌面小窗；
- 模型与运行时不必塞进客户端 bundle；与 `/voice/hear`（端采音 → 宿主识别）的结构一致；
- 宿主没有跨平台麦克风采集能力（渲染端 `getUserMedia` 最稳），所以采音留在渲染端。
- 备选：`@sherpaw/kws`（Apache-2.0, 自带 WASM）可作为“纯浏览器”形态的后续替代。

## 4. 聆听动画

- **仓库现有 115 段素材里没有名为「聆听」的动画**。最接近的现有素材是
  `工作状态-原地踱步张望`（等待档，原地张望）与 `工作状态-思考冒泡`（思考）。
- 设计成可配置：在条目级 `animations.events` 里新增可选键 `listen`：
  ```jsonc
  "animations": {
    "events": {
      "listen": ["工作状态-原地踱步张望"]
    }
  }
  ```
  默认配置给上（占位）；未来用素材链生成一段 `聆听.webm` 后，把名字换成 `"聆听"` 即可，
  无需改代码（名字即素材文件名）。宠物种类（pet pack）没写 `listen` 时回退到
  `events.workStatus[3]`（等待档），再回退到 `idle[0]`。
- 播放方式：**循环**播放（`setOnce(false)`），期间：
  - 停止随机链（不掷骰、不转向、不走位）与工作状态档位恢复；
  - 不弹额外气泡（用户没要求口头反馈；`say` 叶子的回复气泡不受影响）。
- 结束：录音结束（自动断句 / 超时 / 出错）时恢复：优先恢复当前非终态工作状态动画，否则回到随机链。
- 实现落点：`src/client/pet/card/animation-flow.ts` 新增“聆听”保持状态（类似 `sleep-machine` 的
  结构），`src/client/pet/card/registry.ts` 的 `PetChatHandle` 增加 `listen(on: boolean)`
  （或另建 wake 句柄表），命中时由唤醒模块调用。

## 5. 自动断句与文本处理

- **前摇缓冲（Pre-roll）**：KWS 有 160–320ms 检测延迟，用户说完「大肥鱼」紧接着说内容时，
  命中那一刻开头可能已被吃掉。因此常驻监听期间保留约 600ms 环形缓冲，命中后带上它一起录音。
- **去掉唤醒词**：ASR 文本开头若包含唤醒词（容忍标点、同音/近音），剥掉后再发送；
  剥完为空 → 视为没听到有效内容（不发送；可弹“没听清”提示，恢复动画、冷却后再监听）。
- **能量 VAD**（v1，客户端）：每帧 1024 样本（64ms），用峰值/RMS 判断：
  - 语音开始：连续若干帧能量高于门限（门限 = 噪声底噪 × 系数，或可配绝对值）；
  - 语音结束：尾静音达到 `silenceMs`（默认 800ms）；
  - `minSpeechMs`（300ms）以下视为误触；`maxListenMs`（默认 20s）强制结束；
  - 识别结果为空/失败 → 不发送，恢复动画，给出轻量提示（可配）。
- **升级路径**：v1 用能量 VAD；若误断句/漏断句明显，可换 silero-vad（sherpa-onnx 自带）在宿主侧做。
- 文本长度沿用 `/chat` 限制（超长会被拒），过长的语音片段截断或提示。

## 6. 接口草案（本机，沿用 `/dsh-pet-7340`）

| 接口 | 说明 |
| --- | --- |
| `GET /wake/status` | 模型是否就绪、配置、活动会话数（设置页显示状态用） |
| `POST /wake/model/download` | 下载并解压模型到 `$DSH_HOME/dsh-pet/wake-model/`（幂等） |
| `POST /wake/audio?session=&pet=` | body `{ pcm: base64Int16LE, end?: boolean }` → `{ ok, hit?, keyword? }` |
| `POST /wake/session/close?session=` | 主动释放会话（关开关/页面卸载） |

- 会话空闲 10 秒无帧自动回收；同一页面同一宠物复用会话。
- `sherpa-onnx-node` 动态 import，加载失败只让本功能不可用，不拖垮其它功能。
- 音频帧只在内存中处理，不落盘、不进日志。

**复用的现有接口**：`POST /voice/hear`（识别，`{audio: base64 WAV}`）、`POST /chat?pet=&surface=any`
（`{text}`，自动写记忆/生成回复/写 say/可选 TTS）。二者与输入框对话走的是同一条路，
所以人设、模型选择、环境背景、配图/动作联动、记忆全部自动生效。

## 7. 触发 / 暂停 / 冷却规则

- 命中时：
  - 若宠物在睡觉：`wakeFromSleep: true` 时先走现有 wake 动作叫醒，再进入聆听；否则忽略。
  - 打开聆听动画 → 开始自动录音会话。
  - 若上一次会话还在进行（识别/生成中）→ 忽略新的命中。
- **暂停 KWS 上报**的条件（任意满足）：
  - 自动聆听会话进行中（从命中到录音结束）；
  - 宠物正在语音播报（TTS 播放期间；复用 `shared/voice` 的播放状态，必要时补一个“正在播报”订阅）；
  - 用户显式打开对话窗/正在用麦克风（现有按住说话）；
  - 总开关关闭 / 页面卸载。
- 命中冷却：`cooldownMs`（默认 2000ms）内忽略再次命中。
- 多宠物：v1 目标 = 主宠物（`pickPetChatHandle()` 同规则：主配置第一只，否则第一个登记的）；
  多只不分别配唤醒词。

## 8. 配置与设置页

新增顶层配置段（默认关闭）：

```jsonc
"wake": {
  "enabled": false,          // 总开关；关闭时不申请麦克风
  "phrase": "大肥鱼",         // 唤醒词（v1 固定/校验中文短语，后续开放自定义）
  "threshold": 0.25,         // KWS 阈值，越高越难触发（防误触）
  "cooldownMs": 2000,        // 命中冷却
  "wakeFromSleep": true,     // 宠物睡着时是否顺便叫醒
  "silenceMs": 800,          // 尾静音自动断句
  "maxListenMs": 20000,      // 单次聆听上限
  "minSpeechMs": 300         // 短于它的语音按误触丢弃
}
```

聆听动画放在条目级 `animations.events.listen`（见 §4）。

落点：`dsh-pet/assets/config.jsonc`、`src/host/config/*`（校验/默认/合并）、`src/client/settings/defaults.ts`、
新设置卡 `src/client/settings/wake-card.ts`（挂到 `settings.ts`）、多语言文案。

设置页卡片：

- 开关（**必须在用户点击里申请麦克风**，拿到授权手势）、唤醒词输入、灵敏度、冷却、睡着是否叫醒、
  断句静音时长；
- 状态行：未启用 / 未下载模型（按钮：下载并显示大小）/ 下载中 / 就绪 / 监听中 / 已暂停（聆听中/播报中）/
  无麦克风权限 / 出错原因。

## 9. 分阶段实施

### Phase 0 · 技术验证（先做）

1. 安装 `sherpa-onnx-node`（v2.0.4，含 darwin-arm64 / linux-x64 / win-x64 等平台子包），
   下载 zh-en 3M 模型；
2. 用测试音频验证「大肥鱼」自定义关键词命中，记录 CPU/内存/延迟/误触发率；
3. 在 DSH 应用进程（Electron 的 Node 环境）里验证原生模块能加载；
4. 确认模型许可证与分发方式。

### Phase 1 · 网页 / DSH 主窗口可用（核心）

1. 宿主：`wake` 路由、模型下载/校验、KWS 会话管理、配置校验；
2. 客户端：常驻采集/上报/暂停恢复、命中派发、自动聆听会话（前摇、VAD、ASR、去唤醒词、自动 `/chat`）、
   聆听动画保持与恢复、设置卡；
3. 单测：拼音→token、配置校验、会话状态机、VAD 断句、唤醒词剥离、路由参数校验；
4. 手动验收：开启 → 授权 → 说「大肥鱼」→ 宠物切聆听动画 → 说内容 → 自动断句 → 气泡自动出现回复
   （不出现输入框）→ 动画恢复；关开关后麦克风释放；TTS 说含唤醒词的话不会自触发。

### Phase 2 · 桌面小窗与体验打磨

1. `runtime/electron-helper/wake.js`：小窗内采音 + 同一套宿主端点，命中后在本窗切聆听动画并自动录音、
   自动发送，气泡直接出现在桌面宠物旁；需要 Electron 麦克风权限（macOS TCC /
   `NSMicrophoneUsageDescription`、Electron session permission handler、electron-builder 配置）；
2. 多端协调：同一时刻只有一端在监听/采音（`wake.surface=auto`：桌面小窗在线时由小窗负责，
   否则网页负责；`display=both` 时优先小窗）；
3. 睡着唤醒、TTS 期间暂停、自定义唤醒词；
4. 独立模式（standalone）接入同一套宿主端点。

### Phase 3 · 收尾

- README / FEATURES / CONFIG 文档更新；跨平台验证；可选：silero VAD、更多唤醒词词库、
  生成正式「聆听」动画素材（素材链）。

## 10. 风险与注意事项

- **隐私**：常驻麦克风敏感，默认关闭、开启时明确提示；音频只在本机宿主内存中处理，不上云、不落盘；
  关闭即释放。
- **资源**：KWS 持续 CPU 推理，仅启用时运行，int8 + 单线程；空闲释放模型。
- **原生模块打包**：`sherpa-onnx-node` 是原生模块，npm 插件形态可直接依赖；独立桌面包
  （electron-builder）需把平台子包列入打包白名单，否则降级为“仅 DSH 插件形态可用”。Phase 0 必须验证。
- **浏览器权限与后台**：网页形态需 HTTPS/localhost；DSH 桌面应用主窗口最小化/隐藏时 Chromium
  是否持续采音需实测；不行就依赖桌面小窗形态（Phase 2）。
- **前摇/截断**：KWS 延迟可能吃掉用户紧接唤醒词后的开头字 → 用 Pre-roll 缓冲 + 剥离唤醒词缓解。
- **回声/自激**：聆听会话中与 TTS 播报时暂停上报，命中后冷却。
- **误触发**：阈值可调；唤醒词选 2–4 字、非日常高频词；设置页展示最近命中便于调试。
- **唤醒词被 ASR 误写**：剥离按拼音/模糊匹配；剥不干净时宁可把整句发出去，也不要误删正文。
- **语言范围**：v1 仅中文；英文/中英混合后续用 `en.phone` 方案。
- **许可证**：`sherpa-onnx` 及模型许可证核对后随包/下载页标注。

## 11. 已确认的决策

1. 唤醒词：**大肥鱼**。
2. 命中后：**不出现输入框和对话窗**；宠物切「聆听」动画，后台自动录音、断句、识别并发送；
   回复按现有气泡/语音链路展示。聆听动画默认可先复用「工作状态-原地踱步张望」，
   后续可换正式「聆听」素材（`animations.events.listen` 配置）。
3. 第一版范围：DSH 网页 / DSH 桌面应用主窗口；桌面透明小窗放 Phase 2。
4. 引擎：sherpa-onnx（接受原生依赖 + 首次约 5–6MB 模型下载）。


---

## 12. 实现状态（第一版，2026-12-30）

已实现：

- **宿主**：`src/host/wake/model.ts`（模型下载/校验，ModelScope 镜像，sha256 固定）、
  `src/host/wake/index.ts`（`sherpa-onnx-node@2.0.4` 动态 import、流式 KeywordSpotter 会话、空闲 10s 回收、
  配置变更自动重建）、`src/host/routes/wake.ts`（`GET /wake/status`、`POST /wake/model/download`、
  `POST /wake/audio`、`POST /wake/session/close`）。配置新增顶层 `wake` 段（默认关闭）。
- **客户端**：`src/client/wake/`（常驻采音、160ms 帧上报、600ms 前摇、能量 VAD 自动断句、
  `/voice/hear` 识别、去唤醒词、直接 `POST /chat?surface=any` 自动发送、TTS 播报期间/对话窗打开/冷却期间暂停）。
- **聆听动画**：`animations.events.listen`（默认配置 `["工作状态-原地踱步张望"]` 占位；没有专门「聆听」素材）；
  卡片句柄 `listen(on)` 驱动 `animation-flow` 进入/退出聆听（压住随机链与工作状态，循环播放）。
- **设置页**：新建「语音唤醒」自包含卡片（开关、阈值、断句静音、冷却、睡着叫醒、模型下载/状态、运行状态）。
- **桌面小窗**：`runtime/electron-helper/wake.js`（同一套流程：采音 → 宿主 KWS → 命中切聆听动画 →
  自动断句识别 → 直接 `/chat?surface=desktop` 发送，不弹对话窗）；`index.html`/`renderer.js`/`sprite/playback.js`/`events.js` 已接入。
  实测 macOS 自带 Electron 的 Info.plist 已有 `NSMicrophoneUsageDescription`。
- **音频端点受 standalone 鉴权保护**（`x-dsh-pet-token`），与其它 POST 路由一致。

与设计稿的偏差（按用户实际环境调整）：

- 用户主配置是 `"display": "desktop"`（宠物只在桌面小窗显示，网页端不渲染卡片），所以第一版**同时接了桌面小窗**，
  不再等 Phase 2。
- **监听端归属规则**（同一时刻只有一个监听者）：宠物显示档 `web` → 由网页端监听；
  `desktop` / `both` → 由桌面小窗监听。设置页状态行在非 web 时显示「由桌面小窗监听中」。
- 启用唤醒时由网页端唤醒服务自动触发模型下载（`wake.enabled=true` 且模型未就绪 → 调 `/wake/model/download`）；
  下载完成前桌面小窗的音频上报会收到 `wake-model-missing` 并自动退避重试。
- 「睡着时也唤醒」：命中时本地清睡态 + 调宿主 `POST /wake?pet=`，再进入聆听（宿主 `/chat` 的睡觉闸门要求宠物醒着）。
- 唤醒词暂固定为「大肥鱼」（`WAKE_KEYWORD_PRESETS`）；自定义可在配置 `wake.keywords` 写原始 sherpa keywords 行
  （已支持读取，尚未提供拼音转换 UI）。

未做/后续：

- 独立模式设置页的浮层采音（独立模式的宿主端点已可用；它的设置页/overlay 还没接唤醒控制器）。
- 正式「聆听」动画素材（素材链生成 `聆听.webm` 后把 `animations.events.listen` 改成 `["聆听"]` 即可）。
- 多宠物各自唤醒、英文/中英混合唤醒词、silero VAD、设置页展示最近命中日志。
- 独立桌面包（electron-builder）把 `sherpa-onnx-node` 平台子包加入打包白名单（npm 插件形态直接依赖已可用）。


## 13. 持续对话模式（2026-12-30 追加）

交互升级为一次唤醒、多轮对话，直到用户说结束词：

1. 说唤醒词「大肥鱼」→ 宿主写应答语（默认 `爸爸我在`）：`voiceEnabled=true` 时念出来，否则只在宠物头顶弹文字气泡。
2. 应答播放完（或没配 TTS 时宽限 1.5 秒）→ 宠物切「聆听」动画开始听第一句。
3. 用户说完（尾静音 `silenceMs` 自动断句）→ 识别：
   - 若命中结束词（`endPhrases`，默认 `["退下吧"]`，忽略标点空白、允许带前缀如「好了退下吧」）→ 不发给模型，
     写结束语（`byeText`，默认 `好的`；同样按 `voiceEnabled` 决定念出或只弹气泡）→ 对话结束，回到唤醒词监听。
   - 否则直接 `POST /chat` 发送 → 等回复语音播完（没配 TTS 时宽限 1.5 秒）→ 再次进入聆听。
4. 对话中超过 `conversationIdleMs`（默认 8000ms）没开口 → 静默退出对话（不发言），回到唤醒词监听。
5. 识别为空/失败/发送失败同样静默退出对话；对话期间不上报 KWS（不会把「大肥鱼」当新的唤醒）。

新增配置（`wake` 段）：`greetingText`、`byeText`、`endPhrases`、`conversationIdleMs`；设置页卡片已加对应输入框。
新增宿主接口：`POST /wake/ack?pet=&surface=` body `{ kind: "greeting" | "bye" }` —— 写说话叶子（`anim:false`、
`duration:5000`）；只有 `voiceEnabled=true` 且 `surface=web|desktop` 时才带 `voiceTo`（念出来）。
音频只在内存中处理；应答/结束语固定文案不经过模型，也不写入对话记忆。


## 14. 点击开启的监听窗口（2026-12-31）

此后不再「启用即常驻监听」：

- `wake.enabled=true` 只表示功能可用；启动后处于「待命」，不申请麦克风、不上报音频（模型仍在后台准备）。
- **点击宠物**（桌面小窗或网页端卡片；显示档 web → 网页端，desktop/both → 桌面小窗）→ 开始 / 延长一个监听窗口
  `wake.armTimeoutMs`（默认 30000ms，范围 5000–300000ms）：立即开始采音并上报 KWS；状态行显示「监听中」。
- 窗口内没听到唤醒词 → 到期自动停止采集、释放麦克风，回到「待命」。到期后再点宠物可重新开始。
- 听到唤醒词 → 进入对话（窗口视为结束）；对话结束（结束词 / 识别失败 / 空闲超时等）后同样停止采集并回到「待命」，需再次点击。
- 待命状态在设置页「语音唤醒」卡片显示为「待命（点击宠物开始监听）」；新增 `wake.armTimeoutMs` 配置项与卡片输入框。
- 实现：网页端 `client/wake` 导出 `armWake()`，由 `pet/card/runtime` 的点击回调调用；桌面小窗 `runtime/electron-helper` 把 `wakeCtl.arm()`
  挂到 `window.__dshPetWakeArm`，由 `sprite/input.js` 的普通点击（非拖拽、非呼出快捷键）触发。
