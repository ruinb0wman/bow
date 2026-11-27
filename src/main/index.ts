import { app, BrowserWindow, screen, shell } from 'electron'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TabManager } from './tabManager'
import { OverlayManager } from './overlay'
import { FloatWindowManager } from './floatWindow'
import { installCloseConfirm } from './closeConfirm'
import { AgentNotify } from './agentNotify'
import { activateAgentTab } from './agentActivate'
import { createSystemNotifier } from './systemNotify'
import { registerIpc, sendToChrome, wireWindowIpc } from './ipc'
import { initStores, getSettingsStore } from './stores'
import { setupDevTools } from './devtools'
import { setupTabShortcuts } from './tabShortcuts'
import { onTabActivated as onFindTabActivated, onTabClosed as onFindTabClosed, onTabNavigated as onFindTabNavigated } from './findBar'
import { loadRendererEntry } from './rendererEntry'
import { startMcpServer, CORE_MCP_TOOL_NAMES } from './mcp'
import { createTabTargets } from './tabTarget'
import { applyProxy } from './proxy'
import { applyBrowserIdentity } from './ua'
import { acquireSingletonLock } from './singleInstance'
import { collectOpenTargets, defaultOpenTargetDeps } from './openArgs'
import { PluginKernel } from './plugins/kernel'
import type { LocalFileMode } from './plugins/fileOpeners'
import { BUILTIN_PLUGINS } from './plugins/builtin'
import { AGENT_WINDOW_TITLE, WindowManager } from './windows'
import type { WindowContext, WindowRole } from './windows'
import { APP_DESKTOP_NAME } from '@shared/ua'
import { IS_MCP, IS_MCP_STDIO, IS_MCP_HTTP, MCP_HTTP_PORT, MCP_HTTP_TOKEN, log, logError } from './logger'

/** agent 窗口相对聚焦窗口的级联偏移(轻标识:让 AI 的窗口不与用户的重叠) */
const AGENT_CASCADE_OFFSET = 32

/** agent 窗口的位置:相对当前聚焦窗口偏移,并夹在工作区内(避免开到屏幕外) */
function agentCascadeBounds(): { x: number; y: number } | null {
  const ref = windows?.focused()?.window
  if (!ref || ref.isDestroyed()) return null
  const b = ref.getBounds()
  const area = screen.getDisplayMatching(b).workArea
  const x = Math.min(b.x + AGENT_CASCADE_OFFSET, area.x + Math.max(0, area.width - 720))
  const y = Math.min(b.y + AGENT_CASCADE_OFFSET, area.y + Math.max(0, area.height - 480))
  return { x, y }
}

function createWindow(role: WindowRole = 'user'): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 480,
    ...(role === 'agent' ? (agentCascadeBounds() ?? {}) : {}),
    frame: false,
    show: false,
    backgroundColor: '#1e1f24',
    // 网页全屏只在窗口内部生效(bow 的 chrome 是同级 view,窗口进全屏会把它一起顶掉)。
    // 页面照旧以为自己在全屏,窗口侧由 TabManager 降级成最大化,见 enter-html-full-screen。
    fullscreenable: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  win.once('ready-to-show', () => win.show())
  // 注意:resize → tabs.layout() 的接线在 wireWindowContext 里(那时 tabs 才存在)
  loadRendererEntry(win.webContents, 'index')
  return win
}

/** 多窗口注册表(进程级);`null` 表示 whenReady 尚未完成 */
let windows: WindowManager | null = null
let kernel: PluginKernel
/**
 * 代理状态(终端里的 pi)落地端:`tabId → 标签角标 + 系统通知`。
 * 进程级单例 —— 信号的权威身份 tabId 是全局唯一的,由它自己查表找到所属窗口。
 */
let agentNotify: AgentNotify

app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
// 本地 html 的相对资源(图片 / CSS / 普通脚本)本来就能加载,但 <script type="module"> 与 fetch
// 会被 Chromium 的 file:// opaque origin 拦掉。这个开关只放宽 file:// 文档之间的互访,
// http(s) 页面加载 file:// 依旧被拒。
app.commandLine.appendSwitch('allow-file-access-from-files')

if (IS_MCP_STDIO) {
  // stdio 模式下禁止 Chromium 往 stdout 打日志,避免破坏协议帧
  app.commandLine.appendSwitch('disable-logging')
}

