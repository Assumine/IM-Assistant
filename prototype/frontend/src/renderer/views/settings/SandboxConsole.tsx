import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, CardForm, CardSection, ChoicePicker, Disclosure, SearchField, Spinner, Switch, ValueRow } from '../../components/Controls'
import { HStack, Spacer, VStack } from '../../components/Stack'
import { Text } from '../../components/Text'
import { fileChange, sandboxRequests, subscribeSandboxRequests, type SandboxAccess, type SandboxAction, type SandboxFile } from '../../lib/sandbox'
import { useApp } from '../../store/context'
import { ACTION, ReviewFields, VoteRow, type Preview, type Vote } from '../SandboxReview'

type Review = {
  votes: Vote[]; action: SandboxAction | 'read' | 'list' | 'status' | 'search'
  outcome: 'allow' | 'review' | 'deny'; at: string; path: string | null
}
type Space = {
  id: string; name: string; access: SandboxAccess; count: number; bytes: number
  reviewers: string[]; eligible: string[]; reviewValid: boolean; reviews: Review[]
}
type Entry = {
  id: string; botId: string; modelId: string | null; path: string; action: SandboxAction
  createdAt: string; expiresAt: string; status: 'pending_approval' | 'executed' | 'rejected' | 'stale' | 'expired'
}
type Overview = {
  bots: Space[]; pending: Entry[]; recent: Entry[]; models: { id: string; name: string }[]
  limits: { files: number; bytes: number; file: number; reviewers: number }
}
type Call = <T>(method: string, payload?: Record<string, unknown>) => Promise<T>
const ACCESS = [{ id: 'edit', label: '可编辑' }, { id: 'read', label: '只读' }, { id: 'off', label: '关闭' }] as const
const STATUS = { executed: '已执行', rejected: '已拒绝', stale: '已失效', expired: '已过期', pending_approval: '待审批' }
const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)
const time = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })

