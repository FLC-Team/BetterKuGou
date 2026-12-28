# stores 速查

## 职责

维护唯一的渲染侧响应式设置与播放会话；本目录没有子目录。

## 直接文件

- `settingsStore.js`：默认设置、迁移、初始化、更新、导入导出及会话快照。
- `listenTogether.js`：本次登录的一起听大厅与房间状态。通过账号会话查询恢复已有房间，创建私密众乐房只初始化所选曲目。独立调度播放同步、聊天、房间资料和心跳。听众跟随最近队列，房主按游标读取歌单、串行提交播放操作与处理点歌。离房、失效或切号后取消请求和定时器，忽略过期回包。

## 状态与接口

- `useSettingsStore()` 暴露稳定的 `settings` 引用和 ready/loading/error/revision 状态。
- `initSettings()` 复用初始化 Promise，并发读取 `window.settingsAPI` 的默认设置、默认目录与已保存设置，再统一补全、应用主题并就绪；任一读取失败沿用对应回退，浏览器回退 LocalStorage。
- 默认分组为 playback/audioEffects/fullscreenLyrics/desktopLyrics/islandLyrics/taskbarLyrics/download/custom/shortcuts/software/session，Schema 版本为 1。
- `audioEffects` 默认 `{ enabled: false, bufferMs: 128, searchPaths: [], chain: [] }`，缓冲限定 64/128/256/512ms；主进程共用规范化模块白名单保存，沿现有设置事务及导入导出。插件扫描结果、二进制状态、节拍缓存、运行状态不进入设置；设置页由音效服务管理此分组，避免普通页面草稿回写覆盖链。
- `audioVisualizer` 保存模式、频谱灵敏度与平滑度、悬浮窗显示偏好、背景不透明度、尺寸、位置、置顶及穿透。主进程串行提交修改，旧设置默认关闭悬浮窗并选择频谱。只保存显示偏好，绘图帧和订阅保持于会话内。
- `playback.audioOutput` 保存共享设备、Windows 独占设备和开关，默认跟随系统且使用共享模式。设备标识留在本机，导出省略，导入保留当前选择。运行时回退状态由音频路由管理。
- 当前版本的设置也按默认值补全缺失分组，保留已保存的用户选择。
- `software.telemetryEnabled` 记录本机使用统计授权，默认关闭。主窗口显式编辑后以落盘成功的布尔值生效。设置备份省略授权，导入和整份替换保留本机选择。导入完成时渲染端读取已提交快照并合并尚未保存的编辑。
- 设置备份同时省略播放会话和本机缓存目录。导入设置时主进程在提交队列内保留本机缓存目录，文件未带 `session` 时沿用最近提交的播放会话。
- 关闭偏好复用 software：`promptBeforeClose` 默认 true，缺失/非法类型回退 true；`minimizeToTray` 默认 false，仅布尔 true 表示托盘。关闭提示的成功写入会同步原 store，设置草稿仍保留未提交字段；导入、重置和保存使用相同双端补全规则。
- 主题包列表保存在 `custom.themePackages`，选择的包 ID 使用原 `custom.theme`；旧配置自动补全空列表，不迁移或删除已有配色。
- `custom.themeAdjustmentId` 标识由精调创建的个人主题。精调当前生成主题或已选的个人主题时更新该主题；编辑其他主题时创建个人副本。
- `custom.backgroundImage` 和 `fullscreenLyrics.backgroundImage` 保存本机托管图片的 SHA-256 ID，默认空字符串，只接受 64 位小写十六进制 ID。图片文件留在本机数据目录，主题包不含本机图片引用。
- `custom.backgroundPaletteEnabled` 控制选图时一次性生成主题。新设置默认开启，有主背景图的旧设置缺少字段时补为关闭。`custom.backgroundThemeSource` 保存最近已生成或被手动主题处理的图片 ID，主进程与渲染端均限定托管图片格式。生成时同一设置事务写入主题包、选中 ID 和来源 ID。
- `custom.backgroundEffects` 保存 `imageOpacity`、`componentOpacity` 和 `componentBlur`，只接受 0–100、0–100、0–40 的整数或 `null`。`null` 使用原组件默认值或自动图片不透明度，0 是有效的透明或关闭模糊设置。部分更新合并各字段，旧设置补全三个默认值。
- 双端 `normalizeFullscreenLyrics()` 补全独立于 `playback.fullscreenLyrics` 的外观偏好。默认启用逐字变亮、播放控件及 25% 模糊，右侧排版、文字居中、32px 字号、12px 行距和默认字体，背景为静态毛玻璃。强度、字号和行距分别夹紧到 0–100、16–64 和 0–40；背景来源和动效使用明确的枚举。
- 全屏播放控件沿用 `showControls`，`controlsLayout` 限定 `full` 或 `compact`，`autoHideControls` 默认为关闭。旧配置保留其播放器显隐选择。
- 全屏歌词的 `lineAnimation` 在 `scroll` 和 `wheel` 间切换，默认 `scroll`。切回滚动时保留轮盘偏好。`wheelArcDegrees` 默认 54°，范围 36°–144°，步长 6°。旧配置沿用已保存的有效弧度。
- `wheelPace` 支持原节奏 `old`、柔和 `soft` 和默认的轻快 `brisk`。`wheelSpacingPercent` 是轮盘专用间距百分比，默认 120，范围 100–150，步长 5，与像素行距 `lineSpacing` 独立保存。
- `wheelOpening` 保存全屏轮盘的开口方向，可为 `left`、`right` 或 `null`。缺失或无效值归一为 `null`，随歌词栏位置取得默认方向，明确选择后独立于歌词栏位置保存。
- `desktopLyrics` 由双端 `normalizeDesktopLyrics()` 补全与白名单校验；主进程导出此函数供窗口同步复用。保留 fontSize=medium、theme=classic、locked=false、bounds=null，默认开启双行、逐字高亮、换句动画及模糊、置顶和同屏全屏歌词隐藏。其余隐藏/节能/信息模式等布尔项默认关闭，严格保留布尔类型。
- 桌面透明度/悬停透明度/阴影透明度限制 0–100%，描边 0–200%，阴影深度 0–30px、方向 0–360°、半径 0–40px；字体最多 128 字符且拒绝控制符，颜色仅六位十六进制，空文字色继承主题。对齐限制 left/center/right，阴影来源 cover/custom；未知字段丢弃。bounds 仅保留有限的 x/y/width/height 并取整，位置限定 ±100000、宽 420–8192、高 180–4096，实际显示时由主进程夹紧至屏幕工作区。
- `islandLyrics` 双端按相同规则补全：enabled=false、showLogo=true、mode=mainland（另可选 floating）、showTrackProgress=false、displayId=primary、position=null；浮动位置只保留有限 x/y，夹紧至 ±100000 DIP 并取整。所有布尔项严格校验，未知字段过滤；只有成功保存的启用状态控制窗口，启动恢复已保存状态。
- 灵动岛 alwaysTwoLines/hideTranslation/songInfoOnly/boldText 默认 false，karaokeEnabled 默认 true；fontFamily 默认空字符串，最多 100 字符且不含控制符，fontSize 默认 22，有限数值夹紧 14–40 并取整。leftContent/rightContent 默认 logo/cover，分别限定 none/logo/cover；预设只从两侧内容推导，showLogo 独立控制标识显隐。
- 灵动岛 doubleClickToOpen=true、autoHide=true、idleHideSeconds=20、hideOnFullscreen=false、hideOnLyricView=true。延时夹紧至 0–3600 秒并取整，0 表示未播放时立即隐藏；外部全屏检测按主进程能力提示平台限制。opacity 默认 1、范围 0.2–1，backgroundOpacity 默认 1、范围 0–1，scale 默认 1、范围 0.5–2；数字只接受有限数值，colors 只接受六位十六进制，默认 text=#ffffff、inactive=#656565、background=#000000。
- `playback.showTranslation` 默认 true，非法类型回退默认；全屏、桌面和灵动岛沿用此总偏好。桌面与灵动岛的 `hideTranslation` 分别隐藏各自窗口的翻译与已有音译，不修改总偏好。
- `playback.restartOnPreviousNearEnd` 默认 false，双端只接受布尔 true 开启，旧配置缺失及非法类型回退 false；沿原事务保存、导入导出和恢复。播放器统一上一首入口实时消费此偏好。
- `custom.disableDynamicCursor` 默认 false，只接受布尔 true 开启；保存后独立窗口与主窗口使用同一偏好。字体选择器继续写入原有字体字符串。
- `software.proxy` 保存当前机器的代理模式和服务器，设置备份保留目标机代理。自定义更新加速源通过专用确认事务保存，普通草稿无法修改信任状态，备份与导入的地址以停用状态保留。
- `playback.smoothTrackSwitch/preloadNextTrack/skipTrailingSilence` 是三个独立且默认开启的播放偏好；双端仅接受布尔值，旧配置缺失或非法类型回退 true，沿现有 Schema 1、串行保存和导入导出流程补全。分别控制短促音频过渡、只提前准备下一首以及完整缓存可分析时跳过已确认的结尾无声；预加载不写入离线缓存。
- `playback.quality` 默认字符串 128；双端仅接收 128/320/flac/high，补全旧配置，非法导入值回退 128。它表示所选音质偏好，当前音源的真实格式和码率由播放器独立维护。
- `software.updates` 默认 `{ autoCheck: true, autoDownload: false, channel: 'stable' }`；双端补全旧配置，布尔开关严格校验、渠道限定 stable/beta，移除未知字段及任何自动安装开关。更新服务只消费保存成功的设置，检查结果、进度和本机安装包路径不进入本 store。
- 离线缓存复用 download 分组：offlinePlaylistCacheEnabled 默认 true；cacheSizeIndex 默认 0，限定 0–5；concurrentDownloads 默认 3，限定 1–10。双端按同一规则补全与校验，不将缓存资源、凭证或进度存入设置。
- 歌曲文件下载复用 downloadPath/concurrentDownloads，quality 默认 follow，限定 follow/128/320/flac/high；embedMetadata/embedCover/saveLyrics 默认 true 且严格校验布尔值。原生选目录只修改父级草稿，成功保存才配置后台任务，已建任务保留创建时选项。
- `playback.syncPlayHistory` 默认 true，双端非法值回退 true，关闭后不向酷狗账号写听歌记录，已有播放列表恢复快照仍独立保存。
- `download.offlineCachePath` 默认空，表示沿用主进程默认缓存目录；非空值由主进程完成目录迁移后专用提交并广播。渲染草稿不直接编辑此字段，普通保存、导入和重置不能改变已提交目录；旧 `downloadPath/cachePath` 继续保留兼容。
- `updateSettings()` 默认合并，`overwriteSettings()` 替换，均保留响应式对象引用。
- `saveSessionSnapshot()` 仅提交调用方提供的会话字段，单独保存音量时保留现有队列、歌曲、索引与进度。桌面增量保存直接使用主进程返回的完整设置，无回执快照时仅重放截至发送版本的修改。可选的 `session.playbackState.shuffle` 保存随机轮次、历史游标、收听区间与临时偏好，清除时由 App 显式写入 null。随本机会话排除在设置备份之外。
- `flushPendingSettings()` 等待已有串行写入及其间新增的事务，传播持久化失败；供安装前保存确认使用，不能把队列用于恢复的 catch 当作保存成功。

