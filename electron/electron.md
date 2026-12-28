# Electron 速查

## 职责与目录

负责应用窗口、托盘、系统快捷键、设置持久化、本地 API、离线缓存、歌词版本及应用更新服务生命周期。Vue 渲染进程通过 preload 白名单调用系统能力。

- `services/`：具有独立生命周期的主进程服务。

## 重要文件

- `main.js`：应用入口，编排启动、窗口、托盘、IPC 和退出清理。
- `trayPanel.html` 和 `trayPreload.js` 提供 Windows 托盘右键面板和独立桥接。曲目区域打开主界面，进度只读，播放与切歌复用播放器指令。「歌词与悬浮窗」按平台能力展示开关和找回入口，锁定时显示解锁。Esc 逐级返回，失焦收起。其他平台及 Windows 面板不可用时采用分组的系统菜单。
  两页并排滑动，退出页立即设为 `inert`。标题和歌手交替淡入淡出，封面只接受当前请求的加载结果，无封面时唱片随播放旋转、暂停时停止。面板通过 `motion-on` 和 `motion-off` 同步系统动态偏好，减少动态时直接切换状态。
- 使用统计跟随本机已保存的授权。主窗口手动打开、重新激活或已确认音源的可听时间向前推进时记录当日活跃。Windows 登录启动使用专用参数，macOS 读取登录启动标志；自动展示首屏本身不计。主窗口顶层可通过固定 IPC 查看和清空待发队列。
- `preload.js`：通过 `contextBridge` 暴露 `electronAPI`、`settingsAPI`、`loadingAPI`、`desktopLyricAPI`、`islandLyricAPI` 与 `taskbarLyricAPI`；事件订阅隐藏 Electron event 并返回解绑函数，`electronAPI.updates` 提供固定的更新操作及状态订阅；`waitForBackend()` 与 `notifyReady()` 仅桥接固定的启动就绪频道。`onAppNotice()` 订阅统一通知，独立歌词窗口仅通过 `reportNotice()` 转发有界纯文本。
- `settingsStore.js`：设置默认值、Schema 补全、导入导出、自启协调与串行原子持久化。
- `backgroundImage.mjs`：管理图片 ID 校验、大小上限和 `bk-background://image/` 资源地址，渲染与主进程共用。
- `audioEffectsConfig.cjs`：音频效果偏好白名单，限定插件链/搜索目录数量与字段；缓冲限定 64/128/256/512ms，旧设置与非法值回退 128ms，与主设置存储共用规范化入口。
- `builtinAudioEffects.cjs`：内置 EQ、混响和延迟目录，提供参数范围、出厂预设、私有实例快照校验及频谱数据限制。
- `audioVisualizerConfig.cjs`、`audioVisualizer.html`：规范化可视化窗口偏好和有界绘图帧，独立透明页面与应用内预览共用 `audioVisualizerPlot.mjs`。可视化主题只接收指定的色值、字体和圆角，不传输样式表。
- `audioVisualizerPlot.mjs` 绘制双声道 RMS、采样峰值、对数频谱和带相关度的立体声相位图。频谱缓存网格，固定 −96 dB 下限，灵敏度改变显示上限。平滑度控制相邻频带的加权和帧间跟随速度，曲线使用单调三次插值。定格和系统减少动态效果时跳过帧间过渡。
- `autoLaunch.js`：封装 Windows/macOS 登录启动设置；不支持的平台返回明确的状态或错误。
- `logger.js`：主进程日志入口，规范启动、播放、API、渲染退出及告警错误记录。默认 `info`，`BK_LOG_LEVEL` 或 `DEBUG` 可调整控制台级别。
- 后端 `auth.check` 只接收固定路由、数字错误码、请求来源、设备变化标志和会话判定结果。日志及导出不包含账号、设备原值或凭证。
- `logJournal.js`：异步写入 `userData/diagnostic-logs/`，有界保留当前和上次会话并生成 UTF-8 导出快照。
- `loading.html`：启动进度窗口，通过 `loadingAPI` 接收真实进度和状态；阶段文字以可取消的 WAAPI 动效切换，进度和 spinner 独立更新。
- `desktopLyric.html`：独立透明歌词窗口，通过 `desktopLyricAPI` 接收歌曲、歌词、毫秒时间、真实播放状态、显示设置及错误；显示当前原文与翻译或下一句，提供播放、字号、样式、翻译、锁定、关闭及缩放控件，保留动画反馈与减少动态支持。
- `islandLyric.html`：贴顶黑色凹口与浮动歌词两种模式；默认左 Logo、中间单行歌词、右封面，支持双行、歌曲信息及左右内容自定义。两种模式默认可双击歌词区域恢复主窗口，关闭双击后大陆模式鼠标避让且穿透。浮动模式通过点击、右键或键盘展开播放控制并支持拖动。固定 `islandLyricAPI` 接收已确认播放快照。逐字/横移从实际音频锚点按播放倍率逐帧插值，单次授权最多 300ms，重复采样不续期；暂停、缓冲、跳转、换曲与重开冻结或重置，只有新推进采样恢复时钟。系统减少动态关闭装饰过渡，保留准确高亮，卸载取消帧和订阅；显示时间不写回播放器。
- `volumeControl.mjs` 供浮动灵动岛和 Vue 音量控件共用喇叭手势、声波档位和百分比校验。灵动岛展开后单击喇叭静音，按住上下拖动时保留指针捕获，右键或点击百分比在原控制栏内输入数值。
- `lyricLineMotion.js`：桌面和灵动岛共用的自然换句动效。先记录可见行的位置，再让预览从原行位缓动接唱、新预览从裁剪区下边缘进入、已唱行向上退出。退场行保留换句时的横移与逐字样式，动画完成或取消时清除。

