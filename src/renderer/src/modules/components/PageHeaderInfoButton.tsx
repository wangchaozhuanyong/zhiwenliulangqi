// 页面标题栏右侧紧凑说明按钮：将原独立成行的长副标题收纳到点击弹层中，保持页头单行清爽
import { useState } from 'react'
import { Popover } from 'antd'

interface PageHeaderInfoButtonProps {
  /** 弹层标题（默认「功能说明」） */
  title?: string
  /** 原副标题完整说明内容 */
  description: string
  /** 按钮文案（默认「说明」） */
  label?: string
}

export default function PageHeaderInfoButton({
  title = '功能说明',
  description,
  label = '说明'
}: PageHeaderInfoButtonProps): React.JSX.Element {
  const [open, setOpen] = useState(false)

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomLeft"
      color="var(--cd-bg-surface)"
      classNames={{ container: 'cd-info-popover-card' }}
      getPopupContainer={(trigger) =>
        (trigger.closest('.cd-root') as HTMLElement | null) ?? document.body
      }
      title={<span className="cd-info-popover-title">{title}</span>}
      content={<div className="cd-info-popover-body">{description}</div>}
    >
      <button
        type="button"
        className={`cd-info-trigger ${open ? 'active' : ''}`}
        aria-expanded={open}
        aria-label={`查看${title}`}
        title={`点击查看${title}`}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          style={{ flexShrink: 0 }}
        >
          <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M8 7.2V11.2M8 4.8V5.1"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
        <span>{label}</span>
      </button>
    </Popover>
  )
}
