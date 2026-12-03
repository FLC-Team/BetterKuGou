# 主进程服务速查

## 职责与文件

当前目录没有子目录，承载由 Electron 主入口调用的独立生命周期服务。

- `telemetryEnvironment.js` 读取发行版本、系统版本组、系统与应用架构。`telemetryService.js` 在本机启用使用统计后，按上海日期保存活动快照。独立的 `userData/telemetering/activity.json` 保存随机安装 ID 与最多 30 天的待发记录，发送成功后只保留当日去重所需信息。网络重试沿用同份报告与修订号，撤回或清空会取消在途请求。

- `desktopLyricPolicy.js`：桌面歌词隐藏条件、原生透明度及固定解锁热点的纯计算，不保存临时状态。
- `taskbarLyricService.js`：任务栏歌词窗口、空闲区域布局、显示器回退、轮询、暂停隐藏/限时预览及关闭清理；渲染建议宽度由可用区域、边距和最大宽度约束，固定宽度为 480 DIP。首次采样前不显示；所选任务栏收起时停绘并隐藏，已有嵌入保留父窗口，预览也等任务栏展开。悬浮位置和尺寸只在确认解除嵌入后使用 Electron `setBounds`，避免直接 Win32 定位扣除无边框客户区高度；原生定位仅用于嵌入。设置只消费已提交值，显隐和实际嵌入状态不写设置。
- `windowsTaskbar.js` / `windowsTaskbar.ps1`：独立隐藏 helper，通过固定 JSON 请求读取任务栏几何、占用区域及系统颜色；只允许 PID 校验的本应用窗口嵌入已确认的任务栏 HWND。DPI 不兼容、未知区域或无空闲空间回退悬浮，不改变 Explorer 配置/样式/位置；EOF/EXIT 恢复原父窗口及样式。脚本按 `app.getAppPath()` 读取，经固定短启动命令从 stdin 接收有长度上限的 UTF-8 Base64 源码，随后同一流承载请求，兼容 ASAR 且不受完整源码命令行长度限制。
- 原生采样比较物理像素下的任务栏和显示器边界，识别滑出屏幕或只剩唤起边缘的任务栏，并跳过其控件采样。UI Automation 在唯一后台 MTA 线程执行，协议线程最多等待 700ms；超时或失败仍读取任务栏几何，不授权嵌入，只有任务栏展开时才允许悬浮回退。未结束的采样不启动新线程，超时后的迟到结果丢弃；只有协议线程采纳的新完整结果能更新 HWND 白名单。Apply/Hide/Detach 始终串行留在协议线程，保留 JS 的 3 秒请求保护及严格退出/解绑判定。
- `windowsForeground.js` / `windowsForeground.ps1`：每实例按需管理自己创建的隐藏 Windows 前台全屏检测 helper，只读取前台窗口和屏幕几何，不枚举用户进程、读取标题或采集画面。

