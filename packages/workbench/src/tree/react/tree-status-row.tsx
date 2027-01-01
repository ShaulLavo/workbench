import { cx } from '../../ui/index'
import type { TreeStatusRow } from '../tree-model'

export interface FileTreeStatusRowProps {
  readonly row: TreeStatusRow
  readonly onRetry?: (dirPath: string) => void
}

export function FileTreeStatusRow({ row, onRetry }: FileTreeStatusRowProps) {
  return (
    <div
      data-wb-tree-status={row.type}
      className={cx('wb-tree-row wb-tree-row-status', row.type === 'error' && 'wb-tree-row-error')}
      style={{ paddingLeft: `calc(${row.depth} * var(--wb-tree-indent) + 1.5rem)` }}
      role={row.type === 'error' ? 'alert' : 'status'}
    >
      {row.type === 'loading' ? <span className='wb-tree-spinner' aria-hidden='true' /> : null}
      <span className='wb-tree-status-text'>{row.message}</span>
      {row.type === 'error' && row.retryable && onRetry ? (
        <button
          type='button'
          className='wb-tree-retry-btn'
          data-testid={`wb-tree-retry-${row.directory || 'root'}`}
          onClick={() => onRetry(row.directory)}
        >
          Retry
        </button>
      ) : null}
    </div>
  )
}
