# Electron 壳

`main.js` 在 Electron 主进程中启动本地 LinkDock 服务，创建 Apple Silicon 兼容的 macOS 窗口，并注册菜单栏托盘。界面仍通过本地回环地址加载，因此连接能力和浏览器开发模式共用同一套 API。