- `backendService.js`：创建并管理本地酷狗 API Utility Process，处理启动、健康检查、状态通知及退出清理。
- `islandLyricService.js`：按需创建所选屏幕的大陆贴顶或浮动窗口，管理就绪、预览、播放/全屏隐藏、原生拖动与顶部吸附；并发打开共用就绪任务，回调校验窗口身份，加载失败/崩溃/10 秒超时解除等待。显隐及设置更新同步真实光标并重置交互缓存，避免隐藏后恢复仍然穿透；Linux 只在显示时轮询光标。显示器变化恢复可见位置，关闭释放监听、预览计时器和轮询；歌词快照及持久化仍由主入口提供。
- `fullscreenMonitor.js`：灵动岛对共享 `windowsForeground.js` 检测器的启停适配，复用同一 Windows 全屏检测协议，不增加第二套原生探针；其他平台明确不支持。
- `updateService.js`：调度应用更新 Worker、已提交更新策略、状态与进度广播、任务去重、取消及退出清理；保留安装包私有路径供主进程复核。
- `updateWorker.cjs`：独立 Node Worker，负责固定仓库发布分页、SemVer/平台架构筛选、双源网络请求、流式下载和文件校验；仅使用 Node 内置模块，随 extraResources 发布。
- `installQuitService.js`：Windows 安装退出协作，使用 Node 内置 net 和每 PID 命名管道承载固定能力探测、保存退出协议，不启动旧版 exe 或强制结束进程。
- `playlistCacheService.js`：主窗口固定缓存能力与 Worker RPC、会话代次、状态广播、媒体租约、目录迁移提交及退出清理；不在主线程下载或计算摘要。
- `playlistCacheWorker.cjs`：独立离线缓存 Worker，维护账号索引、完整歌单快照、实际播放歌曲的下载队列、歌词翻译和已加载封面，执行全部账号文件的目录迁移与校验；只用 Node 内置模块，通过 extraResources 发布。
- `playlistCacheMedia.js`：将已授予的私有媒体租约转换为 GET/HEAD/单段 Range 响应，不接受调用方路径。
- `musicDownloadService.js`：管理独立下载 Worker RPC、内存账号与代次、私有缓存复制租约及选中歌词；向主窗口广播展示快照，线程重建恢复当前设置与身份。
- `musicDownloadWorker.cjs`：持久化按账号隔离的下载队列，负责音源、断点、标签封面歌词及冲突命名发布；通过 extraResources 发布，使用固定 `node-taglib-sharp@6.0.3` 处理 MP3/FLAC 标签。
- `musicTransfer.cjs`：下载网络边界、受限重定向、公网地址与封面校验、强 ETag/Range 续传、实际容器检查及 SHA256；在 ASAR 的服务目录保留共享副本供在线媒体协议加载，同时与下载 Worker 一同外置发布。

- `lyricLibraryService.js`：在固定私有目录独立保存曲目歌词版本，提供列表、读取、在线保存、编辑副本与版本选择；异步串行读写，临时文件原子发布，不与离线缓存配额或账号清理混用。
- `backgroundImageService.js`：校验有界 WebP 快照，按内容摘要原子发布到固定图片目录；本地协议只提供校验后的图片 GET 响应。
- `audioEffectsIntegration.js`：固定主窗口音效 IPC、一次性 MessagePort、目录选择及窗口生命周期清理，集中解析开发/打包平台架构路径。
- `audioEffectsService.js`：插件发现与注册表、效果链事务、独立原生窗口、自动参数保存和当前曲目 BPM；偏好复用 settingsStore，私有状态位于 userData/audio-effects。
- `audioEffectsWorker.cjs` / `audioEffectsProtocol.cjs`：Utility Process 与原生宿主的有界二进制协议、独立扫描子进程、超时和故障旁通；直接接收 Worklet 的 PCM，不由主进程转发。
- `audioEffectsMedia.js`：将当前在线音源转换为仅内存保存的不透明 `bk-audio` 租约，复用 musicTransfer 的公网/重定向检查，流式支持 GET/HEAD/单段 Range 与 CORS，释放时取消在途请求。

## 核心函数与数据流

- `createBackendService(options)`：接收开发/生产路径、进度及状态回调、退出状态查询，返回独立服务实例。
- `start()`：开发时加载项目内 `KuGouMusicApi/app.js`，生产时加载 `resources/backend/app.js`，通过 `utilityProcess.fork()` 启动，固定 `HOST=localhost`、端口 `6500` 并传入父进程 PID。子进程确认父进程消失后退出。绑定冲突时每 100 毫秒重试，最长约 4 秒，持续冲突交给主进程显示启动错误。
- `waitUntilReady()`：同次启动共享就绪 Promise，首次 2xx 响应完成 `true`；未启动、启动失败、10 秒期限到达、进程退出或停止时完成 `false`，不会无限阻塞渲染入口。
- `checkHealth()`：收到当前子进程自身绑定成功的 IPC 后，对根路由发起限时 HTTP 请求。连接失败或非 2xx 响应每 100 毫秒重试，受启动期限限制。端口占用者的响应不能让尚未绑定的新服务通过就绪检查。
- `stop()`：复用正在执行的停止 Promise，取消健康请求及启动/检查定时器，等待进程退出；超时后 Windows 使用 `taskkill /T /F`，其他平台发送 `SIGKILL`。
- `isRunning()`：报告当前是否仍持有后端进程实例。

主入口启动服务并创建窗口 → Utility Process 启动 API → 首次成功 HTTP 探测解除渲染初始化等待并广播状态 → 主入口退出时等待 `stop()`。