// Linux 桌面集成标识:必须与已安装的 .desktop 文件基名逐字一致
// (由内置插件「默认浏览器」写在 ~/.local/share/applications/com.ruinb0w.bow.desktop),否则
// Wayland app_id / X11 WM_CLASS 对不上 —— 图标与窗口分组会飘。Electron 要求该调用发生在 ready 之前,
// 所以它不能和 whenReady 里的 applyBrowserIdentity() 放一起。
if (process.platform === 'linux') app.setDesktopName(APP_DESKTOP_NAME)

// 命令行带来的打开目标(文件管理器「用 bow 打开」/ 终端 `bow x.html`)。
// stdio 模式下 argv 是 MCP 客户端拼的,绝不能当文件打开;dev 是 `electron . <args>`,
// 打包后是 `bow <args>`,所以 skip 随 app.isPackaged 变。
const initialTargets = IS_MCP_STDIO
  ? []
  : collectOpenTargets(process.argv, app.isPackaged ? 1 : 2, defaultOpenTargetDeps(), {
      onSkip: (arg, reason) => log('忽略启动参数', arg, reason)
    })

/**
 * `--edit` 开关:注册表里的「编辑」动词(以及工具栏的「用编辑器打开…」)用它表达
 * 「这个文件要**编辑**而不是浏览」。`collectOpenTargets` 会把 `--`开头的参数当开关丢掉,
 * 所以这里独立读一次。
 */
function hasEditFlag(argv: string[]): boolean {
  return argv.includes('--edit')
}

// 必须在 app ready 之前取锁。第二个实例拿到锁失败后会触发已有实例的 second-instance,
// 由后者**开一个新窗口**,自己则直接退出(不创建窗口)。
const hasSingletonLock = acquireSingletonLock({
  isStdio: IS_MCP_STDIO,
  requestLock: () => app.requestSingleInstanceLock()
})
app.on('second-instance', (_e, argv, workingDirectory) => {
  // 第二个进程只负责传递意图(它自己随即退出)。多窗口语义:**重复启动 = 开新窗口**,
  // 旧窗口保持原样,不再把用户从当前窗口拽走。
  // windows 还没建好(极早到达)时忽略:等 whenReady 完成后的首个窗口即可。
  if (IS_MCP_STDIO || !windows) return
  const targets = collectOpenTargets(argv, app.isPackaged ? 1 : 2, defaultOpenTargetDeps(workingDirectory), {
    onSkip: (arg, reason) => log('忽略启动参数', arg, reason)
  })
  createWindowContext(targets, 'user', hasEditFlag(argv) ? 'edit' : 'open')
})

/**
 * 开一个启动目标。本地文件先让插件认领一把(典型:编辑器插件把它换成 nvim 标签页),
 * 没人认领才照旧开标签。认领是同步的,所以这里的时序与以前完全一样。
 *
 * 认领只在「本地文件」这条通路上生效:http(s) 目标与地址栏输入的那条通路不经过这里。
 */
function openLaunchTarget(tabs: TabManager, target: string, mode: LocalFileMode): void {
  if (target.startsWith('file:')) {
    let path: string | null = null
    try {
      path = fileURLToPath(target)
    } catch {
      // 非本机 file URL(带 host 等)→ 交给标签页自己处理
      path = null
    }
    if (path && kernel.fileOpeners.claim(path, mode)) {
      log('本地文件已由插件认领', path, mode)
      return
    }
  }
  tabs.create(target)
}

/** 建一个窗口 + 它的 TabManager / OverlayManager / FloatWindowManager,登记进注册表并接线 */
function createWindowContext(targets: string[], role: WindowRole = 'user', mode: LocalFileMode = 'open'): WindowContext {
  const win = createWindow(role)
  const tabs = new TabManager(win, windows!.ids)
  const overlay = new OverlayManager(win, tabs)
  const float = new FloatWindowManager(win, tabs)
  const ctx = windows!.register(win, tabs, overlay, float, role)
  wireWindowContext(ctx, targets, mode)
  log('创建窗口', ctx.id, role, targets.length > 0 ? `目标 ${targets.length} 个` : '(主页)')
  return ctx
}

/**
 * 单个窗口的运行时接线。第一个窗口与后续窗口共用同一条路径 —— 这样「hook 必须先于窗口创建」
 * 之外的每一条约束都只有一处实现。
 */
