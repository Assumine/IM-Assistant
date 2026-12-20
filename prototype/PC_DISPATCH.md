# PC 客户端派单与回执

同一台 PC 可以打开 IM-Assistant 网页聊天，也可以开启本机执行能力。当前执行能力通过同机运行的轻量进程提供。以后如接入 Windows 客户端，可由客户端管理这个进程的配对、启动和状态。

服务端在宿主机监听 `http://127.0.0.1:19422`，对外入口为 [IM-Assistant](https://my.r37387722.nyat.app:47072/)。目标 PC 的浏览器和执行进程都使用这个 HTTPS 入口。回环地址只供服务器本机访问，在其他 PC 上指向它们各自的本机。

在 Bot 配置中选定一台 PC。群内点名该 Bot，或直接私聊它，请它处理本机工作区里的文件。示例消息为「@Planner 在工作 PC 新建 notes.md，写入今天的验收结论」。群主按 Bot 的审批模式确认后，执行机领取任务。结果回到发起会话。

首版支持检查文本文件的大小和行数、提取文本摘录、新建草稿。PC 只操作本地指定目录的 UTF-8 文本文件。新建操作不会覆盖同名文件。原生 Codync Host 仍可通过已有终端配置提供人工终端。

## 配对

1. 在服务器的 SQLite 数据库旁新建 pc-devices.json。每台 PC 使用独立设备 ID 和独立令牌。tokenEnv 填服务器进程的环境变量名，在服务器和该 PC 的进程环境内分别设置同一随机令牌。执行端固定读取 IM_PC_DEVICE_TOKEN。
2. 在执行机创建专用工作根目录，并在其中按每个允许执行的 Bot ID 建立一级子目录。只放允许该 Bot 处理的文件。目录和日志应由执行器账户控制，其他本地账户只获得所需的权限。
3. 保留 `client/Start-Client.ps1` 和 `backend/` 的相对目录。Windows 上用 PowerShell 7 启动。开启本机执行时需要 Python 3.11 或以上版本。
4. 在网页 Bot 配置中绑定设备。执行器开始轮询后设备显示在线。断线后等待设备主动重连。

下面是服务器端 pc-devices.json 的示例。

    {
      "work-pc": {
        "name": "工作 PC",
        "capability": "write",
        "tokenEnv": "IM_PC_TOKEN_WORK"
      }
    }

### Windows 启动入口

在 `prototype` 目录运行以下命令即可打开聊天，默认不启动执行能力。

```powershell
.\client\Start-Client.ps1
```

在同一台 PC 开启执行时，使用相同的启动入口。

```powershell
.\client\Start-Client.ps1 -EnableExecution -DeviceId work-pc -Workspace 'D:/BotFiles' -Journal 'D:/WorkerState/work-pc.db' -Capability write
```

浏览器和执行进程使用同一个默认 HTTPS 地址。可用 `-Server` 一起改成其他地址。执行进程优先读取 `IM_PC_DEVICE_TOKEN`，缺少该变量时在终端中隐藏输入令牌。令牌无需填入启动参数。按 `Ctrl+C` 关闭这次启动的执行进程，浏览器仍可聊天。

需预先创建日志父目录。只读设备在服务端和执行端都使用 read，执行端默认 read。三档审批中，请求批准要求全部操作先获批，自动审批只放行查看与摘录，完全访问放行设备本身允许的操作。

## 重连与停止

- 服务端用 SQLite 持久化任务。执行端用独立日志保存领取身份和回执，应保留原日志重启。
- 回执传输失败时，执行器从日志重发。已开始且没有确切回执的任务显示待核验，执行器不会重做。
- 开始前可停止。PC 已获准开始时，停止请求会显示为等待实际回执，已完成的本机操作不会撤销。
- 已绑定 PC 的任务只由指定设备领取。PC 离线时保留任务。未绑定的 Bot 可以继续使用原有服务端文件沙盒。
- 执行端日志和工作区数据库都应随各自的数据一同备份。若设备或日志丢失，先核对本地文件和已领取任务再换设备；已领取的旧任务不会交给新日志身份。

## TabBridge 网页操控

在目标 PC 上安装 TabBridge，给浏览器中的目标域名授权，并把它设为 TabBridge 的默认域名。服务器 `pc-devices.json` 中同一设备增加 `"browserDomains": ["example.com"]`，每个子域名单独写明。启动客户端时，在原启动命令上加 `-TabBridgeDirectory 'D:/软件开发/TabBridge'`。执行进程使用该 PC 上的 TabBridge Python 接口和已安装的 Playwright。

Bot 可申请查看当前页正文、按可见名称点击一个按钮或链接，或按字段标签填值。每次都在原会话显示域名和动作，并等待批准。可写设备才能点击或填写。读取到的结果会回到发起会话。执行前核对已连接标签页的域名，填写范围限普通表单字段。请在授权域名下打开目标页面，再在群里点名已绑定该 PC 的 Bot。