### 灵动岛全屏检测适配

灵动岛只在浮动与贴顶模式之间切换时更新窗口可聚焦性。Windows 共用主进程的歌词窗口焦点处理，按当前暂停和全屏策略恢复可见性。Linux 的浮动键盘操作沿用创建时的可聚焦窗口，切回贴顶时仅释放本窗已有的焦点。

- `createFullscreenMonitor({ onChange, logger, platform, scriptPath })` 返回 `supported`、`isActive()`、`start()` 与异步 `stop()`。只支持 Windows，创建实例不启动进程；主入口仅在相关已保存偏好生效时启动，关闭偏好与应用退出时停止。启停交错时先排空旧进程，仅最新启用请求可继续配置共享检测器。
- 适配器以 `efficientMode=true` 复用共享检测器的 300ms 探测、输出校验及隐藏进程生命周期。主入口显式传入 `app.getAppPath()/electron/services/windowsForeground.ps1`，测试或独立使用默认同目录脚本；固定脚本经 Node 读取后编码传入 PowerShell，兼容 ASAR，不需要 Vite 复制、asarUnpack、临时脚本或另一份原生实现。
- 状态沿用 `{ fullscreen: false }` 或 `{ fullscreen: true, bounds: { x, y, width, height } }`，矩形为物理显示器坐标，由调用方转为 Electron DIP。只在状态或显示器变化时通知，故障恢复非全屏并提供日志，后续显式开启可重试。
- 桌面歌词与灵动岛复用同一检测实现，可分别创建实例并管理自己的 helper；不作为应用级进程单例。

### 应用更新

- `createUpdateService(options)` 接收 Worker 路径、专用下载目录、实际版本、平台架构和状态回调；`configure()` 只消费已提交的 `software.updates`，默认自动检查开启、自动下载关闭、正式版 stable，测试版使用 beta。首次启动延迟 10 秒检查，此后每 24 小时检查；普通设置广播不重置计划。
- `check()` / `download(assetId)` 立即返回状态，任务在 Worker 中进行；`getState()` 返回带递增 revision 的展示快照，发布下载 URL 和本机路径保持私有，进度节流后广播。检查与下载共享单任务；`cancel()` 立即失效旧任务，取消的版本在本次会话不再自动重下，但允许用户手动重试。
- Worker 分页请求固定 `FLC-Team/BetterKuGou/releases`，版本发现先使用 `https://git.tangbai.cc/https://api.github.com/repos/FLC-Team/BetterKuGou/releases`，失败再从 GitHub 原站重新分页。按 SemVer 选择高于安装版本且有匹配包的最新版本。没有可安装的新版时，仍可展示缺包版本的说明。stable 同时排除 GitHub prerelease 标记与版本预发布后缀，beta 包含正式与预发布。
- `updateAssets.cjs` 提供发布任务和 Worker 共用的安装包文件名清单。每种格式优先选择当前客户端架构的独立包，并识别历史精确命名，Windows 通用包作为回退。Linux 识别 AppImage 启动路径或随包的 DEB/RPM 格式标记，优先匹配已装格式的新版。缺少匹配格式时可以手动选同架构的其他格式。自动下载只使用已识别的同格式包。
- 下载或复用缓存前，Worker 直连 `api.github.com` 的固定仓库标签接口，拒绝重定向，核对渠道、发布标签与 ID，以及已上传资产的 ID、名称、大小和官方 SHA256。官方接口不可达或无摘要时显示错误，代理提供的摘要不能授权文件。包体优先从代理下载，网络、超时或完整性失败后从头尝试 GitHub 一次，用户取消与磁盘错误不换源。
- 在 `userData/updates/` 使用唯一 `.part` 临时文件流式写入，包体及缓存都必须匹配官方大小和 SHA256。下载只允许固定仓库的 HTTPS 地址和受限重定向主机，文件名和路径必须落在专用目录。失败或取消先销毁写流并等待真实关闭（包含尚未完成的文件打开），再清理临时文件，完成清理后才结束下载任务。
- `getDownloadedFile()` 在 Worker 中重验大小和 SHA256，主进程据此执行定位或明确确认后的打开；Worker 没有安装命令。切换渠道取消旧任务并丢弃候选状态，进程内状态及取消记录不持久化。

