// 全局统一大数据分页栏组件：支持桌面表格完整模式与左侧窄栏紧凑模式，内置页码直达与每页条数切换
import { useState } from 'react'

export interface PaginationBarProps {
  total: number
  page: number
  pageSize: number
  pageSizeOptions?: number[]
  compact?: boolean
  /** 紧凑模式下在较宽侧栏（>=430px）里压成单行横向分页栏，省出更多纵向列表空间 */
  singleRow?: boolean
  unitLabel?: string
  /** 是否在只有 1 页时依然显示（紧凑模式默认总条目超过最小档才显示，表格模式建议始终显示总数） */
  alwaysShow?: boolean
  onPageChange: (nextPage: number) => void
  onPageSizeChange?: (nextSize: number) => void
}

export default function PaginationBar({
  total,
  page,
  pageSize,
  pageSizeOptions = [20, 50, 100, 200],
  compact = false,
  singleRow = false,
  unitLabel = '条',
  alwaysShow = false,
  onPageChange,
  onPageSizeChange
}: PaginationBarProps): React.JSX.Element | null {
  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)))
  const safePage = Math.max(1, Math.min(page, totalPages))
  const [jumpDraft, setJumpDraft] = useState(String(safePage))
  const [prevSafePage, setPrevSafePage] = useState(safePage)
  if (prevSafePage !== safePage) {
    setPrevSafePage(safePage)
    setJumpDraft(String(safePage))
  }

  if (total === 0) return null
  if (!alwaysShow && total <= pageSize && !onPageSizeChange) return null
  if (compact && !alwaysShow && total <= Math.min(...pageSizeOptions, pageSize)) return null

  const startIdx = (safePage - 1) * pageSize + 1
  const endIdx = Math.min(safePage * pageSize, total)

  const commitJump = (): void => {
    const parsed = Number.parseInt(jumpDraft.trim(), 10)
    if (!Number.isFinite(parsed)) {
      setJumpDraft(String(safePage))
      return
    }
    const clamped = Math.max(1, Math.min(totalPages, parsed))
    setJumpDraft(String(clamped))
    if (clamped !== safePage) onPageChange(clamped)
  }

  if (compact) {
    if (singleRow) {
      return (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '6px 10px',
            borderTop: '1px solid var(--cd-border)',
            background: 'var(--cd-surface-subtle)',
            fontSize: 11,
            color: 'var(--cd-text-muted)',
            flexShrink: 0
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="cd-num" style={{ whiteSpace: 'nowrap' }}>
              {startIdx}–{endIdx} / {total} {unitLabel}
            </span>
            {onPageSizeChange && (
              <select
                className="cd-select"
                style={{ width: 74, height: 22, fontSize: 11, padding: '0 4px' }}
                value={pageSize}
                onChange={(e) => onPageSizeChange(Number(e.target.value) || pageSize)}
              >
                {pageSizeOptions.map((sz) => (
                  <option key={sz} value={sz}>
                    {sz}/页
                  </option>
                ))}
              </select>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 22, padding: '0 6px', fontSize: 11 }}
              disabled={safePage <= 1}
              title="首页"
              onClick={() => onPageChange(1)}
            >
              «
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 22, padding: '0 7px', fontSize: 11 }}
              disabled={safePage <= 1}
              title="上一页"
              onClick={() => onPageChange(safePage - 1)}
            >
              ‹
            </button>
            <input
              type="number"
              min={1}
              max={totalPages}
              value={jumpDraft}
              onChange={(e) => setJumpDraft(e.target.value)}
              onBlur={commitJump}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitJump()
              }}
              aria-label="跳转页码"
              title="输入页码按回车直达"
              className="cd-input cd-num"
              style={{
                width: 40,
                height: 22,
                padding: '0 4px',
                textAlign: 'center',
                fontSize: 11
              }}
            />
            <span className="cd-num" style={{ whiteSpace: 'nowrap' }}>
              / {totalPages}
            </span>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 22, padding: '0 7px', fontSize: 11 }}
              disabled={safePage >= totalPages}
              title="下一页"
              onClick={() => onPageChange(safePage + 1)}
            >
              ›
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 22, padding: '0 6px', fontSize: 11 }}
              disabled={safePage >= totalPages}
              title="末页"
              onClick={() => onPageChange(totalPages)}
            >
              »
            </button>
          </div>
        </div>
      )
    }

    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          padding: '7px 10px',
          borderTop: '1px solid var(--cd-border)',
          background: 'var(--cd-surface-subtle)',
          fontSize: 11,
          color: 'var(--cd-text-muted)',
          flexShrink: 0
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6
          }}
        >
          <span className="cd-num">
            {startIdx}–{endIdx} / {total} {unitLabel}
          </span>
          {onPageSizeChange && (
            <select
              className="cd-select"
              style={{ width: 76, height: 22, fontSize: 11, padding: '0 4px' }}
              value={pageSize}
              onChange={(e) => onPageSizeChange(Number(e.target.value) || pageSize)}
            >
              {pageSizeOptions.map((sz) => (
                <option key={sz} value={sz}>
                  {sz}/页
                </option>
              ))}
            </select>
          )}
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 4
          }}
        >
          <div style={{ display: 'flex', gap: 3 }}>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 22, padding: '0 6px', fontSize: 11 }}
              disabled={safePage <= 1}
              title="首页"
              onClick={() => onPageChange(1)}
            >
              «
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 22, padding: '0 7px', fontSize: 11 }}
              disabled={safePage <= 1}
              title="上一页"
              onClick={() => onPageChange(safePage - 1)}
            >
              ‹
            </button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
            <input
              type="number"
              min={1}
              max={totalPages}
              value={jumpDraft}
              onChange={(e) => setJumpDraft(e.target.value)}
              onBlur={commitJump}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitJump()
              }}
              aria-label="跳转页码"
              title="输入页码按回车直达"
              className="cd-input cd-num"
              style={{
                width: 40,
                height: 22,
                padding: '0 4px',
                textAlign: 'center',
                fontSize: 11
              }}
            />
            <span className="cd-num">/ {totalPages}</span>
          </div>
          <div style={{ display: 'flex', gap: 3 }}>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 22, padding: '0 7px', fontSize: 11 }}
              disabled={safePage >= totalPages}
              title="下一页"
              onClick={() => onPageChange(safePage + 1)}
            >
              ›
            </button>
            <button
              type="button"
              className="cd-btn"
              style={{ height: 22, padding: '0 6px', fontSize: 11 }}
              disabled={safePage >= totalPages}
              title="末页"
              onClick={() => onPageChange(totalPages)}
            >
              »
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 10,
        padding: '10px 14px',
        borderTop: '1px solid var(--cd-border)',
        fontSize: 12,
        color: 'var(--cd-text-muted)',
        flexShrink: 0
      }}
    >
      <span className="cd-num">
        显示第 {startIdx}–{endIdx} {unitLabel}，共 {total} {unitLabel}（第 {safePage} / {totalPages} 页）
      </span>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        {onPageSizeChange && (
          <select
            className="cd-select"
            style={{ width: 98, height: 26, fontSize: 11.5 }}
            value={pageSize}
            onChange={(e) => onPageSizeChange(Number(e.target.value) || pageSize)}
          >
            {pageSizeOptions.map((sz) => (
              <option key={sz} value={sz}>
                {sz} {unitLabel}/页
              </option>
            ))}
          </select>
        )}

        <button
          type="button"
          className="cd-btn"
          style={{ height: 26 }}
          disabled={safePage <= 1}
          onClick={() => onPageChange(1)}
        >
          首页
        </button>
        <button
          type="button"
          className="cd-btn"
          style={{ height: 26 }}
          disabled={safePage <= 1}
          onClick={() => onPageChange(safePage - 1)}
        >
          上一页
        </button>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <span>跳至</span>
          <input
            type="number"
            min={1}
            max={totalPages}
            value={jumpDraft}
            onChange={(e) => setJumpDraft(e.target.value)}
            onBlur={commitJump}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitJump()
            }}
            aria-label="跳转页码"
            title="输入页码按回车直接跳转"
            className="cd-input cd-num"
            style={{ width: 52, height: 26, padding: '0 6px', textAlign: 'center', fontSize: 12 }}
          />
          <span>/ {totalPages} 页</span>
        </div>

        <button
          type="button"
          className="cd-btn"
          style={{ height: 26 }}
          disabled={safePage >= totalPages}
          onClick={() => onPageChange(safePage + 1)}
        >
          下一页
        </button>
        <button
          type="button"
          className="cd-btn"
          style={{ height: 26 }}
          disabled={safePage >= totalPages}
          onClick={() => onPageChange(totalPages)}
        >
          末页
        </button>
      </div>
    </div>
  )
}