## 持久化流程

- `taskbarLyrics` 双端白名单规范化全部字段，默认禁用、嵌入开启、主屏、medium 轮询和自动对齐；自适应、双行、逐字、封面、控制开启，其余内容/隐藏开关关闭。字号 .5–2、偏移 ±200、行距 -10–40、边距 0–2000、最大宽度 0（不限）或 120–8192；字体及显示器 ID 为不含控制符的最多 100 字符文本。布局与内容枚举拒绝未知值，设置页编辑父级草稿，成功落盘后才启停窗口，不保存 helper 状态或歌词。

- `playback.lyricLibrary` 默认 `{ enabled: true, autoSave: true, minMatch: 'high', autoUpdate: true }`；双端仅保留这四个字段，匹配限定 exact/high/medium/any。正文版本存独立歌词库，不进入设置或播放会话。
- `playback.romanization` 限定 off/on，默认 off；preferSimplifiedChinese 默认 true，segmentLyrics/showProfanity 默认 false，均严格保留布尔值。内容偏好实时处理显示副本，中文翻译继续使用原 showTranslation。

- 编辑先更新界面并记录 mutation 版本，持久化任务进入串行 Promise 队列。
- 普通编辑将待提交 mutation 合并为局部 patch，经固定 `settings:patch` 在主进程事务执行时合并，保留其他窗口同时保存的位置、锁定及配置；新建设置、显式整份替换、导入和重置仍使用 `settings:set`。成功后只移除已提交版本的编辑。
- 保存期间的主进程广播暂存，提交后叠加尚未提交的修改。
- 局部编辑中的 undefined 删除通过独立字段路径传递；主进程在事务内先删除再合并，最后补全 Schema 默认值，保留删除后再编辑的顺序且不影响并发的无关字段。
- 失败恢复最近已提交或重新读取的快照，只撤销失败调用及此前的修改。
- 后续编辑仍重放并排队保存，前一次失败不阻断后续任务。

