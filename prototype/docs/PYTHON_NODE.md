# 路径 Python 节点（P0）

Python 节点只做确定性计算，不调用模型、不调用工具、不联网、不写宿主文件。需要取数或调用外部系统时，使用前置 `tool` 节点；非结构化理解使用 `reason` 节点。

## 节点字段

```json
{
  "id": "validate",
  "kind": "python",
  "input": {"raw_source": "$trigger.input.raw_source"},
  "input_schema": {"type": "object", "required": ["raw_source"]},
  "output_schema": {"type": "object", "required": ["verdict", "data", "errors", "metrics", "evidence"]},
  "code": "import json\n...",
  "code_sha256": "可省略，保存时由服务端计算并校验",
  "timeout_ms": 30000,
  "memory_limit": 256,
  "imports_allow": ["json", "re", "statistics", "datetime", "decimal", "collections", "itertools", "functools", "operator", "math", "sys"],
  "network": false,
  "fs_write": false,
  "retry": {"max": 1, "backoff": "fixed"},
  "next": "route"
}
```

- `input_schema` 和 `output_schema` 必填；输入或输出不合 Schema 时节点失败。
- `code_sha256` 与源码不一致时拒绝保存或运行。
- 运行器优先使用 `IM_PLUGIN_IMAGE_PY` 指向的固定摘要 Linux 镜像；镜像需带 `python3` 和 `/usr/bin/timeout`。未配置镜像时默认直接拒绝运行。
- 没有 Docker 的个人部署可以显式开启受限本地运行器：在 `production.json` 写入 `"pythonRuntime": "local"`，启动脚本会设置 `IM_PLUGIN_PYTHON_RUNTIME=local`。它用当前 Python 的隔离模式启动独立进程，使用临时工作目录、导入白名单、审计钩子拦截联网/子进程/文件写入/越界读取和硬超时；此模式不提供容器级内存上限。
- 容器使用 `--network=none`、只读文件系统、非特权用户、丢弃 capabilities、CPU、内存和进程数限制以及硬超时。
- Python 代码从标准输入读取 `{input, trigger, run, config}`，其中 `input` 只包含节点 `input` 映射解析后的已声明字段；输出必须是 JSON 对象。
- `imports_allow` 为第二层导入白名单；运行时还会拒绝 `socket/http/urllib/subprocess/os` 等联网和系统访问模块。

## 留痕

路径运行记录的 Python 步骤包含：

- `code_sha256`：源码版本；
- `input_sha256`：节点实际输入；
- `output_sha256`：节点输出；
- `elapsed_ms`、`attempt`；
- `failure_class`：`invalid_input`、`contract_violation`、`timeout`、`internal`。

同一运行、同一步骤、同一输入和代码版本应产生同一输出哈希。`condition` 读取 Python 输出的 `verdict` 或 `data.<path>`；字段缺失、表达式不匹配时默认走 `no`。

天气样例见 `examples/weather-plan.json`，输入 fixture 见 `examples/weather-source.json`。
