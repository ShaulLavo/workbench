import { defaultRangeExtractor, useVirtualizer, type VirtualItem } from '@tanstack/react-virtual'
import {
  DEFAULT_WORKBENCH_ROW_HEIGHT,
  observeWorkbenchTheme,
  readWorkbenchRowHeight,
} from '../../tokens/theme'
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type Key,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react'
import { cx } from '../utils/cx'

export interface VirtualListItem {
  readonly key: string | number | bigint
  readonly index: number
  readonly start: number
  readonly end: number
  readonly size: number
  readonly lane: number
}

export type VirtualListMeasurement = VirtualListItem

export interface VirtualListScrollToOptions {
  readonly align?: 'start' | 'center' | 'end' | 'auto'
  readonly behavior?: 'auto' | 'instant' | 'smooth'
}

export interface VirtualListHandle {
  scrollToIndex(index: number, options?: VirtualListScrollToOptions): void
  scrollToOffset(toOffset: number, options?: VirtualListScrollToOptions): void
  measure(): void
  getTotalSize(): number
  getVirtualItems(): readonly VirtualListItem[]
}

export type VirtualListLayoutMode = 'absolute' | 'flow'

export interface VirtualListProps<T> extends Omit<
  ComponentPropsWithoutRef<'div'>,
  'children' | 'ref'
> {
  readonly ref?: Ref<VirtualListHandle>
  readonly items: readonly T[]
  readonly getKey: (item: T, index: number) => Key
  readonly renderRow: (item: T, index: number) => ReactNode
  readonly activeIndex?: number
  readonly overscan?: number
  readonly estimateSize?: (item: T, index: number, rowHeight: number) => number
  readonly measureItems?: boolean
  /** Positioning mode. `flow` keeps normal document flow (Plan 181); `absolute` positions rows with transforms. */
  readonly layout?: VirtualListLayoutMode
  /**
   * Enables `@tanstack/react-virtual` direct DOM updates on `layout="absolute"` to skip React
   * re-renders during scroll-only ticks. Defaults to `true` for measured absolute lists
   * (`measureItems: true`) where A/B scroll measurements cut React commits and render time;
   * always forced `false` for `layout="flow"` (Plan 181).
   */
  readonly directDomUpdates?: boolean
  readonly initialRect?: { readonly width: number; readonly height: number }
  readonly initialMeasurementsCache?: readonly VirtualListMeasurement[]
  readonly initialOffset?: number
  readonly paddingStart?: number
  readonly paddingEnd?: number
  readonly scrollMargin?: number
  readonly scrollPaddingStart?: number
  readonly anchorTo?: 'start' | 'end'
  readonly scrollEndThreshold?: number
  readonly scrollRef?: RefObject<HTMLDivElement | null>
  readonly contentClassName?: string
  readonly onItemsRendered?: (range: {
    readonly startIndex: number
    readonly endIndex: number
  }) => void
}

function makeKeyReader<T>(items: readonly T[], getKey: (item: T, index: number) => Key) {
  return (index: number): Key => {
    const item = items[index]
    return item === undefined ? index : getKey(item, index)
  }
}

function toMutableMeasurements(
  cache: readonly VirtualListMeasurement[] | undefined,
): VirtualItem[] | undefined {
  if (!cache) return undefined
  return cache.map((item) => ({
    key: item.key,
    index: item.index,
    start: item.start,
    end: item.end,
    size: item.size,
    lane: item.lane,
  }))
}

/**
 * Windowed list built on `@tanstack/react-virtual` supporting both `absolute` and `flow` layouts,
 * parked `activeIndex`, `--wb-tree-row-height` density tracking, and optional direct DOM updates
 * strictly scoped to `layout="absolute"`.
 */