function wireWindowContext(ctx: WindowContext, targets: string[], mode: LocalFileMode = 'open'): void {
  const { window: win, tabs, overlay, float } = ctx

  // 浮窗的开/关状态回灌 chrome:工具栏要据此点亮图标(Esc 关闭与崩溃重建都不经点击路径)
  float.onStateChange((state) => sendToChrome(ctx, 'float:state', state))

  // agent 窗口的轻标识:标题固定带后缀。chrome 页面的 document.title(index.html 的 <title>Bow</title>)
  // 会同步到窗口标题,不拦掉的话 setTitle 会被覆盖 —— 所以只对 agent 窗口 preventDefault。
  if (ctx.role === 'agent') {
    win.on('page-title-updated', (e) => e.preventDefault())
    win.setTitle(AGENT_WINDOW_TITLE)
  }

  // 多标签时先弹确认框再关窗口(Alt+F4 / 自绘关闭按钮都汇聚到 close 事件)
  installCloseConfirm(ctx)

  // 窗口重新获得 OS 焦点:把键盘焦点交还活动标签页,避免 Electron 默认恢复到 chrome webContents(地址栏)
  const focusActivePage = (): void => {
    if (overlay.isFullOpen) return // 全窗弹层打开时不抢焦点
    const active = tabs.getActiveView()
    if (active && !active.view.webContents.isDestroyed()) {
      // 这条日志直接对应 chrome 侧的 `chrome:page-focus`(页面视图拿到键盘焦点),
      // E2E 靠它区分「窗口获焦导致的重聚焦」与「切标签导致的重聚焦」。
      log('窗口获焦:键盘焦点还给活动页面标签', active.info.id)
      active.view.webContents.focus()
    }
  }
  win.on('focus', focusActivePage)
  // 窗口失焦:让 chrome 侧地址栏主动释放焦点,消除 Electron 焦点恢复落到地址栏的路径
  win.on('blur', () => {
    if (!win.isDestroyed()) win.webContents.send('chrome:window-blur')
  })
  // 窗口缩放 → 页面视图重新布局(几何由 TabManager 统一算)
  win.on('resize', () => tabs.layout())

  // chrome UI 自己崩了(渲染进程被杀):重新加载它。标签是**独立的 WebContentsView**,
  // 不受影响 —— 不重载的话用户看到的就是一整片空白/“窗口没了”。
  win.webContents.on('render-process-gone', (_e, details) => {
    logError('chrome UI 渲染进程异常退出,重新加载', details.reason, details.exitCode)
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.reload()
  })

  // 标签页 webContents → 内核内容注入宿主
  tabs.setPageTracker({ track: (wc) => kernel.trackPage(wc) })

  // 标签生命周期 → 插件事件总线(历史等插件它们工作)
  tabs.on('tab-navigated', (p) => {
    kernel.emitEvent('tab:navigated', p)
    // 页内查找:导航后文档重建,高亮已丢 —— 收起查找条
    onFindTabNavigated(ctx, p.tabId)
  })
  tabs.on('tab-created', (t) => kernel.emitEvent('tab:created', t))
  tabs.on('tab-closed', (t) => {
    kernel.emitEvent('tab:closed', t)
    onFindTabClosed(ctx, t.id)
  })
  tabs.on('tab-activated', (t) => {
    kernel.emitEvent('tab:activated', t)
    // 页内查找:焦点切到了别的标签 → 收起(查找条与高亮都只对当前标签有效)
    onFindTabActivated(ctx, t.id)
  })

  // 新建/关闭标签后把弹层重新置顶,防止新视图盖住已打开的弹层
  tabs.on('tabs-changed', () => {
    overlay.raise()
  })

  // 标签关闭 → 撤掉它的代理角标与通知(必须在主进程记,因为 TabManager 先摘 record 再发事件)
  tabs.on('tab-closed', (tab) => agentNotify.tabClosed(tab.id))
  // 窗口关闭 → 把本窗口所有标签的代理状态(角标 + `blocked` 系统通知)一并撤掉。
  // 为什么不靠 tab-closed:**关窗口不会逐标签发 tab-closed**(视图被直接销毁了),
  // 于是那些标签的「等你确认」通知会永远留在桌面上 —— 这里按窗口清一次。
  win.on('closed', () => {
    for (const tab of tabs.listTabs()) agentNotify.tabClosed(tab.id)
  })

  // chrome 侧事件(chrome:tab-updated / tab:list-changed / groups:changed / chrome:page-focus)
  wireWindowIpc(ctx)

  win.webContents.on('did-finish-load', () => {
    // 首个标签:优先打开命令行 / 文件管理器传来的目标(每个目标一个标签),否则开主页。
    // 放在这里而不是更早,是为了保证 registerIpc() 已挂好 tabs-changed 广播。
    if (tabs.listTabs().length > 0) return
    if (targets.length > 0) {
      for (const target of targets) openLaunchTarget(tabs, target, mode)
      return
    }
    tabs.create(getSettingsStore().get().homepage)
  })

  win.webContents.on('will-navigate', (e) => {
    // 防止 chrome UI 自身被导航走
    e.preventDefault()
  })
}