灵动岛的 `showTrackProgress` 默认关闭，启用后从同一个音频锚点计算整曲进度。大陆贴顶模式沿顶部从左向右，浮动模式从顶部中央顺时针绕可见圆角外框，展开和缩放时沿用同一播放比例。当前与上一首已完成曲目分别取封面主色；封面缺失或无法取样时使用备用色。主进程依据已确认的播放实例区分自然续播与手动切歌，独立缓存灵动岛的上一首完成曲目并在重开时重放。自然续播在原轨迹上覆盖底色，单曲循环前沿加亮。已确认手动切歌或停止时清除底色，暂停、跳转和换音质沿用当前播放实例。

## 核心流程

桌面歌词按已保存的锁定状态创建，灵动岛按已保存的模式创建。锁定或模式切换需要改变可聚焦性时，`setLyricWindowFocusable` 在 Windows 先隐藏可见的辅助窗，再设置焦点属性并保持任务栏跳过该窗。原显隐策略决定是否用 `showInactive()` 恢复显示。播放会话保存沿用已生效的窗口状态。

Windows 灵动岛服务将真实按下、应用激活变化和失焦合并为一次置顶恢复。`island-lyric:raise` 只接受灵动岛顶层页面，主进程对仍可见的窗口无激活恢复层级，并重新同步光标命中。

- `taskbarLyric.html`：Windows 任务栏紧凑歌词，消费与桌面/灵动岛一致的歌曲、毫秒时间及播放状态；支持单双行、翻译音译、原文位置、对齐、字体缩放、逐字填亮、换句过渡、歌曲信息、封面/Logo 及播放控制。隐藏停止绘制，重开重放暂停快照，内容高度独立计算避免原生尺寸反馈增长。
- `taskbar-lyric:*` 设置查询及启停仅接受主窗口顶层 frame；播放控制、内容尺寸与 ready 仅接受当前歌词窗口顶层。无通用脚本或 HWND 桥接，尺寸只是有界建议；启用只在设置成功后生效，退出阻止迟到写入重建窗口，关闭等待原生资源释放。主窗口通过 `electronAPI.taskbarLyric` 获取能力、显示器与实际嵌入/回退状态；非 Windows 不创建任务栏窗口。

1. 主入口先获取 `app.requestSingleInstanceLock()`。重复进程退出，已有实例处理 `second-instance` 并恢复最小化或托盘隐藏的主窗口、聚焦，渲染进程已崩溃时重载同一窗口。首次启动期间先恢复加载窗口，初始化流程负责创建主窗口。退出或安装保存期间忽略激活。
   `app.whenReady()` 创建加载窗口和托盘，初始化设置后并行启动本地 API 与主窗口。渲染入口并行初始化设置与等待当前 API 的 HTTP 就绪，10 秒截止时解除等待。主窗口顶层页面挂载后的首帧通过 `renderer:ready` 显示窗口并关闭加载窗，退出中忽略就绪。启动期间的播放指令暂存到渲染就绪后发送。
   播放期间保留后台定时器，`watchMainWindowDisplay` 依据原生窗口显隐与最小化状态，通过 `electronAPI.onWindowVisibility` 向主页面发送布尔值。显示、聚焦、移动或调整尺寸结束、恢复响应、唤醒、解锁、GPU 变化及切歌时合并调用 `webContents.invalidate()`。只重绘已就绪且可见的窗口，隐藏、导航和退出取消待执行任务。异常退出的 GPU 进程以 `gpu.exited` 记录原因及退出码。