已提交设置 → updateService 调度 → updateWorker 检查/下载/校验 → 带 revision 的主窗口展示状态；用户确认安装 → Worker 再次复核 → 主进程打开同一安装包。

### 离线歌单与已播放歌曲

- `createPlaylistCacheService({ workerPath, cacheRoot, onState, onAuthExpired })` 初始化单个 Worker；`configure()` 只消费已提交的设置。`setSession()` 绑定瞬态凭证并推进代次；账号索引使用 userId 摘要命名，凭证不落盘、不进入日志或展示状态。
- `putPlaylist()` 保存完整列表和真实歌单 ID，收藏使用 isFavorite 别名并与普通入口去重。保留收藏与最近访问的 10 个普通歌单。`readPlaylist()` 和 `touchPlaylist()` 更新最近访问。普通歌单云端编辑成功后，`updatePlaylist()` 更新已有离线副本并维持访问次序。只有实际播放后的 `cacheSong()` 才排入音频队列。
- `getArtworkForDisplay()` 在图片进入可见范围时查缓存，未命中便加入同一账号、同一 URL 的下载任务，完成后展示本地租约。禁用、暂停、传输失败或等待超时允许图片直接按原 URL 加载。等待封面不会阻塞后续 Worker 命令。
- 下载队列只检查待执行项。封面受账号级缓存策略约束，可直接跳过曲目匹配。同一封面已排队时复用该任务。
- `putLyrics()` 将已取得的歌词及翻译按曲目和内容摘要存入独立文件，索引原子指向新版本，兼容旧版内嵌歌词。相同内容复用已验证文件。读取或报告 `hasLyrics` 时核对文件版本和摘要，发现文件丢失或损坏后允许下次实际播放补存。单首歌词和单个歌单分别受大小限制，多首歌词可合计超过 16 MiB。
- 曲库下载复用旧 `/audio` 和 `/song/url`，云盘使用 `/user/cloud/url` 原文件且核对 sourceUserId 属于当前账号，不请求试听；按响应内容识别认证错误，包括 HTTP 502 的业务错误。音频与封面流式写 `.part`，核对长度、实际格式、SHA256 后原子发布，损坏完整文件不可复用。媒体与图片下载不携带账号凭证，图片域名及公网地址受限。
- 播放器提供 `bk-audio` 租约时，Worker 独立取得完整音源权限后，可复用同一账号代次、曲目、URL 和匹配长度的播放响应。主进程仅暂存完整响应的开头，每租约最多 4 MiB，合计最多 12 MiB。跳播的局部 Range、迟到的读取或中断的传输回退到常规下载，缓存消费速度不影响播放。
- 云盘缓存使用 `cloud:<hash>:original`，不按普通四档音质重复下载；曲库继续兼容 `<hash>:<quality>` 旧键。读取、列表进度与回退按 source 和云盘账号精确匹配，同 hash 的云盘与曲库记录互不替代，索引重载复核云盘归属。
- 全局配额包括所有账号、临时文件、索引及待释放媒体。启动按目录计量，此后写入、发布和删除按实际字节增减。并发任务预留空间，确认可回收总量够用后才按最近使用回收非租约文件。无法读取某个账号目录时快照以 `usageIncomplete` 标明已知用量，有限配额下暂缓新增占用，其他账号仍可使用完整文件。手动重试重新计量受影响账号。
- 网络失败有限退避，`retryNetwork()` 仅恢复网络任务。认证过期按会话暂停，重新登录恢复该账号受影响的任务并保留手动暂停。曲库旧文件的实际音质低于在线已确认音质时后台升级，完整校验与索引提交成功才替换旧文件。
- `getSource()` / `getArtwork()` 校验完整文件后授予不透明租约，渲染侧只获得 `bk-cache://media/<lease>`。每次读取检查文件身份、大小及变化时间，首次或文件版本变化时读取完整内容复核 SHA256，校验结果仅在当前 Worker 内复用。租约持续保护当前、候选与回滚音源，logout 保留已授源，后续读取需要当前账号。最后一份租约释放时清理待删除文件并重试此前受阻的配额回收，Worker 重建也恢复租约与孤儿释放保障。
- 文件缺失、摘要不符或播放器通过 `invalidateSource()` 报告解码失败时，只移除本账号命中的文件版本。先原子提交缩小的索引，再按租约清理文件。临时读取异常保留索引与文件。显式离线回退可通过 `excludeQuality` 跳过已失败档位，再按实际音质查找其余完整版本。
- 最近访问时间与歌单顺序立即更新内存，按账号合并写入索引，首次待写访问后 5 秒尝试落盘。真实索引更新同时保存待写记录，正常退出和迁移也会尝试保存。临时索引空间不足时保留内存访问记录，避免仅为记录访问而回收媒体。缓存设置等价时跳过目录扫描，包括播放进度的定期保存。
- `getSource({ purpose: 'analysis' })` 只授予精确音质的完整缓存，不做跨音质回退；按需使用既有 node-taglib-sharp 只读时长、声道及采样率，超出 64 MiB 文件/600 秒/128 MiB PCM 预算或未知格式时返回 null。分析响应附带现有文件 SHA256 和 `audioMetadata`，不扩展持久索引，普通播放不读取分析元数据。独立 Worker 从主进程传入的模块路径加载库，兼容打包资源路径。
- 音频缓存完整发布并保存索引后发送 `sourceReady`，主进程按 Worker 实例、账号与代次过滤，仅将来源/hash/音质身份通过固定 `playlist-cache:source-ready` 通道通知主窗口；不发送路径、音源 URL 或凭证。播放器据此按需分析当前歌，不轮询缓存进度；通知不代表歌曲已进入播放或听歌历史。
- `clear()` 清理当前账号音频、歌词与封面，保留完整列表入口，正在使用文件延迟至租约释放后删除；清理后仅新播放或用户继续/重试可重新积累，不由页面激活或联网事件解除。关闭自动缓存暂停任务，读取已有音源仍可用；重启只恢复先前已播放的未完成任务。
- `listSongs()` 按曲目来源和账号身份聚合同首音质，分页列出当前账号缓存的歌曲，包括歌单外播放的歌曲。单首 `removeSong()` 校验账号代次，清理该来源的全部档位，若同 hash 已无其他来源引用也清除歌词，已授播放租约仍可使用。
- `changeDirectory(targetRoot, persistDirectory)` 串行协调迁移。缓存写入与账号变更等待迁移提交，前台可选精确取源和歌词读取即时返回未命中，显式离线回退可以等候，已授媒体读流继续服务。Worker 的 `prepareMigration()` 暂停下载，核对全部账号的磁盘索引与已知版本，再提交内存状态并逐文件复制和复核大小及 SHA256。不可读、无法识别或被外部改动的索引会中止迁移并保留源文件。拒绝相互包含、非绝对、链接及非空目标，跳过尚未完成的下载。
- 目标发布后先调用专用设置事务保存路径，再由 `commitMigration()` 切换 Worker 根目录及租约；主进程同步调整已有租约，新读流直接读目标，迁移前打开的源读流结束后才执行 `finalizeMigration()` 清理。状态提供 `copying/verifying/committing/cleanup`、复制/校验字节数、实际目录和错误/警告；清理只删除本次已核对且未被外部改变的文件。
- 路径保存前失败调用 `rollbackMigration()`，原位置保持可用，临时副本清理失败明确提示。保存成功后 Worker 异常以已发布目标重建，绝不删除新缓存，源副本保留并提示；无法立即重建时可重试或重启。清理失败保留未确认安全的文件，不覆盖无关内容。
- Windows 整目录重命名遇到持续占用时，短暂重试后使用独占目标目录并逐文件发布，失败按本次文件清单清理两侧副本；校验及复制句柄均等待关闭。删除旧媒体前核对仍被引用的目标副本，正常索引更新和已回收媒体沿当前状态处理。强制结束进程可能留下暂存或目标副本，原缓存保留；未提交的非空目标需选择其他位置，不能自动覆盖。
- Worker RPC 默认 30 秒无响应即失效。迁移仅在阶段、复制或校验进度变化时续期。失联先结束旧写入线程，再按已提交目录和已有媒体租约重建，迟到响应无效。已知索引结构内的非法记录可单独过滤，索引不可读、版本未知或非空目录缺少索引时保护整个账号目录，恢复访问后可重试。启动清理只处理已识别账号中的缓存临时文件。
- 退出复用同一任务，正常等待迁移及已开始的清理后取消网络并排空写入；整个等待过程受 5 秒期限保护。超期终止本服务线程并解除缓存等待；未知结果不触发文件回滚或删除，设置提交仍在途时保留源与已校验目标，迟到提交不得重启线程或清理副本。