export function SandboxConsole() {
  const app = useApp()
  const local = app.local
  const pending = useSyncExternalStore(subscribeSandboxRequests, sandboxRequests)
  const [data, setData] = useState<Overview>()
  const [selected, select] = useState('')
  const [preview, show] = useState<Preview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [refresh, setRefresh] = useState(0)
  const reload = () => setRefresh((n) => n + 1)
  const call: Call = useCallback(async <T,>(method: string, payload: Record<string, unknown> = {}) => {
    const client = await local?.ready()
    if (!client) throw new Error('本机服务尚未连接')
    return client.call<T>(method, payload)
  }, [local])

  useEffect(() => {
    let active = true
    void call<Overview>('sandboxOverview').then((next) => {
      if (!active) return
      setData(next)
      show((old) => next.pending.some((entry) => entry.id === old?.id) ? old : undefined)
    }).catch((e) => { if (active) setError(message(e)) })
    return () => { active = false }
  }, [call, refresh, pending])

  const space = data?.bots.find((bot) => bot.id === selected) ?? data?.bots[0]
  const botName = (id: string) => {
    const name = data?.bots.find((bot) => bot.id === id)?.name
    if (!name) return id
    return data?.bots.some((bot) => bot.name === name && bot.id !== id) ? `${name} · ${id.slice(0, 8)}` : name
  }
  async function run(fn: () => Promise<void>) {
    setBusy(true)
    setError('')
    setNotice('')
    try { await fn() } catch (e) {
      setError(message(e))
      reload()
    } finally { setBusy(false) }
  }

  function setAccess(bot: Space, access: SandboxAccess) {
    if (bot.access === access) return
    void run(async () => {
      const result = await call<{ sandbox_access: SandboxAccess }>('sandboxAccess', { botId: bot.id, access })
      if (result.sandbox_access !== access) throw new Error('文件权限未更新')
      setData((old) => old && { ...old, bots: old.bots.map((item) => item.id === bot.id ? { ...item, access } : item) })
      setNotice(`${botName(bot.id)} 的文件权限已更新`)
      reload()
    })
  }

  function review(entry: Entry) {
    if (entry.id === preview?.id) return show(undefined)
    if (busy) return
    show(undefined)
    void run(async () => {
      const result = await call<Preview>('sandboxPreview', { id: entry.id })
      if (result.id !== entry.id || result.botId !== entry.botId || result.path !== entry.path || result.action !== entry.action) {
        throw new Error('申请已变化，请重新查看')
      }
      show(result)
    })
  }

  function saveReviewers(bot: Space, reviewers: string[]) {
    void run(async () => {
      const result = await call<{ sandbox_reviewers: string[] }>('sandboxReviewers', { botId: bot.id, reviewers })
      if (result.sandbox_reviewers?.join(',') !== reviewers.join(',')) throw new Error('审核模型与所选不符，请重新查看')
      setNotice(botName(bot.id) + (reviewers.length ? ' 的审核模型已更新' : ' 已关闭模型审核'))
      reload()
    })
  }

  function decide(change: Preview, approved: boolean) {
    void run(async () => {
      const result = await call<{ status: Entry['status']; continuation?: 'queued' | 'failed' }>(
        'sandboxDecide', { id: change.id, digest: change.digest, approved },
      )
      show(undefined)
      const next = result.continuation === 'failed' ? '，后续处理未能启动'
        : result.continuation === 'queued' ? '，已安排原任务继续处理' : ''
      setNotice(`${botName(change.botId)} · ${ACTION[change.action]}${STATUS[result.status]}${next}`)
      reload()
    })
  }

  return (
    <CardForm>
      <CardSection title={data?.pending.length ? `待审批 · ${data.pending.length}` : '待审批'}
        accessory={<Button kind="secondary" disabled={busy} onClick={() => { setError(''); setNotice(''); reload() }}>刷新</Button>}>
        {error ? <Text role="alert" tone="danger">{error}</Text> : notice ? <Text role="status">{notice}</Text> : null}
        {!data && !error ? <Spinner /> : null}
        {data && !data.pending.length && <Text tone="secondary">没有待审批的操作</Text>}
        {data?.pending.map((entry) => (
          <Disclosure key={entry.id} expanded={preview?.id === entry.id} onToggle={() => review(entry)}
            label={<Text truncate grow title={entry.path}>{botName(entry.botId)} · {entry.path}</Text>}
            accessory={<Text tone={entry.action === 'delete' ? 'danger' : 'attention'}>{ACTION[entry.action]}</Text>}>
            {preview?.id === entry.id && <>
              <Text size="caption" tone="secondary">{time(entry.expiresAt)} 到期</Text>
              <ReviewFields preview={preview} busy={busy} decide={decide} />
            </>}
          </Disclosure>
        ))}
      </CardSection>
      {space && data ? (
        <CardSection title="独立文件空间" footer="文件仅存于当前 Bot 的沙盒。大幅改写、整份覆盖和删除需要逐次审批。">
          <ValueRow label="Bot">
            <ChoicePicker selection={space.id} disabled={busy} options={data.bots.map((b) => ({ id: b.id, label: botName(b.id) }))}
              onChange={(id) => { select(id); setError(''); setNotice('') }} />
          </ValueRow>
          <ValueRow label="文件权限" detail="关闭后保留文件，未处理的申请失效。">
            <ChoicePicker<SandboxAccess> selection={space.access} disabled={busy} options={[...ACCESS]} onChange={(id) => setAccess(space, id)} />
          </ValueRow>
          {(space.access !== 'off' || space.reviewers.length > 0) && <Reviewers
            key={space.id + ':' + space.reviewers.join(',') + ':' + space.reviewValid}
            space={space} data={data} busy={busy} save={(ids) => saveReviewers(space, ids)} />}
          <ValueRow label="已使用" detail={`单个文本文件最多 ${data.limits.file / 1024} KiB`}>
            <Text tone="secondary" tabular>{space.count} / {data.limits.files} 个 · {Math.ceil(space.bytes / 1024)} / {data.limits.bytes / 1024} KiB</Text>
          </ValueRow>
          {space.access !== 'off' && <Files key={space.id + space.access} space={space} call={call} reload={reload} pending={data.pending} />}
        </CardSection>
      ) : data ? <CardSection title="独立文件空间"><Text tone="secondary">创建 Bot 后即可管理文件和权限。</Text></CardSection> : null}
      {data?.recent.length ? (
        <CardSection title="最近审批" fold="sandbox.history">
          {data.recent.map((entry) => (
            <HStack key={entry.id} gap={8}>
              <VStack grow shrink gap={3}>
                <Text truncate title={entry.path}>{ACTION[entry.action]} · {entry.path}</Text>
                <Text size="caption" tone="secondary" truncate>{botName(entry.botId)} · {time(entry.createdAt)}</Text>
              </VStack>
              <Text tone={entry.status === 'executed' ? 'added' : 'secondary'}>{STATUS[entry.status]}</Text>
            </HStack>
          ))}
        </CardSection>
      ) : null}
    </CardForm>
  )
}