2. 渲染进程经 preload 请求设置或系统能力，主进程执行后通过 IPC 返回结果或广播更新。
   `electronAPI.storeBackgroundImage()` 仅接受主窗口顶层提交的有界 WebP 副本。主进程原子写入 `userData/background-images/`，返回内容 ID，`bk-background` 按该 ID 提供图片显示。主窗口顶层可通过固定 IPC `background-image:read-for-sampling` 按 ID 取回已保存的 WebP，用于在 Chromium 中采样。服务沿用 16 MiB 文件限制，拒绝无效 ID，并在文件缺失或格式校验失败时返回空结果。
   系统操作及三个独立歌词窗口的结果统一通过 `app:notice` 交给主窗口 Fue 通知。`app:report-notice` 只接受当前歌词窗口顶层文档，字段白名单为 id/title/message/type，长度分别限定 80/120/2000 字符，拒绝未知类型及额外字段。主窗挂载前最多缓存 20 条，同 id 替换，`renderer:ready` 后排空；错误或警告找回隐藏/最小化主窗，已可见时不抢焦点。
   安装、关闭方式等业务确认经 `electronAPI.appDialog` 交给全屏 `AppDialog`。主进程按随机请求 ID、窗口与顶层文档匹配回执，只接受所列操作和布尔复选框值；主页面重载、崩溃、销毁、开始安装准备或退出时取消待确认请求。
   设置初始化失败或本地 API 端口持续冲突时，通过 `getStartupFailure()` 只挂载 Fue 通知根。渲染进程在后端就绪等待失败时重新读取启动状态。用户关闭或调用 `quitAfterStartupFailure()` 沿既有清理退出。错误界面 15 秒未就绪或页面加载失败时退出，退出清理缓存通知与等待计时器。
   日志会话先于设置和本地 API 初始化。`electronAPI.logs` 的导出只接受当前主窗顶层应用文档和固定会话选项，主进程先冻结快照，再打开从属主窗口的系统保存框。对话框返回后核对原文档及退出状态，使用同目录临时文件原子发布。应用内部日志目录拒绝作为导出目标。文件写入失败时当前日志仍可从内存导出。
   当前和上次会话各保留最近至多 5 MiB，上次会话从最后写入起保留 7 天。当前日志平时异步批量追加，达到上限时分批丢弃旧记录。启动时从完整日志行恢复上次会话并清理内部暂存文件，正常退出排空等待写入的记录。快照含版本、平台、架构、时间范围、来源和事件。错误详情限定为类型、错误码、状态、原因和应用内堆栈位置，诊断文件不收录自由文本和数据对象。
   `electronAPI.audioEffects` 提供固定音效操作、状态订阅和一次性 MessagePort 连接；PCM 直达 Utility Process。初始化注册具备 CORS/流式能力的 `bk-audio`，只接受内存中已授予的媒体租约；重载/崩溃/关闭释放租约及音效连接，退出等待原生宿主关闭。原生二进制按当前平台/架构从开发目录或 `resources/audio-effects/` 加载，缺失时明确报告不可用。
   `audio-visualizer:*` 只接受当前主窗口顶层提供设置、主题及绘图数据。独立可视化窗口通过 `audioVisualizerAPI` 订阅绘图和可见性状态，并以当前顶层窗口身份关闭。播放器清空时推进状态版本，丢弃上一首歌的旧帧。托盘支持打开、关闭、解锁及找回。原生 Wayland 会话提供应用内预览。
3. 播放器上报歌曲、播放状态、歌词及毫秒时间，主进程更新托盘、Windows 任务栏预览按钮并转发给桌面歌词。
   托盘面板只在可见时接收曲目信息、播放进度、精简主题和窗口状态。仅当前面板的顶层文档能发送固定动作。安装准备、主窗口重载及退出时关闭面板，托盘退出沿用快速更新交接与统一清理。
   主窗口播放时关闭后台动画与定时器节流，确保最小化后的交叉淡化和自然续播及时完成；暂停、清空歌曲、重载或崩溃后恢复节流。策略复用已验证的播放器状态通道，不接受其他窗口或子 frame 控制。
   主进程缓存歌曲 `trackId`、歌词、毫秒时间、总时长与播放倍率；窗口 ready/重开时按设置、歌曲、歌词、时间、播放状态顺序重放。时间桥接只转发规范化的 `advancing/playbackRate/discontinuity`，旧快照重放明确禁止推进，收到新音频采样才恢复插值。确认换曲清空旧内容，空歌曲清空快照，同一身份元数据更新保留歌词；带过期身份的歌词与时间上报被拒绝。
   `updateTaskbarButtons()` 用 `setThumbarButtons()` 设置上一首、播放/暂停、下一首，复用 `broadcastPlayerControl()`，不还原或聚焦窗口。图标从开发 `public/taskbar/` 或生产 `dist/taskbar/` 读取并缓存；原生更新失败仅记录警告，下次显示或状态变化重试。