- `removePlaylist(id)` 仅移除当前账号的指定歌单快照并落盘/广播；不删除音频、歌词或活动租约。云端删除或取消收藏确认后调用，避免离线目录合并恢复已移除项。
- 移除时设置按账号的内存删除标记，本次 Worker 生命周期忽略该账号同 id 的迟到 putPlaylist；切换账号后仍保留原账号标记，其他账号同 id 不受影响。重启移除标记，允许重新收藏后正常缓存；原快照的删除结果已持久化。

### 歌曲文件下载

- `createMusicDownloadService()` 仅消费成功提交的 download/playback 设置；目录、并发、音质和标签开关在建任务时冻结，`quality=follow` 当时解析播放偏好。`enqueue({ songs, playlistName })` 支持单曲、多选与歌单目录，按账号、来源、hash、音质和目标目录去重；源 URL 与凭证仅留内存，不保存到队列。
- `setSession()` 复用缓存账号入口；代次失效后旧异步结果不可进入新账号，完成/失败任务仍归原账号。未完成任务在重启后全部暂停，提供 pause/resume/cancel/retry/retryMetadata/getState/getFile/stop；附加信息重试先复核原文件摘要，再另存编号副本，保留旧文件。
- 下载 RPC 记录发起时账号代次；包括 getFile 的标量私有路径响应也必须匹配当前代次，账号切换后迟到的文件定位请求拒绝执行。
- 云盘歌曲必须匹配 sourceUserId，使用 `/user/cloud/url` 与 original 音质；曲库使用 `/song/url`，拒绝显式试听。缓存复用通过私有 `acquireDownloadSource()` 持有租约，先复制到下载私有目录再释放；缓存迁移延迟清理该副本仍在读取的源文件，缓存源永不修改。
- 只有强 ETag、完全匹配的 Content-Range、总长度与响应验证器才续传；不支持或不匹配则重新下载。网络临时错误最多尝试三次。完成前核对实际格式、长度、SHA256、MP3 帧边界、FLAC 元数据/音频帧 CRC16 和受支持容器结构，不转码。
- 重新下载先截断并同步旧部分文件，再持久化新 ETag 检查点，成功后才写入响应；打开或同步失败不发布新身份，检查点失败保留空文件供安全重下。打开、检查点、传输及关闭失败均释放响应，已打开的文件句柄始终关闭。
- 标签在副本中写入标题、完整歌手数组、专辑、明确年份/曲序及文本歌词；封面支持 JPEG/PNG。歌词优先主进程读取用户选中版本，再查询精确匹配在线候选；时间轴输出 LRC，同步保留翻译，纯文本输出 TXT。可选信息失败保留完整音频并标记 completed-with-warning；文件和歌词均不覆盖已有用户内容。
- 发布优先使用同目录独占硬链接，不支持的文件系统回退排他复制；重名加编号。队列使用原子替换，Windows 短暂文件占用有限重试；输出路径只在主进程文件定位时读取，主窗口快照只含文件名。退出先停止下载，再关闭歌词库与缓存。

