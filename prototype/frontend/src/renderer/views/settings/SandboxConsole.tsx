import { useState } from 'react'
import { Button, CardForm, CardSection } from '../../components/Controls'
import { HStack, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { useApp } from '../../store/context'
import './sandbox.css'

interface SandboxResult {
  ok: boolean
  sandbox_id: string
  cwd: string
  command: string
  exit_code: number
  stdout: string
  stderr: string
  timed_out: boolean
  truncated: boolean
  timeout_ms: number
  output_limit_bytes: number
  duration_ms: number
}

const TEST_COMMAND = 'echo sandbox-ok && pwd'

/** A real server-side PowerShell process with a fresh working directory for each run. */
export function SandboxConsole() {
  const app = useApp()
  const [command, setCommand] = useState(TEST_COMMAND)
  const [timeoutMs, setTimeoutMs] = useState(60_000)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<SandboxResult | null>(null)

  async function run() {
    setBusy(true)
    setError(null)
    try {
      const client = await app.local?.ready()
      if (!client) throw new Error('本机服务尚未连接')
      setResult(await client.call<SandboxResult>('sandboxExec', { command, timeout_ms: timeoutMs }))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <CardForm>
      <CardSection title="服务端沙盒" footer="每次执行创建独立工作目录，不继承模型密钥等环境变量；默认超时 60 秒，Bot 可按任务请求至多 10 分钟，默认输出上限 64 KiB。">
        <VStack gap={10} className="sandbox-runner">
          <label className="sandbox-field">
            <span>命令</span>
            <textarea
              className="field-box sandbox-command"
              value={command}
              rows={4}
              spellCheck={false}
              aria-label="沙盒命令"
              onChange={(event) => setCommand(event.target.value)}
            />
          </label>
          <label className="sandbox-field">
            <span>超时</span>
            <select className="field-box sandbox-timeout" value={timeoutMs} onChange={(event) => setTimeoutMs(Number(event.target.value))}>
              <option value={1000}>1 秒</option>
              <option value={10_000}>10 秒</option>
              <option value={30_000}>30 秒</option>
              <option value={60_000}>1 分钟</option>
              <option value={120_000}>2 分钟</option>
              <option value={300_000}>5 分钟</option>
              <option value={600_000}>10 分钟</option>
            </select>
          </label>
          <HStack gap={8}>
            <Button disabled={busy || !command.trim()} onClick={() => void run()}>{busy ? '运行中…' : '运行命令'}</Button>
            <Button kind="secondary" disabled={busy} onClick={() => { setCommand(TEST_COMMAND); setResult(null); setError(null) }}>恢复测试命令</Button>
          </HStack>
        </VStack>
      </CardSection>

      {error ? <div className="sandbox-error">{error}</div> : null}
      {result ? (
        <CardSection title="执行结果">
          <HStack gap={8} wrap className="sandbox-meta">
            <span className={result.ok ? 'sandbox-badge success' : 'sandbox-badge danger'}>{result.ok ? '成功' : '失败'}</span>
            <Text size="caption" tone="secondary">退出码 {result.exit_code}</Text>
            <Text size="caption" tone="secondary">{result.duration_ms} ms</Text>
            {result.timed_out ? <span className="sandbox-badge danger">已超时</span> : null}
            {result.truncated ? <span className="sandbox-badge warning">输出已截断</span> : null}
          </HStack>
          <Text size="caption" tone="secondary" className="selectable">工作目录：{result.cwd}</Text>
          <div className="sandbox-output-label">stdout</div>
          <pre className="sandbox-output">{result.stdout || '(无输出)'}</pre>
          {result.stderr ? <>
            <div className="sandbox-output-label">stderr</div>
            <pre className="sandbox-output sandbox-stderr">{result.stderr}</pre>
          </> : null}
        </CardSection>
      ) : null}
    </CardForm>
  )
}