const OPERATION = { ...ACTION, read: '读取', list: '列出文件', status: '查询申请', search: '搜索' }
const OUTCOME = { allow: '已放行', review: '转人工', deny: '已拦截' }

function Reviewers({ space, data, busy, save }: {
  space: Space; data: Overview; busy: boolean; save: (ids: string[]) => void
}) {
  const [open, toggle] = useState(false)
  const [ids, setIds] = useState(space.reviewers)
  const [query, search] = useState('')
  const names = new Map(data.models.map((model) => [model.id, model.name]))
  const choices = [...new Set([...space.reviewers, ...space.eligible])]
  const cap = data.limits.reviewers
  const changed = ids.join(',') !== space.reviewers.join(',') || !space.reviewValid
  return (
    <Disclosure label={<Text>模型审核</Text>} expanded={open} onToggle={() => toggle(!open)}
      accessory={<Text tone={space.reviewValid ? 'secondary' : 'attention'}>
        {!space.reviewValid ? '请重新选择' : space.reviewers.length ? space.reviewers.length + ' 个模型' : '关闭'}
      </Text>}>
      {!space.reviewValid && <Text tone="attention">审核模型配置已变化，请重新确认名单。</Text>}
      {choices.length ? <>
        <Text size="caption" tone="secondary">
          每次 Bot 申请都会调用选中的模型，最多 {cap} 个。只发送操作类型、权限和改动规模等信息。任一拒绝即拦截，写入意见不全转人工。
        </Text>
        {choices.length > 6 && <SearchField value={query} onChange={search} prompt="筛选审核模型" />}
        {choices.filter((id) => (names.get(id) ?? id).toLowerCase().includes(query.trim().toLowerCase())).map((id) =>
          <Switch key={id} on={ids.includes(id)}
            disabled={busy || (!ids.includes(id) && (ids.length >= cap || !space.eligible.includes(id)))}
            onChange={(on) => setIds(on ? [...ids, id] : ids.filter((v) => v !== id))}>
            {names.get(id) ?? '模型已移除'}{space.eligible.includes(id) ? '' : '（不可用）'}
          </Switch>)}
        {changed && <HStack gap={8} justify="flex-end" wrap>
          {data.pending.some((item) => item.botId === space.id) && <Text size="caption" tone="attention">更改后原申请失效</Text>}
          <Button kind="secondary" disabled={busy} onClick={() => setIds(space.reviewers)}>还原</Button>
          <Button disabled={busy || ids.some((id) => !space.eligible.includes(id))}
            onClick={() => save(ids)}>{ids.length ? '保存审核设置' : '关闭模型审核'}</Button>
        </HStack>}
      </> : <Text tone="secondary">在模型设置中添加独立的审核模型后即可选择。</Text>}
      {space.reviews.map((review, index) => <VStack gap={3} key={review.at + index}>
        <Text size="caption" tone="secondary" truncate title={review.path ?? undefined}>
          {[time(review.at), OPERATION[review.action], review.path, OUTCOME[review.outcome]].filter(Boolean).join(' · ')}
        </Text>
        {review.votes.map((vote) => <VoteRow key={vote.modelId} vote={{ ...vote, name: names.get(vote.modelId) }} />)}
      </VStack>)}
    </Disclosure>
  )
}