### 歌词版本管理

- `createLyricLibraryService({ root, onChanged })` 使用主进程提供的 `userData/lyric-library/`，歌曲 hash 规范化后以 SHA256 文件名保存；渲染侧只使用歌曲与版本标识，不接受目录参数。文件读取和原子替换使用异步文件操作，失败保留旧版本与损坏原件，后继操作可重试。
- `configure()` 只消费已提交的 `playback.lyricLibrary`，默认 enabled/autoSave/autoUpdate 开启、minMatch 为 high。关闭后 `list()`/`read()` 返回空结果，不自动保存且保留已有文件；偏好变化推进代次，尚未发布的旧写入取消并清理临时文件。
- `saveOnline({ hash, title, artist, sourceId, matchLevel, data, mode })` 保留原始歌词响应并递归剔除凭证/危险键。autoSave 按 any/medium/high/exact 阈值判断；autoUpdate 不依赖自动保存开关，但必须已有对应在线源。内容摘要去重，后台更新新增在线版本，不覆盖原版本、编辑副本或用户明确选中的版本。
- `read(hash)` 返回带 `selectedVersionId` 和完整 versions 的曲目；`list()` 只返回曲目信息和版本数量。读写统一补全可编辑 `data.decodeContent`，兼容普通/嵌套正文和合法 UTF-8 Base64 时间轴歌词，拒绝尚未解压的 krc1 内容。
- `saveEdit({ hash, versionId, content })` 新建并选中编辑副本；有序行时间标签不变时保留语言数据，增删行或更改时间标签时移除继承的外部翻译/罗马音和旧内嵌 language 标签，并保存 `languageReset` 供界面提示。明确编辑内嵌 language 时以新正文标签为唯一语言来源，在线原件始终保留。`select({ hash, versionId })` 持久化手动选择；自动选中的在线版本随新内容前进，手动选择保持稳定。
- 写入成功后广播 `{ hash, revision, reason }`，reason 为 online/edit/select；保存失败不广播。歌词响应限 2 MiB、编辑正文限 1 MiB，单曲限 100 个版本和 16 MiB，达到边界拒绝新增并保留已有内容。退出 `stop()` 失效待执行操作并等待当前队列结束，无后台定时任务。

