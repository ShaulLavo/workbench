import { InlineRenameInput } from '../../ui/index'
import { entryNameProblemMessage, validateEntryName } from '../paths'
import type { TreeDraftField } from './use-draft-field'

export function TreeNameInput({
  field,
  siblingNames,
  currentName,
  ariaLabel,
  onCommit,
  onCancel,
}: {
  readonly field: TreeDraftField
  readonly siblingNames: ReadonlySet<string>
  readonly currentName?: string
  readonly ariaLabel: string
  readonly onCommit: (value: string) => void
  readonly onCancel: () => void
}) {
  const { text, id, inputRef, onChange } = field
  const problem = validateEntryName(text, siblingNames, currentName)
  const validationMessage = !currentName && !text ? undefined : entryNameProblemMessage(problem)

  return (
    <InlineRenameInput
      key={id}
      ref={inputRef}
      autoFocus={false}
      aria-label={ariaLabel}
      value={text}
      initialSelection={[text.length, text.length]}
      validationMessage={validationMessage}
      data-testid='wb-tree-inline-input'
      onValueChange={onChange}
      onCommit={(value) => {
        const trimmed = value.trim()
        if (!trimmed || validateEntryName(trimmed, siblingNames, currentName)) {
          onCancel()
          return
        }
        onCommit(trimmed)
      }}
      onCancel={onCancel}
    />
  )
}