function Files({ space, call, reload, pending }: {
  space: Space; call: Call; reload: () => void; pending: Entry[]
}) {
  const [paths, setPaths] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [current, setCurrent] = useState<SandboxFile>()
  const [draft, setDraft] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const latest = useRef(0)
  const editable = space.access === 'edit'
  const file = useCallback(<T,>(operation: Record<string, unknown>) =>
    call<T>('sandboxFile', { botId: space.id, operation }), [call, space.id])
  useEffect(() => {
    const id = ++latest.current
    void file<{ files: string[] }>({ action: 'list' }).then(({ files }) => {
      if (latest.current === id) setPaths(files)
    }).catch((e) => { if (latest.current === id) setError(message(e)) })
    return () => { latest.current++ }
  }, [file, pending])

  function open(item?: SandboxFile) {
    setCurrent(item)
    setSubmitted('')
    setDraft(item?.content ?? '')
    setError('')
    setNotice('')
  }

  async function read(path: string) {
    setBusy(true)
    try { open(await file<SandboxFile>({ action: 'read', path })) }
    catch (e) { setError(message(e)) }
    finally { setBusy(false) }
  }

  async function write(operation: Record<string, unknown>) {
    setBusy(true)
    setError('')
    try {
      const result = await file<{ status: 'executed' } | { status: 'pending_approval'; request_id: string }>(operation)
      open()
      if (result.status === 'executed') setNotice('已保存')
      else setSubmitted(result.request_id)
      reload()
    } catch (e) { setError(message(e)) }
    finally { setBusy(false) }
  }

  const changes = current && current.revision ? fileChange(current, draft) : null
  const shown = paths.filter((path) => path.toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <VStack gap={10}>
      <HStack gap={8} wrap>
        <Text weight="medium">文本文件</Text>
        <Spacer />
        {current ? <Button kind="secondary" disabled={busy} onClick={() => open()}>返回列表</Button>
          : editable && <Button kind="secondary" disabled={busy} onClick={() => open({ path: '', revision: '', content: '' })}>新建文件</Button>}
      </HStack>
      {error ? <Text role="alert" tone="danger">{error}</Text> : notice ? <Text role="status">{notice}</Text> : null}
      {submitted && pending.some((item) => item.id === submitted) && <Text role="status">已提交审批，文件尚未更改</Text>}
      {current ? <>
        {current.revision ? <Text truncate mono title={current.path} className="selectable">{current.path}</Text> :
          <input className="field-box" aria-label="文件名" placeholder="例如 notes/day.md" disabled={busy}
            value={current.path} onChange={(e) => setCurrent({ ...current, path: e.target.value })} />}
        <textarea className="field-box" aria-label="文件内容" rows={8} value={draft} readOnly={busy || !editable}
          onChange={(e) => setDraft(e.target.value)} />
        {editable && <HStack gap={8} wrap>
          {current.revision && <Button kind="secondary" disabled={busy}
            onClick={() => void write({ action: 'delete', path: current.path, revision: current.revision })}>申请删除</Button>}
          <Spacer />
          <Button disabled={busy || !current.path.trim() || (!!current.revision && draft === current.content)}
            onClick={() => void write(changes ?? { action: 'create', path: current.path, content: draft })}>
            {changes?.action === 'overwrite' ? '申请覆盖' : changes ? '保存修改' : '创建'}
          </Button>
        </HStack>}
      </> : <>
        {(paths.length > 5 || query) && <SearchField value={query} onChange={setQuery} prompt="筛选文件名" />}
        {!shown.length && <Text tone="secondary">{paths.length ? '没有匹配的文件' : '暂无文件'}</Text>}
        {shown.map((path) => (
          <HStack key={path} gap={8}>
            <Text truncate grow title={path}>{path}</Text>
            <Button kind="secondary" disabled={busy} onClick={() => void read(path)}>打开</Button>
          </HStack>
        ))}
      </>}
    </VStack>
  )
}