## 生命周期保障

- 桌面策略将暂停、同屏且可见的应用歌词界面及同屏外部全屏组合；主窗口隐藏/最小化只重算可见性，重载/崩溃/销毁清除歌词界面状态。临时隐藏、鼠标悬停及找回状态不写设置。
- 外部全屏仅 Windows 支持：隐藏 PowerShell 接收固定 `SAMPLE`/`EXIT` 行，Win32 使用 `GetForegroundWindow`、`GetClientRect`/`ClientToScreen` 和 `MonitorFromWindow`/`GetMonitorInfo` 比较客户区与整屏范围，排除自身进程与系统桌面/任务栏。线程临时启用每显示器 DPI 感知，返回物理像素屏幕矩形，主进程用 Electron `screenToDipRect` 转换后匹配桌面窗口屏幕。
- Node 从 `app.getAppPath()/electron/services/windowsForeground.ps1` 读取随 `electron/**/*` 打包的固定脚本，再传给 PowerShell 编码命令，因此支持 `app.asar` 且不依赖本机 Node/额外原生模块。桌面歌词 helper 只在设置启用且其他隐藏条件未满足时运行，灵动岛实例仅在启用岛且外部全屏隐藏偏好开启时运行；普通/高效模式为 100/300ms，每次只允许一个待回应采样，初始化/响应期限分别 10/2 秒。
- 关闭选项、窗口或退出会停止采样、写入 EXIT 并关闭 stdin；超出 1.5 秒只终止本服务创建的 helper，3 秒仍未退出则明确返回清理失败并保留自有句柄供重试，不伪报退出；旧 helper 未结束前不创建第二个。检测错误立即失效旧全屏快照、保持歌词可见并提示，重开选项可重试；旧实例迟到输出不能修改新实例状态。未启用此选项及非 Windows 平台不创建进程。隐藏使用 Node `windowsHide:true`，不叠加会阻塞 GUI 父进程启动的 PowerShell `-WindowStyle Hidden`。
- 原生 API 行为参考：[GetClientRect](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getclientrect)、[ClientToScreen](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-clienttoscreen)、[GetForegroundWindow](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getforegroundwindow)、[Electron screen](https://www.electronjs.org/docs/latest/api/screen)。

- 安装协作端点为 `\\.\pipe\BetterKuGou.InstallQuit.v1.<PID>`，默认用户权限，不开启全用户读写。短 ASCII 行协议仅支持 `HELLO/1`、`QUIT/1`，回复 `READY/1`、`SAVED/1` 或固定失败码；能力握手限 1 秒，保存准备限 10 秒，安装器等待实际进程退出限 30 秒。只允许一个保存请求；当前随机 requestId 的一次回执有效，断开/超时/停止先失效再通知取消，停止不等待回执。SAVED 不代表文件可覆盖，安装器另查真实进程退出。

- 停止尚未完成时不创建第二个后端实例；重复停止共享同一任务。
- 正常退出清理停止超时及临时退出监听，关闭中的网络回调不能再报告连接成功。
- 就绪成功、启动期限到达、进程错误、退出及停止均解除等待并清理启动/重试定时器和探测请求；启动期限之后不再自动重试。
- 进程回调核对实例身份，旧进程的延迟退出不清除新实例和新定时器。
- 强制清理失败会拒绝停止任务并保留进程状态，允许重试；非 Windows 的 `ESRCH` 表示目标已退出。
- 后端随 Electron 生命周期运行，不依赖系统 Node.js，不留下应用退出后的端口监听。
- 更新 Worker 按请求身份隔离迟到响应；异常使当前任务可见失败，后续请求可重建 Worker，不能阻止窗口、播放或本地 API 启动。退出共享同一停止 Promise，取消网络和文件流，等待 Worker 清理，超过宽限后结束线程。

## 验证

### 音频效果边界

- 扫描系统和自选目录，真实路径去重并限制递归；每个 VST3 模块在可取消的独立子进程中加载，超时跳过，按模块真实路径与 classId 生成插件 ID。一个模块中的乐器类不会进入效果列表，缺失插件保留链中位置并提示。
- 效果链的待保存值、已持久化值和实际运行值分别跟踪；失败保留修改并支持重试，无关设置广播不覆盖失败草稿。缓冲仅允许 64/128/256/512ms，默认 128ms；状态分别发布 bufferMs 草稿和 appliedBufferMs 已保存值，单独改缓冲不重配原生链。最多 64 个实例；原生状态使用 instanceId 的 SHA256 文件名原子保存，不信任导入内容作为路径。活实例重排不重新灌入旧参数。
- 原生编辑器的参数/状态变更合并为一次 5 秒保存，不在空闲播放期间轮询整条链；关闭全局音效后仍可保存已打开插件窗口中的修改。移除、重排、关闭编辑器、释放连接和退出等待必要的保存；BPM 与插件状态的磁盘写入共用串行队列。
- 控制请求、连接/释放及保存各自串行。Utility Process 故障使整链回退原声，通过连接代次重建 Worklet 端口；单独原生子进程故障保留有效端口。移除、旁通故障插件和重新启用会在偏好保存成功后恢复链，不受旧故障标记阻挡；已失效宿主保留上次参数快照，不为移除继续读取死进程，真实磁盘错误仍阻止破坏性链变更。重建不加载未使用的旁通实例，明确打开其编辑器时只加载该实例；实际加载身份与配置实例分别跟踪。管道写入、超时和迟到错误均绑定原宿主，不能污染替换进程。重载、崩溃、关闭及退出释放子进程、窗口和媒体租约。
- PCM 使用 512 帧平面 float32，二进制包前缀保存 JSON/PCM 字节数并在分配前限长。worker 向原生最多发送 16 个未确认音频块，其余按设备采样率和已选缓冲有界排队；每个正常或旁通回复都归还一个额度，排队溢出返回对齐干声旁路确认。跳转只丢弃尚未发送的旧代块，等待已发旧代确认后合并执行最新 flush，再派发新代；切换采样率同样先排空旧格式。插件状态/编辑器命令仅等待已发音频，执行期间新音频留在缓冲，避免短暂持锁直接打断湿声。每种高频队列都有上限；原生无响应、管道积压或无效浮点数均报告故障。延迟状态中的 latencySamples/latencyMs 为插件累计延迟，Worklet 另计用户选定的传输缓冲。
- BPM 只分析已确认的当前声部，缓存键区分来源/账号/歌曲；自动确认前显示等待并以暂定 120 同步插件，手动值 20–400 优先，自动识别范围 40–240。倍速/半速修正保存为手动值；算法版本变化失效自动缓存。参数与 BPM 文件不进入设置导出。

项目根目录的 `npm test` 包含后端绑定确认、端口冲突与重试、连接失败/503 重试、共享就绪等待、启动期限、启动中退出、真实临时本地 HTTP、定时器/请求释放、并发停止及跨平台强制退出，以及更新双源、版本/资产筛选、完整性、调度、取消和 Worker 清理回归。`npm run check` 检查源码。修改真实进程行为后需实际验证 Electron 启停、更新期间的界面响应及端口释放。