## 关键保障

- 深拷贝与合并经对象工具验证，拒绝原型污染字段。
- 主题在设置应用与编辑时同步更新；本机目录由主进程提供，不写死用户路径。
- 浏览器持久化键为 `betterkugou_settings`，会话恢复开关由 App 执行。

## 配置与入口

| 配置 | 实际消费与设置入口 |
| --- | --- |
| playback.fullscreenLyrics / enqueueFullPlaylist | App 自动歌词及列表入队；设置“播放”。 |
| playback.showTranslation / romanization / preferSimplifiedChinese / segmentLyrics / showProfanity / lyricLibrary | 设置“歌词内容”管理翻译、文字处理及歌词版本库；翻译也可在全屏和桌面歌词工具栏内切换。 |
| playback.quality | 播放器请求的普通音质偏好；底栏与全屏歌词快速切换当前歌，设置“播放”选择后续歌曲偏好。 |
| playback.volumeCurveEnabled | 设置“播放”中的非线性音量曲线。仅布尔 true 开启，默认关闭。曲线开关随偏好备份，音量百分比随本机会话保存。 |
| playback.restartOnPreviousNearEnd | 设置“播放”的末尾重播开关；开启后歌曲实际剩余 0–10 秒时上一首从头播放当前歌，关闭时保持正常上一首导航。 |
| playback.smoothTrackSwitch / preloadNextTrack / skipTrailingSilence | 设置“播放”的独立开关；控制手动约 150ms / 自然约 600ms 的声音过渡、下一首预加载和保守的尾部静音跳过。 |
| desktopLyrics.fontSize / theme / locked / bounds | 独立歌词窗口字号、配色、原生锁定穿透及位置尺寸；设置与窗口工具栏同步，位置由主进程保存；托盘/设置支持解锁和找回。 |
| desktopLyrics 显示、动效、外观及隐藏规则 | 设置“桌面歌词”的 DesktopLyricSettings 编辑父级草稿；HTML 消费行数/逐字/字体配色/阴影等，主进程消费显隐、透明度、置顶与穿透；只应用保存成功的偏好。 |
| islandLyrics.* | 设置“灵动岛歌词”的 IslandLyricSettings 编辑原草稿的启用、贴顶/浮动、歌曲进度、屏幕/坐标、内容、字体颜色、透明度缩放及隐藏规则；先保存再重新显示，自动隐藏时提供 3 秒预览，停用时仍可编辑偏好。 |
| taskbarLyrics.* | 设置“任务栏歌词”的 TaskbarLyricSettings 编辑启用、嵌入、屏幕、布局、内容及外观；共用父级草稿，保存成功后生效，系统能力不足时明确禁用。 |
| custom.playerStyle / theme / customTheme / themePackages | 播放栏布局、完整主题及旧三色配色；设置“外观与主题”，精调只编辑已有消费的视觉令牌。 |
| shortcuts.enableGlobal / keys | App 与主进程快捷键；设置“快捷键”，注册探测只检查可用性。 |
| software.autoLaunch / minimizeToTray / promptBeforeClose / restorePlaylist / restorePlaybackState / defaultPage | 系统启动、关闭方式及每次关闭前询问、会话恢复和启动页；设置“启动与应用”。 |
| software.updates.autoCheck / autoDownload / channel | 主进程更新服务的自动检查、自动下载及正式/测试渠道；设置“更新与备份 → 应用更新”，保存成功后生效。 |
| download.offlinePlaylistCacheEnabled / cacheSizeIndex / concurrentDownloads | 独立离线缓存服务消费已提交偏好；设置“下载与缓存”，默认启用、2GB 和 3 并发。 |
| download.offlineCachePath | 离线缓存实际根目录，空值使用 userData/offline-playlists；设置“下载与缓存 → 更改位置”迁移全部账号后由主进程提交。 |
| download.downloadPath / quality / embedMetadata / embedCover / saveLyrics | 歌曲文件下载目录、音质、标签、封面及配套歌词；设置“下载与缓存”，建任务时冻结。cachePath 保留旧配置兼容，不控制离线缓存目录。 |
| playback.syncPlayHistory | 登录账号真实播放达到阈值后同步听歌记录，默认开启；设置“播放设置”。 |
| session.* | 播放器实时队列、进度、音量和模式；由播放会话维护，不在偏好设置重复编辑。 |

## 运行

项目命令和设置测试见 [BK.md](../../BK.md)。