4. 初始化设置后应用网络策略并创建更新服务。更新服务按需启动 Electron Utility Process，通过 Chromium 网络栈执行检查、下载和校验。主进程对自定义加速源显示地址与用途，只有确认后的配置才交给更新服务。开发入口为 `electron/services/updateWorker.cjs`，打包通过 extraResources 加载 `resources/updater/updateWorker.cjs`。
5. `performApplicationCleanup()` 复用一个清理 Promise。释放窗口定时器、设置订阅、更新进程、快捷键、附属窗口、后端和托盘后，才允许正式退出。
   主窗口获焦时释放系统级快捷键，让文本框和按钮使用正常键盘操作。失焦后重新注册启用的绑定，向主窗口分派动作。系统全屏通过固定的窗口 IPC 切换。
6. Windows 打包版非阻塞启动每 PID 安装退出管道。安装器明确请求后，向就绪主窗口发送带随机 requestId 的保存准备通知；仅原顶层 frame 的当前回执可被接收。保存成功并发送管道确认后正常退出，重载、崩溃、断开或超时取消请求，清理时关闭管道。
7. 初始化独立离线缓存服务，读取已提交的 `download.offlineCachePath`，空值使用 `userData/offline-playlists/`；开发 Worker 位于 services，打包 Worker 从 `resources/playlist-cache/playlistCacheWorker.cjs` 加载。设置成功广播后 configure；退出先等待进行中的目录迁移，再停止 Worker，后台缓存故障不阻断窗口与在线播放。
   `bk-cache` 的受租约保护资源支持 Fetch，供独立尾静音分析读取完整文件；`playlistCache.onSourceReady` 仅转发当前账号代次已完成保存的音源标识。分析源按需提供校验后的内容版本与有界音频元数据，不公开本机路径，不改变普通取源开销。
   离线缓存可复用同一首歌当前 `bk-audio` 的完整播放流。主进程绑定租约、账号、曲目与 URL，Worker 独立确认完整音源授权并校验写入字节。可见封面共用下载任务，成功后由 `bk-cache` 展示。迁移时前台歌曲的可选精确缓存读取和歌词读取可以立即回到在线路径。

8. 歌词库服务固定使用 `userData/lyric-library/`，独立管理曲目的在线原文、编辑副本及选中版本；已提交设置控制读取、自动保存阈值及后台更新。关闭管理保留文件，修改通知带歌曲 hash、revision 和 online/edit/select 原因；退出失效未发布写入并等待队列清理。
9. 歌曲下载服务在缓存与歌词库就绪后创建，Worker 位于开发 services 或打包 `resources/music-download/`，标签库从 app.asar 生产依赖解析。通过缓存 set-session 同步账号，读取选中歌词和私有缓存租约；退出先等待下载停止，再关闭歌词库与缓存。

## 设置保障

- `custom.disableDynamicCursor` 默认关闭。preload 读取初值并接收保存成功的偏好广播，在各窗口应用用户优先级的指针规则；通知区的 Shadow DOM 采纳同一根标记。