app.whenReady().then(async () => {
  if (!hasSingletonLock) {
    app.quit()
    return
  }
  // 先于一切窗口/视图/存储:显示名 → bow、userData 钉旧路径、UA 全局签名
  applyBrowserIdentity()
  initStores()
  // 代理必须在任何页面/网络请求之前生效（网页与 net.fetch 都靠它）
  await applyProxy()
  // 先于任何窗口/视图创建:保证 DevTools / Tab 快捷键监听覆盖全部 webContents
  setupDevTools()

  // 插件内核:网络钩子与内容注入必须在任何窗口/视图创建前安装
  kernel = new PluginKernel()
  kernel.reserveMcpToolNames(CORE_MCP_TOOL_NAMES)
  kernel.registerAll(BUILTIN_PLUGINS)
  kernel.installHooks()
  await kernel.activateEnabled()

  windows = new WindowManager({ createWindow: (targets, role) => createWindowContext(targets, role) })
  agentNotify = new AgentNotify({
    resolve: (tabId) => {
      const hit = windows!.byTabId(tabId)
      if (!hit) return null
      return { setBadge: (badge) => hit.ctx.tabs.setAgentState(tabId, badge) }
    },
    notify: createSystemNotifier({
      activate: (tabId) => void activateAgentTab(windows!, tabId),
      logPath: process.env.BOW_NOTIFY_LOG
    })
  })
  // 快捷键需要「按键来源的窗口」,用惰性取值:此时 windows 已存在但还没有窗口
  setupTabShortcuts(
    () => windows!,
    () => kernel
  )

  // 外链:http(s) 与本地文件由 TabManager 接管为新标签,其它协议(邮件等)才交给系统处理程序。
  // 多窗口:开在**发起 window.open 的那个窗口**;来源认不出(chrome/overlay)则落到聚焦窗口。
  app.on('web-contents-created', (_e, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      // http(s) 与本地文件都进标签页;其它协议走系统默认处理程序(shell.openExternal)
      if (/^(https?|file):/i.test(url)) {
        const ctx = windows?.byWebContents(contents) ?? windows?.focused() ?? null
        ctx?.tabs.create(url)
        return { action: 'deny' }
      }
      shell.openExternal(url)
      return { action: 'deny' }
    })
  })

  // 插件内核的运行时依赖(多窗口下全部经 WindowManager 解析;插件 activate 期间不会触达)
  kernel.setTabProvider(() => ({
    list: () => windows!.allTabs(),
    getActive: () => windows!.focused()?.tabs.getActiveTabInfo() ?? null
  }))
  // 插件建内部页标签的唯一入口(ctx.tabs.openInternal)。只认内部页 —— 收窄能力,见 PluginTabHost 的注释
  kernel.setTabHost({
    openInternal: (page, opts) => {
      const wc = (opts?.windowId === undefined ? null : windows!.byId(opts.windowId)) ?? windows!.focused()
      return wc?.tabs.openInternal(page)?.id ?? null
    }
  })
  // 页面执行 API:主世界执行 JS(元素框选等交互式脚本),带超时保护
  kernel.setPageApi({
    activeTabId: () => windows!.focused()?.tabs.getActiveTabInfo()?.id ?? null,
    // 「带这个标签到眼前」:与点系统通知走同一条实现(切标签 + 页面视图焦点 + 提窗口到前台)
    activate: (tabId) => activateAgentTab(windows!, tabId),
    focus: (tabId) => {
      const hit = windows!.byTabId(tabId)
      if (hit && !hit.record.view.webContents.isDestroyed()) hit.record.view.webContents.focus()
    },
    execute: (tabId, code, opts) => {
      const hit = windows!.byTabId(tabId)
      if (!hit || hit.record.view.webContents.isDestroyed()) {
        return Promise.reject(new Error('标签页不存在或已关闭'))
      }
      const wc = hit.record.view.webContents
      const timeoutMs = opts?.timeoutMs ?? 10_000
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`页面脚本执行超时(${timeoutMs}ms)`)), timeoutMs)
        wc.executeJavaScript(code, true).then(
          (value) => {
            clearTimeout(timer)
            resolve(value)
          },
          (err) => {
            clearTimeout(timer)
            reject(err)
          }
        )
      })
    },
    // 远程调试标签(设备检查插件用):内核负责拼 devtools:// 前端地址,插件只给 CDP 目标。
    // windowId 省略时开在聚焦窗口(多窗口下插件可显式指定)。
    openDevToolsTab: (url, title, activate, windowId) => {
      const ctx = (windowId != null ? windows!.byId(windowId) : null) ?? windows!.focused()
      if (!ctx) throw new Error('没有可用窗口')
      return ctx.tabs.createInspectorTab(url, title, activate ?? true).id
    }
  })
  kernel.setBroadcaster((channel, payload) => windows!.broadcast(channel, payload))
  // 插件事件的定向通道:只发给「拥有该标签的窗口」的 chrome。
  // 多窗口下开面板必须走这条 —— 广播会让每个窗口都开一份并互抢焦点。
  kernel.setTabWindowSender((tabId, channel, payload) => {
    const hit = windows!.byTabId(tabId)
    if (hit) sendToChrome(hit.ctx, channel, payload)
  })
  // 代理状态上报的落地端(终端插件经 `ctx.service.agent.report` 调它)
  kernel.setAgentReporter((report) => agentNotify.report(report))
  kernel.setUiHost({
    // 插件停用:关掉**所有窗口**里属于它的浮层(每窗口一套 overlay)
    closePluginOverlays: (pluginId) => {
      for (const ctx of windows!.list) {
        const current = ctx.overlay.currentId
        if (current && current.startsWith(`plugin:${pluginId}:`)) ctx.overlay.show(null)
      }
    }
  })

  // 首个窗口:命令行 / 文件管理器传来的目标各开一个标签,否则开主页。
  // stdio 模式下浏览器是 MCP 客户端的子进程 —— 这个窗口就是 agent 的,标成 agent 角色。
  createWindowContext(initialTargets, IS_MCP_STDIO ? 'agent' : 'user', hasEditFlag(process.argv) ? 'edit' : 'open')

  registerIpc(windows, kernel)

  if (IS_MCP_STDIO) {
    startMcpServer({ windows, kernel })
  }
  // MCP HTTP 服务:先注入内核运行时依赖,再起强制模式(若有),最后唤醒等待中的插件。
  // 顺序即优先级:MCP_HTTP=1 先占住宿主,插件(默认开启)只会在没人起过时才真正监听。
  kernel.attachMcpHttpDeps({ windows, kernel })
  if (IS_MCP_HTTP) {
    void kernel.mcpHttp.start({ port: MCP_HTTP_PORT, token: MCP_HTTP_TOKEN, source: 'env' }).then((s) => {
      // HTTP 模式下 stdout 不承载协议,地址直接打到终端方便复制
      if (s.url) console.log(`MCP HTTP 端点: ${s.url}(由 MCP_HTTP 环境变量强制开启)`)
      else logError('MCP HTTP 启动失败', s.error ?? '未知错误')
    })
  }
  // stdio 模式下浏览器是 MCP 客户端的子进程,再开一个 HTTP 端点没有意义,
  // 而且会与常驻实例抢 8765(谁先起谁占,另一个只能在设置页看到端口占用错误)。
  // 需要在 stdio 下也要端点就显式设 MCP_HTTP=1(强制模式不受这里影响)。
  if (!IS_MCP_STDIO) kernel.notifyMcpHttpReady()

  log('应用已启动', { mcp: IS_MCP, http: IS_MCP_HTTP, version: app.getVersion() })
})

app.on('window-all-closed', () => {
  app.quit()
})

// ---------- 崩溃/异常留痕 ----------
// 双击启动的 bow 没有终端，窗口“说没就没”时只能靠这几行日志定位（browser.log 现在任何模式都写）。
// 子进程（GPU / utility / 网络服务）掉线不会带走主进程，但会让功能莫名失效，所以一并记下来。
app.on('child-process-gone', (_e, details) => {
  logError('子进程异常退出', { type: details.type, reason: details.reason, code: details.exitCode })
})
app.on('render-process-gone', (_e, wc, details) => {
  logError('渲染进程异常退出', { reason: details.reason, code: details.exitCode, url: wc?.getURL?.() })
})
// 正常退出时也留一行：日志停在“应用已启动”而没这一行 = 进程是被硬杀的
process.on('exit', (code) => {
  log('主进程退出', { code })
})
process.on('uncaughtException', (e) => {
  logError('未捕获异常', e)
})
process.on('unhandledRejection', (reason) => {
  logError('未处理的 Promise 拒绝', reason)
})