export function VirtualList<T>({
  ref,
  items,
  getKey,
  renderRow,
  activeIndex,
  overscan = 10,
  estimateSize,
  measureItems = false,
  layout = 'absolute',
  directDomUpdates,
  initialRect,
  initialMeasurementsCache,
  initialOffset,
  paddingStart = 0,
  paddingEnd = 0,
  scrollMargin = 0,
  scrollPaddingStart = 0,
  anchorTo,
  scrollEndThreshold,
  scrollRef,
  className,
  contentClassName,
  onItemsRendered,
  ...props
}: VirtualListProps<T>) {
  // TanStack's mutable virtualizer must be read on every render without memoized snapshot staleness.
  'use no memo'

  const internalRef = useRef<HTMLDivElement | null>(null)
  const scrollerRef = scrollRef ?? internalRef
  const innerRef = useRef<HTMLDivElement | null>(null)
  const [rowHeight, setRowHeight] = useState(DEFAULT_WORKBENCH_ROW_HEIGHT)

  // Plan 181 hard constraint: directDomUpdates is strictly disabled for flow layout.
  // A/B measurements (benchmarks/virtual-direct-dom-ab.json) showed commit/render wins on measured absolute lists.
  const effectiveDirectDom = layout === 'absolute' && (directDomUpdates ?? measureItems)
  const modeKey = `${layout}:${effectiveDirectDom ? 'direct' : 'react'}:${measureItems ? 'measured' : 'fixed'}`

  // oxlint-disable-next-line react/exhaustive-deps -- keep key identity bound to items so virtual-core retains cached measurements
  const getItemKey = useMemo(() => makeKeyReader(items, getKey), [items])
  const initialCache = useMemo(
    () => toMutableMeasurements(initialMeasurementsCache),
    [initialMeasurementsCache],
  )

  const readEstimatedSize = (index: number): number => {
    const item = items[index]
    return item === undefined ? rowHeight : (estimateSize?.(item, index, rowHeight) ?? rowHeight)
  }

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: items.length,
    getScrollElement: () => scrollerRef.current,
    estimateSize: readEstimatedSize,
    // For fixed-height directDomUpdates lists, register nodes in elementsCache without getBoundingClientRect reads.
    measureElement:
      effectiveDirectDom && !measureItems
        ? (node) => readEstimatedSize(Number(node.getAttribute('data-index')))
        : undefined,
    getItemKey,
    overscan,
    directDomUpdates: effectiveDirectDom,
    directDomUpdatesMode: 'transform',
    initialRect,
    initialMeasurementsCache: initialCache,
    initialOffset,
    paddingStart,
    paddingEnd,
    scrollMargin,
    scrollPaddingStart,
    anchorTo,
    scrollEndThreshold,
    rangeExtractor: (range) => {
      const indices = defaultRangeExtractor(range)
      if (
        activeIndex === undefined ||
        activeIndex < 0 ||
        activeIndex >= items.length ||
        indices.includes(activeIndex)
      ) {
        return indices
      }
      // The concatenated array is private to this range calculation.
      const activeRange = indices.concat([activeIndex])
      activeRange.sort((a, b) => a - b)
      return activeRange
    },
  })

  const rows = virtualizer.getVirtualItems()
  const startIndex = rows[0]?.index ?? -1
  const endIndex = rows.at(-1)?.index ?? -1

  useImperativeHandle(
    ref,
    () => ({
      scrollToIndex: (index, options) => virtualizer.scrollToIndex(index, options),
      scrollToOffset: (toOffset, options) => virtualizer.scrollToOffset(toOffset, options),
      measure: () => virtualizer.measure(),
      getTotalSize: () => virtualizer.getTotalSize(),
      getVirtualItems: () => virtualizer.getVirtualItems(),
    }),
    [virtualizer],
  )

  const attachInner = useCallback(
    (node: HTMLDivElement | null) => {
      innerRef.current = node
      virtualizer.containerRef(effectiveDirectDom ? node : null)
    },
    [effectiveDirectDom, virtualizer],
  )

  useEffect(() => {
    const node = scrollerRef.current
    if (!node) return
    const sync = (): void => setRowHeight(readWorkbenchRowHeight(node))
    sync()
    return observeWorkbenchTheme(node, sync)
  }, [scrollerRef])

  useLayoutEffect(() => {
    const node = innerRef.current
    if (!node) return
    if (layout === 'flow') {
      node.style.height = ''
    }
    // React runs ref cleanup before detaching row nodes; sweep once committed so every unmounted row is unobserved.
    virtualizer.measureElement(null)
    virtualizer.containerRef(effectiveDirectDom ? node : null)
  }, [layout, effectiveDirectDom, measureItems, virtualizer])

  useLayoutEffect(() => {
    virtualizer.measure()
  }, [rowHeight, layout, measureItems, virtualizer])

  useLayoutEffect(() => {
    if (activeIndex === undefined || activeIndex < 0 || activeIndex >= items.length) return
    virtualizer.scrollToIndex(activeIndex, { align: 'auto' })
  }, [activeIndex, items.length, virtualizer])

  useLayoutEffect(() => {
    onItemsRendered?.({ startIndex, endIndex })
  }, [startIndex, endIndex, onItemsRendered])

  let containerStyle: CSSProperties | undefined
  if (layout === 'flow') {
    const firstStart = rows[0]?.start ?? scrollMargin
    const lastEnd = rows.at(-1)?.end ?? scrollMargin
    containerStyle = {
      paddingTop: Math.max(0, firstStart - scrollMargin),
      paddingBottom: Math.max(0, virtualizer.getTotalSize() - (lastEnd - scrollMargin)),
    }
  } else if (!effectiveDirectDom) {
    containerStyle = { height: `${virtualizer.getTotalSize()}px` }
  }

  return (
    <div
      {...props}
      ref={scrollerRef}
      data-wb-virtual-list=''
      data-layout={layout}
      className={cx('wb-virtual-list', className)}
    >
      <div
        ref={attachInner}
        className={cx('wb-virtual-list-inner', contentClassName)}
        style={containerStyle}
      >
        {rows.map((row, rowPosition) => {
          const item = items[row.index]
          if (item === undefined) return null
          let rowStyle: CSSProperties | undefined
          if (layout === 'flow') {
            const prevEnd = rows[rowPosition - 1]?.end ?? row.start
            const marginTop = row.start - prevEnd
            rowStyle = measureItems ? { marginTop } : { marginTop, height: `${row.size}px` }
          } else if (!effectiveDirectDom) {
            rowStyle = { transform: `translateY(${row.start - scrollMargin}px)` }
          }
          const rowRef = effectiveDirectDom || measureItems ? virtualizer.measureElement : undefined
          return (
            <div
              key={`${modeKey}:${row.key}`}
              data-index={row.index}
              data-layout={layout}
              ref={rowRef}
              className='wb-virtual-list-row'
              style={rowStyle}
            >
              {renderRow(item, row.index)}
            </div>
          )
        })}
      </div>
    </div>
  )
}