- `setSettings()` 将整个事务串行执行；合并基于最后成功的缓存，原子落盘成功后才更新缓存和通知订阅者。
- preload 的 `settingsAPI.patch()` 固定桥接 `settings:patch`，仅接受当前主窗口顶层且退出期间拒绝；主进程事务合并局部编辑。`settingsAPI.set()` 保留整份替换语义。
- 写入失败保留旧缓存，清理临时文件，后续事务仍可继续；已调整的系统自启状态尝试恢复。
- `ensureSchema()` 补全默认字段，拒绝任意层级的 `__proto__`、`constructor`、`prototype`。
- `software.promptBeforeClose` 默认 true，旧配置或非法类型补 true；`minimizeToTray` 保留原布尔字段，非法类型回退 false。关闭询问勾选“不再提示”时以部分事务保存两项，成功后才隐藏或退出，失败留窗并提供重试提示。
- `playback.restartOnPreviousNearEnd` 默认 false，与渲染侧一致只接受布尔 true 开启末尾上一首重播；旧配置及非法导入值回退 false，沿已有串行设置事务持久化。
- `playback.volumeCurveEnabled` 默认 false，仅接受布尔 true 启用音量曲线，随设置备份导入导出。单独更新 `session.playbackState.volume` 时合并到最新会话。
- `fullscreenLyrics` 的轮盘开口、弧度、换句节奏与间距随设置备份。双端 `normalizeFullscreenLyrics()` 校验枚举、数值范围和步长，缺省采用 54°、轻快、120% 间距，保留已保存的有效选择。
- 损坏 JSON 在回退默认值前备份；设置位于 Electron `userData` 下，不写入项目目录。
- 导出设置省略本机播放会话、缓存路径及使用统计授权，并拒绝覆盖程序正在使用的设置文件。导入在设置事务中保留本机缓存路径和授权，文件未携带 `session` 时保留最近提交的播放会话，旧备份中明确携带的会话仍可导入。
- `custom.themePackages` 与其他设置共用持久化；theme IPC 从 `src/themes/themeCatalog.mjs` 共用校验，过滤损坏包，选择主题仅写主题字段。旧 auto 名称兼容为 system，打包包含共享目录与 JSON 清单。
- `desktopLyrics` 沿同一原子事务保存字号、主题、锁定、`bounds` 及桌面显示/行为/样式偏好；双端 Schema 规范化全部字段，主进程复用 `normalizeDesktopLyrics()` 白名单剥离 bounds 后发送显示快照。全局 `playback.showTranslation` 保留，桌面 `hideTranslation` 仅额外抑制桌面翻译与音译。窗口设置 IPC 校验顶层发送方和枚举/布尔值，返回保存结果，仅成功偏好生效，失败重放已提交快照并显示可重试反馈。
- `islandLyrics` 双端规范化启用、模式、显示器与位置、双击打开主窗口、Logo/双行/岛内隐藏翻译与音译/歌曲信息、字体/粗体/逐字高亮、三种颜色、透明度、缩放及隐藏策略；默认禁用、mainland、跟随主屏、单行、左 Logo/右封面。双击默认开启，未播放自动隐藏延时默认 20 秒并限定为 0–3600 整秒。字号限定 14–40，缩放 .5–2，整体不透明度 .2–1，背景不透明度 0–1，位置仅保留有限整数，字体及颜色严格过滤。
- 设置页、托盘与窗口关闭沿同一设置事务，保存失败保留原窗口及可见重试反馈。普通会话广播不重开失败窗口；显式找回先排空设置草稿，复用或重新创建窗口并预览 3 秒，单次启用共用设置广播的打开 Promise。翻译继续共用 `playback.showTranslation`，岛内 `hideTranslation` 不改变其他视图，不另存播放状态或歌词。左右内容预设只修改 leftContent/rightContent，不重复保存预设名。
- 窗口位置/尺寸在移动和缩放后以 300ms 防抖串行保存，关闭和退出排空同一队列；失败保留最近位置供重试并通过 `desktop-lyric:error` 提示。外部导入/恢复立即应用新位置，取消尚未执行的旧写；已进入事务的旧写完成后补回最新接受的位置，自写广播不拉回正在拖动的窗口。`bounds` 默认 null，合法值只保留有限的 x/y/width/height；创建与显示器变化时夹紧到可用工作区，默认主屏下方 800×200，最小 420×180。
- 主题包可选 `desktopCss` 由主进程经共享目录校验和编译，再沿原显示偏好通道发送 `appearance`（视觉令牌与窗口限定 CSS）。独立 HTML 整份替换令牌/style；普通偏好消息缺少该字段时保持外观，切回无桌面 CSS 的主题发送 null 清除。异步解析按窗口身份与设置代次拒绝旧结果，保留经典/渐变/简约模式和现有隔离设置。
- `playback.quality` 沿既有设置事务持久化，默认字符串 128，Schema 与渲染侧一致只接收 128/320/flac/high，旧配置补全、非法值回退；不持久化或伪造当前歌曲的有效音质。
- `software.updates` 仅保存 `autoCheck`、`autoDownload` 和 `channel`，默认 true、false、stable，渠道限定 stable/beta；旧配置与非法导入值按同一规则补全。成功提交的设置广播才调用更新服务 `configure()`，不保存下载进度、文件路径或安装开关。
- `download.offlinePlaylistCacheEnabled` 默认 true，`cacheSizeIndex` 限定 0–5（2048/4096/6144/8192/10240MB/无限制），`concurrentDownloads` 为 1–10，默认 3；原预留下载目录与缓存路径保持兼容，不作为离线服务目录来源。
- `download.offlineCachePath` 默认空，仅迁移专用的 `setOfflineCacheDirectory()` 可在文件复制校验完成后串行原子保存；普通设置草稿、导入和重置保留最近已提交的路径，避免改变配置却未迁移文件。该事务不触发自启等无关系统操作，Windows 文件短暂占用时有限重试原子替换，持续失败保留原设置。
- `playback.syncPlayHistory` 默认 true，双端仅接受布尔值；已提交设置控制登录账号的真实听歌记录同步。
- 文件下载使用 `download.downloadPath` 和 `concurrentDownloads`，新增 quality 默认 follow（另选 128/320/flac/high）、embedMetadata/embedCover/saveLyrics 默认 true；非法导入值补默认。原生下载目录选择只返回父级设置草稿，保存成功后生效，不走缓存目录迁移事务。
- 桌面歌词替换数组或歌曲身份时重置行索引，时间消息保存实际音频位置与可推进状态；只在明确可播放时以倍率逐帧插值，单个采样最多延伸 300ms，重复采样不延长截止时间。暂停、缓冲、seek、换源和重开立即冻结或重置，细小消息抖动不撤回已开始的自然换行；所有插值仅控制歌词显示，不写回播放进度。首帧、暂停重开、前后跳转和同文重复句均从绝对时间重算所有字素，歌词以纯文本创建 DOM，保留 Unicode 字素与原空格。
- 前奏可预览首句。次行优先显示当前句的已启用注释，否则预览下一句。长句原文及当前注释根据播放时间与溢出宽度平移，下一句保持句首。自然连续换句时，单行模式只滚动当前行，双行或灵动岛浮动展开时使用可见次行的位置。跳转、换曲、暂停、缓冲及减少动态效果取消旧过渡。内容、字号和视口变化后重测，暂停保持横向位置。
- 灵动岛强制双行时保留所选窗口高度。次行没有可显示内容时，当前歌词和两侧图标在歌词区域垂直居中。恢复预览或注释后重新使用两行布局。

