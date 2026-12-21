// 自定义「同号直达」快捷链接管理弹窗：支持添加、填入当前网页、修改、上下排序/置顶、删除与恢复默认
import { useState } from 'react'
import { App as AntdApp, Input, Modal, Popconfirm } from 'antd'
import { DEFAULT_QUICK_LINKS, type QuickLinkItem } from '../../../../shared/modules'

const PRESET_ICONS = ['🔗', '☁️', '🧠', '✨', '📧', '🔑', '💳', '📊', '⚙️', '🌐', '📁', '🚀', '🛡️', '📝']

function normalizeUrlInput(raw: string): string {
  const clean = raw.trim()
  if (!clean) return ''
  return /^https?:\/\//i.test(clean) ? clean : `https://${clean}`
}

export default function QuickLinksManagerModal({
  open,
  links,
  visibleCount,
  currentTabUrl,
  currentTabTitle,
  onSave,
  onClose
}: {
  open: boolean
  links: QuickLinkItem[]
  visibleCount: number
  currentTabUrl: string
  currentTabTitle: string
  onSave: (nextLinks: QuickLinkItem[]) => Promise<void>
  onClose: () => void
}): React.JSX.Element {
  const { message } = AntdApp.useApp()

  // 新增表单
  const [newIcon, setNewIcon] = useState('🔗')
  const [newLabel, setNewLabel] = useState('')
  const [newUrl, setNewUrl] = useState('')
  const [saving, setSaving] = useState(false)

  // 行内编辑态
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editIcon, setEditIcon] = useState('🔗')
  const [editLabel, setEditLabel] = useState('')
  const [editUrl, setEditUrl] = useState('')

  const [prevOpen, setPrevOpen] = useState(open)
  if (prevOpen !== open) {
    setPrevOpen(open)
    if (open) setEditingId(null)
  }

  const persist = async (next: QuickLinkItem[], okMsg?: string): Promise<void> => {
    setSaving(true)
    try {
      await onSave(next)
      if (okMsg) message.success(okMsg)
    } finally {
      setSaving(false)
    }
  }

  const handleAdd = async (): Promise<void> => {
    const label = newLabel.trim()
    const url = normalizeUrlInput(newUrl)
    if (!label) {
      message.warning('请输入按钮名称')
      return
    }
    if (!url) {
      message.warning('请输入跳转网址')
      return
    }
    try {
      new URL(url)
    } catch {
      message.warning('网址格式不正确，请输入有效链接（如 https://console.cloud.google.com）')
      return
    }
    const item: QuickLinkItem = {
      id: `ql-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      icon: newIcon.trim() || '🔗',
      label: label.slice(0, 28),
      url
    }
    await persist([...links, item], `已添加快捷入口「${item.label}」`)
    setNewLabel('')
    setNewUrl('')
    setNewIcon('🔗')
  }

  const handleFillCurrentPage = (): void => {
    if (!currentTabUrl || !/^https?:\/\//i.test(currentTabUrl)) {
      message.info('当前标签页暂无可收藏的 http/https 网址')
      return
    }
    setNewUrl(currentTabUrl)
    if (!newLabel.trim()) {
      let fallbackName = currentTabTitle.trim()
      if (!fallbackName) {
        try {
          fallbackName = new URL(currentTabUrl).hostname.replace(/^www\./, '')
        } catch {
          fallbackName = '常用网页'
        }
      }
      setNewLabel(fallbackName.slice(0, 16))
    }
    message.success('已填入当前浏览网页地址')
  }

  const startEdit = (item: QuickLinkItem): void => {
    setEditingId(item.id)
    setEditIcon(item.icon || '🔗')
    setEditLabel(item.label)
    setEditUrl(item.url)
  }

  const commitEdit = async (): Promise<void> => {
    if (!editingId) return
    const label = editLabel.trim()
    const url = normalizeUrlInput(editUrl)
    if (!label || !url) {
      message.warning('名称和网址均不能为空')
      return
    }
    try {
      new URL(url)
    } catch {
      message.warning('网址格式不正确')
      return
    }
    const next = links.map((l) =>
      l.id === editingId
        ? { ...l, icon: editIcon.trim() || '🔗', label: label.slice(0, 28), url }
        : l
    )
    setEditingId(null)
    await persist(next, `已更新「${label}」`)
  }

  const moveItem = async (index: number, targetIndex: number): Promise<void> => {
    if (targetIndex < 0 || targetIndex >= links.length || index === targetIndex) return
    const next = [...links]
    const [moved] = next.splice(index, 1)
    next.splice(targetIndex, 0, moved)
    await persist(next)
  }

  const deleteItem = async (id: string): Promise<void> => {
    const next = links.filter((l) => l.id !== id)
    if (editingId === id) setEditingId(null)
    await persist(next, '已删除快捷入口')
  }

  const handleResetDefaults = async (): Promise<void> => {
    setEditingId(null)
    await persist(
      DEFAULT_QUICK_LINKS.map((x) => ({ ...x })),
      '已恢复默认 4 个常用谷歌快捷入口'
    )
  }

  return (
    <Modal
      open={open}
      title="管理「同号直达」快捷跳转链接"
      onCancel={onClose}
      width={680}
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Popconfirm
            title="恢复为默认的 4 个快捷链接（GCP 结算 / Vertex AI / AI Studio / Gmail）？"
            okText="恢复默认"
            cancelText="取消"
            onConfirm={() => void handleResetDefaults()}
          >
            <button type="button" className="cd-btn" disabled={saving}>
              ↺ 恢复默认 4 项
            </button>
          </Popconfirm>
          <button type="button" className="cd-btn cd-btn-primary" onClick={onClose}>
            完成
          </button>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {/* 快速新增区 */}
        <div
          style={{
            padding: 12,
            borderRadius: 10,
            border: '1px solid var(--cd-border)',
            background: 'var(--cd-bg-subtle)'
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 8
            }}
          >
            <strong style={{ fontSize: 12.5 }}>＋ 添加新的同号直达链接</strong>
            <button
              type="button"
              className="cd-btn cd-btn-soft"
              style={{ height: 24, fontSize: 11 }}
              onClick={handleFillCurrentPage}
            >
              📌 填入当前正在浏览的网页
            </button>
          </div>

          <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
            {PRESET_ICONS.map((ic) => (
              <button
                key={ic}
                type="button"
                className="cd-btn"
                style={{
                  height: 24,
                  width: 28,
                  padding: 0,
                  justifyContent: 'center',
                  borderColor: newIcon === ic ? 'var(--cd-accent)' : undefined,
                  background: newIcon === ic ? 'var(--cd-accent-soft)' : undefined
                }}
                onClick={() => setNewIcon(ic)}
                title={`选用图标 ${ic}`}
              >
                {ic}
              </button>
            ))}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '54px 140px 1fr auto', gap: 6 }}>
            <Input
              value={newIcon}
              maxLength={4}
              onChange={(e) => setNewIcon(e.target.value)}
              placeholder="图标"
              style={{ textAlign: 'center' }}
            />
            <Input
              value={newLabel}
              maxLength={28}
              onChange={(e) => setNewLabel(e.target.value)}
              placeholder="按钮名称（如 API 密钥）"
              onPressEnter={() => void handleAdd()}
            />
            <Input
              value={newUrl}
              onChange={(e) => setNewUrl(e.target.value)}
              placeholder="https://console.cloud.google.com/apis/credentials"
              onPressEnter={() => void handleAdd()}
              style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 12 }}
            />
            <button
              type="button"
              className="cd-btn cd-btn-primary"
              style={{ height: 32, padding: '0 14px' }}
              disabled={saving}
              onClick={() => void handleAdd()}
            >
              添加
            </button>
          </div>
        </div>

        {/* 现有快捷链接列表 */}
        <div style={{ fontSize: 11.5, color: 'var(--cd-text-muted)' }}>
          共 {links.length} 条 · 前 {Math.min(visibleCount, links.length)}{' '}
          条自动直显在顶部栏，超出部分自动收进 <strong>「更多 ▾」</strong>{' '}
          下拉菜单（拖动/上下调整排序即可决定优先展示哪些）
        </div>

        <div style={{ maxHeight: 310, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {links.length === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--cd-text-faint)' }}>
              暂无快捷直达链接，请在上方添加或点击左下角恢复默认
            </div>
          ) : (
            links.map((item, idx) => {
              const isEditing = editingId === item.id
              const inMainBar = idx < visibleCount
              return (
                <div
                  key={item.id}
                  style={{
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: '1px solid var(--cd-border)',
                    background: 'var(--cd-surface)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6
                  }}
                >
                  {isEditing ? (
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '48px 130px 1fr auto auto',
                        gap: 6,
                        alignItems: 'center'
                      }}
                    >
                      <Input
                        size="small"
                        value={editIcon}
                        maxLength={4}
                        onChange={(e) => setEditIcon(e.target.value)}
                        style={{ textAlign: 'center' }}
                      />
                      <Input
                        size="small"
                        value={editLabel}
                        maxLength={28}
                        onChange={(e) => setEditLabel(e.target.value)}
                        onPressEnter={() => void commitEdit()}
                      />
                      <Input
                        size="small"
                        value={editUrl}
                        onChange={(e) => setEditUrl(e.target.value)}
                        onPressEnter={() => void commitEdit()}
                        style={{ fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
                      />
                      <button
                        type="button"
                        className="cd-btn cd-btn-primary"
                        style={{ height: 24, fontSize: 11 }}
                        disabled={saving}
                        onClick={() => void commitEdit()}
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        className="cd-btn"
                        style={{ height: 24, fontSize: 11 }}
                        onClick={() => setEditingId(null)}
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontSize: 13 }}>{item.icon || '🔗'}</span>
                          <strong style={{ fontSize: 12.5 }}>{item.label}</strong>
                          <span
                            className={`cd-badge ${inMainBar ? 'cd-badge-green' : 'cd-badge-blue'}`}
                            style={{ fontSize: 10, padding: '1px 5px' }}
                          >
                            {inMainBar ? '直显栏' : '更多下拉'}
                          </span>
                        </div>
                        <div
                          className="cd-mono"
                          style={{
                            fontSize: 11,
                            color: 'var(--cd-text-faint)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            marginTop: 2
                          }}
                          title={item.url}
                        >
                          {item.url}
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="cd-btn"
                          style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                          disabled={saving || idx === 0}
                          title="置顶到最前"
                          onClick={() => void moveItem(idx, 0)}
                        >
                          置顶
                        </button>
                        <button
                          type="button"
                          className="cd-btn"
                          style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                          disabled={saving || idx === 0}
                          title="上移一位"
                          onClick={() => void moveItem(idx, idx - 1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="cd-btn"
                          style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                          disabled={saving || idx === links.length - 1}
                          title="下移一位"
                          onClick={() => void moveItem(idx, idx + 1)}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="cd-btn"
                          style={{ height: 22, padding: '0 7px', fontSize: 11 }}
                          onClick={() => startEdit(item)}
                        >
                          修改
                        </button>
                        <Popconfirm
                          title={`确认删除快捷入口「${item.label}」？`}
                          okText="删除"
                          cancelText="取消"
                          onConfirm={() => void deleteItem(item.id)}
                        >
                          <button
                            type="button"
                            className="cd-btn"
                            style={{ height: 22, padding: '0 7px', fontSize: 11, color: 'var(--cd-red)' }}
                          >
                            删除
                          </button>
                        </Popconfirm>
                      </div>
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>
    </Modal>
  )
}
