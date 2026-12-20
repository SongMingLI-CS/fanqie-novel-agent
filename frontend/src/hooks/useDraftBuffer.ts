import { useState } from 'react'

type DraftBuffer<T> = {
  value: T
  baseValue: T
  dirty: boolean
  conflict: boolean
  setValue: (value: T) => void
  reset: () => void
  revision: string
  markDirty: () => void
  acknowledge: (accepted: T, savedRevision: string) => void
}

type DraftState<T> = {
  value: T
  remoteValue: T
  baseValue: T
  revision: string
  dirty: boolean
  conflict: boolean
  observedRevision: string
  incomplete?: boolean
  restoredDraft?: RestoredDraft<T>
}

export type RestoredDraft<T> = { value: T; revision: string; baseValue?: T }

function sameValue<T>(left: T, right: T): boolean {
  if (Object.is(left, right)) return true
  try { return JSON.stringify(left) === JSON.stringify(right) } catch { return false }
}

export function useDraftBuffer<T>(
  remoteValue: T,
  revision: string,
  restoredDraft?: RestoredDraft<T>,
  discardRestoredDraft?: (draft: RestoredDraft<T>, latestRemoteValue: T) => boolean,
): DraftBuffer<T> {
  const [state, setState] = useState<DraftState<T>>({
    value: restoredDraft?.value ?? remoteValue,
    remoteValue,
    baseValue: restoredDraft?.baseValue ?? remoteValue,
    revision: restoredDraft?.revision ?? revision,
    observedRevision: restoredDraft?.revision ?? revision,
    dirty: restoredDraft ? !sameValue(restoredDraft.value, restoredDraft.baseValue ?? remoteValue) : false,
    conflict: false,
    restoredDraft,
  })

  if (state.observedRevision !== revision) {
    setState((current) => {
      if (current.observedRevision === revision) return current
      if (current.revision === revision) return { ...current, observedRevision: revision }
      if (current.dirty) {
        if (current.restoredDraft && discardRestoredDraft?.(current.restoredDraft, remoteValue)) {
          return { value: remoteValue, remoteValue, baseValue: remoteValue, revision, observedRevision: revision, dirty: false, conflict: false }
        }
        return { ...current, remoteValue, revision, observedRevision: revision, conflict: true }
      }
      return { value: remoteValue, remoteValue, baseValue: remoteValue, revision, observedRevision: revision, dirty: false, conflict: false }
    })
  }

  const setValue = (value: T) => {
    setState((current) => {
      const matchesRemote = sameValue(value, current.remoteValue)
      return {
        ...current,
        value,
        baseValue: matchesRemote ? current.remoteValue : current.baseValue,
        dirty: !matchesRemote,
        incomplete: false,
        conflict: matchesRemote ? false : current.conflict,
        restoredDraft: undefined,
      }
    })
  }

  const reset = () => {
    setState((current) => ({
      value: current.remoteValue,
      remoteValue: current.remoteValue,
      baseValue: current.remoteValue,
      revision: current.revision,
      observedRevision: current.observedRevision,
      dirty: false,
      conflict: false,
      restoredDraft: undefined,
    }))
  }

  // Bind the receipt to the revision and value captured when saving started.
  // The parent can still be showing the old props until its next poll.
  const acknowledge = (accepted: T, savedRevision: string) => {
    setState((current) => {
      if (current.revision !== state.revision && current.revision !== savedRevision) return current
      const value = sameValue(current.value, state.value) ? accepted : current.value
      return {
        ...current, value, revision: savedRevision, remoteValue: accepted, baseValue: accepted,
        dirty: Boolean(current.incomplete) || !sameValue(value, accepted), conflict: false, restoredDraft: undefined,
      }
    })
  }
  const markDirty = () => setState((current) => ({ ...current, dirty: true, incomplete: true }))
  return {
    value: state.value, baseValue: state.baseValue, revision: state.revision,
    dirty: state.dirty, conflict: state.conflict, setValue, reset, acknowledge, markDirty,
  }
}