## 窗口与兼容保障

- `downloads:*` 固定主窗口顶层 IPC 提供任务和原生目录选择/文件定位，调用方不能指定下载 URL、缓存源路径、凭证或任意待定位文件。后台状态与认证失效校验账号代次，复用缓存认证失效通道；`playlist-cache:remove-playlist` 同样只允许主窗口顶层。

- 所有窗口禁用 Node 集成并启用上下文隔离；HTML 不直接使用 `require('electron')`。
- 主窗口和加载窗口通过 `getAppTrayIcon()` 显式指定公共 Logo，开发读取 `public/logo.png`，打包读取 `dist/logo.png`；Windows 在创建任何窗口前将 AppUserModelId 设为安装快捷方式相同的 `com.betterkugou.app`，保持任务栏分组和图标一致。
- 桌面窗口的就绪、加载失败、10 秒超时、崩溃与关闭回调均绑定创建时实例；快速开关不能复活旧窗口或清除新窗口引用，显示失败返回 false，成功通过 `showInactive()` 显示而不抢焦点。窗口关闭清理显示器监听和计时器。
- 锁定同步应用原生鼠标穿透、禁止移动与禁止聚焦，HTML 将工具栏 inert，独立解锁按钮固定右/上边距 8 DIP、44×36 DIP。主进程只在光标进入此矩形且按钮未隐藏时暂时开放点击，其余区域维持穿透；悬停渐隐只对锁定窗口生效，解锁热点至少保留 20% 透明度便于找回。`hideUnlockButton` 关闭该热点，托盘和设置仍能解锁。“找回并解锁”恢复主屏默认位置/尺寸并临时可见 5 秒。
- `desktopLyricPolicy` 消费已提交偏好，统一应用 `autoHidePaused`、`hideOnLyricView`、`hideOnFullscreen`、`opacity`、`hoverFade`/`hoverOpacity` 与 `alwaysOnTop`。主页面通过固定布尔 `setLyricViewVisible()` 上报应用歌词界面，只有主窗口可见且与桌面窗口同屏才隐藏桌面；主窗隐藏/最小化恢复桌面，再显示时继续检测；重载/崩溃/销毁清除过期上报。外部前台全屏检测仅 Windows，通过独立只读服务返回屏幕范围，同屏才隐藏。
- 透明度、穿透及运行时隐藏不写回设置。原生显隐发送 `desktopLyricAPI.onRuntimeState({hidden})`，HTML 隐藏时停止绘制调度，恢复后按最新音频锚点显示。指针检测只在锁定且有渐隐/解锁热点时运行，外部检测只在需要时运行；普通/高效模式分别 100/300ms，关闭窗口和退出清理监测器。
- `doubleLine` 控制副行，`songInfoOnly` 显示标题/歌手并停止持续插值，关闭 `karaokeEnabled` 时整句高亮。高效模式按 34ms 调度且禁用装饰动画；换行动画与模糊分别由 `transitionEnabled`/`transitionBlur` 控制，系统减少动态优先。颜色空值继承主题，字体使用转义后的单个 family，描边 100% 对应 1px；阴影按颜色/深度/方向/透明度/半径绘制，封面模式按需从 24×24 图片取色，迟到结果按版本拒绝、失败回退自定义颜色。
- 透明窗口禁用原生 resize，右下手柄通过固定 `beginResize/resize/endResize` 桥接由主进程读取屏幕 DIP 坐标调整，方向键通过 `resizeBy` 微调；取消、失焦、锁定和卸载终止手势，不信任渲染进程提供的屏幕坐标。播放控制仅允许当前桌面顶层窗口发送 prev/toggle/next，复用主播放器控制链；按钮读取真实播放/可操作状态，主窗口就绪、重载、崩溃、关闭及安装准备/取消均同步。锁定时工具栏隐藏，托盘解锁或找回失败通过主窗口 Fue 通知反馈。
- `playlist-cache:*` IPC 仅允许主窗口顶层，通过固定桥接绑定账号、读写快照和最近访问、缓存已播放歌曲、分页列举与移除单首缓存、保存歌词及加载封面。媒体地址仅含不透明租约，主进程在 ready 前注册 standard/secure/stream，支持 GET/HEAD/单段 Range。退出账号保留已授播放租约，新的源按当前账号申请。
- 播放器上报已租音源解码失败时，主进程先核对该租约的协议 GET 已向解码器提供数据且未发生本地 I/O 错误，Worker 再核对账号和实际文件版本并仅移除命中的坏条目。完整性检查或删除过程中，其他可播放文件和活动租约受到保护。
- `electronAPI.lyricLibrary` 仅暴露 list/read/saveOnline/saveEdit/select 和可解绑 onChanged；`lyric-library:*` 仅接受主窗口顶层。服务校验歌曲 hash、版本存在性、原始响应和大小，剔除凭证，不暴露路径、删除或通用文件能力；用户编辑与手动选中的历史版本不会被自动更新替换。
- `playlist-cache:choose-directory` 使用原生选择框返回的父目录并追加 `offline-playlists`。选择前后核对主窗口身份和退出状态。服务先核对各账号原始索引，再复制并校验、保存新路径、切换租约和等待旧读流释放。源索引不可读、版本未知或已被外部更改会中止迁移。状态广播提供实际目录、迁移进度和错误信息，`usageIncomplete` 表示当前仅计入能读取的文件。
- electronAPI.writeClipboardText(text) 仅桥接 clipboard:write-text；主进程复用主窗口顶层发送方检查，只接受最多 1 MiB UTF-8 字符串并写纯文本，不提供读取、任意格式或通用 IPC 能力，不记录复制内容。
- `updates:*` IPC 仅接受主窗口 webContents 及其顶层 frame；检查、下载、取消和定位均由主进程服务负责，下载参数只接受服务提供的资产 ID，渲染侧不能注入下载 URL 或本机路径。状态只向主窗口广播展示字段。
- `electronAPI.updates.onPrepareForInstall()` 订阅准备/取消通知并返回解绑函数；`completePrepareForInstall(requestId, result)` 只反馈当前准备结果，不直接授权安装或退出。保存中屏蔽托盘播放操作，过期回执无效。
- Windows 打包版识别已校验 EXE 的快速更新标记。`updates:install` 只开始后台准备，`updates:defer` 收起提醒，`updates:restart` 在登记完成后重开应用。主窗口主动退出和托盘退出在清理服务之前交接就绪任务，普通退出保持关闭。最小化、下载完成、启动失败和外部安装器请求均不会触发快速切换。
- 旧包和 `updates:open-installer` 保留手动安装。Worker 先校验文件，`AppDialog` 默认聚焦取消，确认后再次核对文件、版本和资产身份，再调用 `shell.openPath()`。仅支持 exe/dmg/deb/rpm，AppImage 只定位文件。
- 订阅和定时任务成对释放；桌面歌词卸载时取消订阅、待执行的动画帧、结果提示定时器、WAAPI 动画和尺寸观察器，终止缩放。两份独立 HTML 使用自己的 prefers-reduced-motion 查询与变更监听，系统偏好变化立即取消旧动画，提示已进入淡出时立即清空其终态，卸载时解除媒体查询监听；连续歌曲/阶段/结果更新先取消旧动效，迟到的完成回调不清除新内容。桌面控件支持键盘聚焦显现、原生按压反馈，锁定后不可交互。
- 标题栏 `window-close` 仅接受当前主窗口顶层来源并调用主窗口 close；系统关闭沿同一入口。`requestMainWindowClose()` 默认通过 `AppDialog` 询问托盘/退出/取消及“不再提示”，未勾选不保存，取消不执行；同一窗口只允许一个进行中的关闭请求，旧窗口、退出或安装准备期间的迟到结果失效。设置关闭询问后直接消费 `minimizeToTray`；退出设主动退出标志并调用 app.quit，清理中的关闭不再次询问或隐藏。
- 任务栏按钮仅在 Windows 注册，等待主窗口顶层就绪期间、主页面重载/崩溃、安装保存及退出时禁用。回调检查窗口身份与实时状态，关闭后旧回调不作用于新窗口；播放/暂停图标只随音频回报更新，不做乐观切换。
- 开发及构建后的主入口共用同一职责。Vite 处理主进程本地模块，并将四份独立窗口 HTML 与共享歌词动效脚本复制到构建入口旁。
- 灵动岛服务独立管理窗口就绪、关闭/超时/崩溃和显示器监听；所有回调绑定创建实例，显示使用 showInactive。主入口向两种歌词窗口转发同一歌曲、歌词、时间及真实可操作状态，主窗口重载/崩溃、安装准备及退出均禁用灵动岛播放控制。灵动岛控制、拖动及穿透 IPC 仅接受当前岛顶层来源，主窗口发出的显示、显示器枚举、能力查询及全屏歌词可见性通知也校验顶层来源。开启开关后，可见灵动岛的顶层页面能通过固定 `island-lyric:open-main` 频道调用现有主窗口恢复逻辑。播放控制复用 prev/toggle/next。
- `island-lyric:control` 的 `set-volume`（0–100 整数）和 `toggle-mute` 只发至已就绪的主播放器。主进程缓存主窗口顶层的 `player:volume-update`，通过 `island-lyric:volume-update` 独立转发和重放。主窗口重载、崩溃或关闭时清空音量快照。
- 大陆模式依据所选显示器 bounds 贴住真实上沿，不被顶部任务栏的 workArea 下移；浮动模式在工作区内夹紧位置。拖动只由主进程读取光标 DIP 坐标，结束后保存显示器/模式/位置，靠近顶部吸附为大陆模式，失败恢复已提交位置，退出等待在途位置保存。屏幕列表热插拔通知与迟到枚举结果有代次保护，所选屏幕断开后回主屏。
- 用户选择或保存“退出程序”时，Windows/Linux/macOS 均走现有退出清理，不依赖灵动岛启用状态或最后窗口退出事件；仅剩桌面歌词时也关闭辅助窗口并等待后台服务停止。托盘选择继续后台播放；macOS 主窗口意外销毁后 Dock 激活仍按主窗口是否存在恢复或重建，不受剩余歌词窗口影响。正式退出保留已保存的灵动岛开关。
- 大陆模式保持穿透、不接收键盘操作，鼠标进入固定凹口形状区域时淡出避让，离开后恢复；浮动模式只在实际圆角区域接收鼠标，点击/右键或 Enter/空格展开，Escape 收起，悬停和聚焦不自动展开。Windows/macOS 使用原生 forward，Linux 每 80ms 读取 DIP 光标并转换为窗口内坐标；Linux 创建时保留 focusable 以支持浮动键盘操作，切回大陆时清除焦点并恢复穿透。退出释放轮询、订阅、计时器、动画和尺寸观察器。
- 整体不透明度只应用一次：Windows/macOS 通过原生 setOpacity，Linux 通过主进程指定的 opacityInRenderer 在 body 生效；背景不透明度单独作用于凹口和面板。缩放与字体尺寸共同参与布局及命中区域，减少动态偏好变更取消旧装饰动画。
- 自动隐藏只改变窗口可见性：暂停/无音乐或播放不可用时可隐藏，手动预览暂时绕过此条件；同屏应用全屏歌词或外部应用全屏仍按偏好避让。Windows 外部检测复用 fullscreenMonitor 对共享 windowsForeground 的适配，主入口从 app.getAppPath()/electron/services/windowsForeground.ps1 提供固定路径，Node 读取 ASAR 内脚本并编码交给隐藏 PowerShell，物理矩形转 DIP 后匹配显示器；其他系统能力返回 false。禁用或退出停止检测，不改播放或启用偏好。
- 凭证和个人数据不进入日志，高频诊断使用 Trace；保持现有 IPC 频道和设置字段兼容。

## 验证

在项目根目录执行已验证的 `npm run check`、`npm test`、`npm run build`。涉及窗口、设置或生命周期时，还需实际运行 Electron，验证桌面歌词、保存设置、主动退出及本地端口释放；自动化 Mock 不能代替这些运行检查。
