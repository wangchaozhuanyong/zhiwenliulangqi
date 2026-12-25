// 快捷操作网页管理弹窗：自由新增、编辑、排序与删除快捷直达网页（与设置页及工作台快捷栏双向实时同步）
import { useState } from 'react'
import { App as AntdApp, Input, Modal } from 'antd'
import { DEFAULT_QUICK_LINKS, type QuickLinkItem } from '../../../../shared/modules'
import { useCloudDockStore } from '../store'

export interface QuickLinksManageModalProps {
  open: boolean
  onClose: () => void
}

function normalizeUrlInput(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

export default function QuickLinksManageModal({
  open,
  onClose
}: QuickLinksManageModalProps): React.JSX.Element {
  const { message } = AntdApp.useApp()
  const settings = useCloudDockStore((s) => s.settings)
  const updateSettings = useCloudDockStore((s) => s.updateSettings)
  const links: QuickLinkItem[] = settings.quickLinks ?? DEFAULT_QUICK_LINKS

  const [newIcon, setNewIcon] = useState('🌐')
  const [newLabel, setNewLabel] = useState('')
  const [newUrl, setNewUrl] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editIcon, setEditIcon] = useState('')
  const [editLabel, setEditLabel] = useState('')
  const [editUrl, setEditUrl] = useState('')
  const [saving, setSaving] = useState(false)

  const persistLinks = async (next: QuickLinkItem[], okMsg: string): Promise<void> => {
    setSaving(true)
    try {
      await updateSettings({ quickLinks: next })
      message.success(okMsg)
    } finally {
      setSaving(false)
    }
  }

  const handleAdd = async (): Promise<void> => {
    const url = normalizeUrlInput(newUrl)
    if (!url) {
      message.warning('请输入有效的 http / https 网址（如 https://ip.me 或 console.cloud.google.com）')
      return
    }
    const label = newLabel.trim() || new URL(url).hostname.replace(/^www\./i, '')
    const icon = newIcon.trim().slice(0, 4) || '🌐'
    const nextItem: QuickLinkItem = {
      id: `ql-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      label: label.slice(0, 24),
      url,
      icon
    }
    await persistLinks([...links, nextItem], `已添加快捷网页「${nextItem.label}」`)
    setNewLabel('')
    setNewUrl('')
    setNewIcon('🌐')
  }

  const handleStartEdit = (item: QuickLinkItem): void => {
    setEditingId(item.id)
    setEditIcon(item.icon || '🌐')
    setEditLabel(item.label)
    setEditUrl(item.url)
  }

  const handleCommitEdit = async (): Promise<void> => {
    if (!editingId) return
    const url = normalizeUrlInput(editUrl)
    if (!url) {
      message.warning('请输入有效的网址')
      return
    }
    const label = editLabel.trim() || new URL(url).hostname.replace(/^www\./i, '')
    const next = links.map((item) =>
      item.id === editingId
        ? {
            ...item,
            icon: editIcon.trim().slice(0, 4) || '🌐',
            label: label.slice(0, 24),
            url
          }
        : item
    )
    await persistLinks(next, `已保存快捷网页「${label}」`)
    setEditingId(null)
  }

  const handleDelete = async (item: QuickLinkItem): Promise<void> => {
    const next = links.filter((x) => x.id !== item.id)
    if (editingId === item.id) setEditingId(null)
    await persistLinks(next, `已删除快捷网页「${item.label}」`)
  }

  const handleMove = async (index: number, delta: -1 | 1): Promise<void> => {
    const target = index + delta
    if (target < 0 || target >= links.length) return
    const next = [...links]
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved)
    await persistLinks(next, '已更新快捷网页顺序')
  }

  const handleResetDefaults = async (): Promise<void> => {
    await persistLinks([...DEFAULT_QUICK_LINKS], '已恢复默认快捷网页预设')
  }

  return (
    <Modal
      open={open}
      title="管理快捷操作网页"
      onCancel={onClose}
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <button
            type="button"
            className="cd-btn"
            disabled={saving}
            onClick={() => void handleResetDefaults()}
          >
            恢复默认预设
          </button>
          <button type="button" className="cd-btn cd-btn-primary" onClick={onClose}>
            完成
          </button>
        </div>
      }
      width={540}
      style={{ maxWidth: 'calc(100vw - 16px)' }}
      centered
      destroyOnHidden
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ fontSize: 12, color: 'var(--cd-text-muted)', lineHeight: 1.5 }}>
          点击任意快捷网页会直接在当前选中账号的<b>右侧真内核浏览器</b>中打开；新增/删除后同步生效于分屏栏、宽屏顶栏、新建环境预设与设置页。
        </div>

        {/* 新增行 */}
        <div
          style={{
            display: 'flex',
            gap: 6,
            flexWrap: 'wrap',
            padding: 10,
            borderRadius: 8,
            border: '1px solid var(--cd-border)',
            background: 'var(--cd-bg-subtle)'
          }}
        >
          <Input
            value={newIcon}
            maxLength={4}
            onChange={(e) => setNewIcon(e.target.value)}
            style={{ width: 46, textAlign: 'center' }}
            placeholder="🌐"
            title="图标 Emoji（可选）"
          />
          <Input
            value={newLabel}
            maxLength={24}
            onChange={(e) => setNewLabel(e.target.value)}
            style={{ width: 112, flex: '1 1 100px' }}
            placeholder="名称（如 IP检测）"
          />
          <Input
            value={newUrl}
            onChange={(e) => setNewUrl(e.target.value)}
            onPressEnter={() => void handleAdd()}
            style={{ flex: '2 1 140px', minWidth: 120, fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11.5 }}
            placeholder="网址（如 https://ip.me）"
          />
          <button
            type="button"
            className="cd-btn cd-btn-primary"
            style={{ height: 32, padding: '0 12px' }}
            disabled={saving || !newUrl.trim()}
            onClick={() => void handleAdd()}
          >
            + 添加
          </button>
        </div>

        {/* 列表 */}
        {links.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '22px 0', color: 'var(--cd-text-faint)', fontSize: 12 }}>
            暂无快捷操作网页，可在上方添加常用网址或点击左下角恢复默认
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 340, overflowY: 'auto' }}>
            {links.map((item, idx) => {
              const isEditing = editingId === item.id
              return (
                <div
                  key={item.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    flexWrap: 'wrap',
                    padding: '7px 9px',
                    borderRadius: 8,
                    border: '1px solid var(--cd-border)',
                    background: 'var(--cd-bg-surface)'
                  }}
                >
                  {isEditing ? (
                    <>
                      <Input
                        size="small"
                        value={editIcon}
                        maxLength={4}
                        onChange={(e) => setEditIcon(e.target.value)}
                        style={{ width: 40, textAlign: 'center' }}
                      />
                      <Input
                        size="small"
                        value={editLabel}
                        maxLength={24}
                        onChange={(e) => setEditLabel(e.target.value)}
                        style={{ width: 105 }}
                      />
                      <Input
                        size="small"
                        value={editUrl}
                        onChange={(e) => setEditUrl(e.target.value)}
                        onPressEnter={() => void handleCommitEdit()}
                        style={{ flex: 1, fontFamily: 'SF Mono, Menlo, monospace', fontSize: 11 }}
                      />
                      <button
                        type="button"
                        className="cd-btn cd-btn-primary"
                        style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                        disabled={saving}
                        onClick={() => void handleCommitEdit()}
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        className="cd-btn"
                        style={{ height: 24, padding: '0 7px', fontSize: 11 }}
                        onClick={() => setEditingId(null)}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <>
                      <span style={{ fontSize: 14, flexShrink: 0 }}>{item.icon || '🌐'}</span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: 600, fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {item.label}
                        </div>
                        <div
                          className="cd-mono"
                          style={{
                            fontSize: 10.5,
                            color: 'var(--cd-text-muted)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap'
                          }}
                          title={item.url}
                        >
                          {item.url}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="cd-btn-icon"
                        style={{ width: 22, height: 22, fontSize: 11 }}
                        disabled={saving || idx === 0}
                        title="上移"
                        onClick={() => void handleMove(idx, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="cd-btn-icon"
                        style={{ width: 22, height: 22, fontSize: 11 }}
                        disabled={saving || idx === links.length - 1}
                        title="下移"
                        onClick={() => void handleMove(idx, 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="cd-btn"
                        style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                        disabled={saving}
                        onClick={() => handleStartEdit(item)}
                      >
                        修改
                      </button>
                      <button
                        type="button"
                        className="cd-btn"
                        style={{
                          height: 24,
                          padding: '0 8px',
                          fontSize: 11,
                          color: 'var(--cd-red)',
                          borderColor: 'rgba(239,68,68,0.32)'
                        }}
                        disabled={saving}
                        onClick={() => void handleDelete(item)}
                      >
                        删除
                      </button>
                    </>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </Modal>
  )
}
