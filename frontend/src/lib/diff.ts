export type DiffLine = {
  kind: 'same' | 'changed' | 'added' | 'removed'
  oldText: string
  newText: string
}

function row(kind: DiffLine['kind'], oldText: string, newText: string): DiffLine {
  return { kind, oldText, newText }
}

export function diffLines(oldText: string, newText: string): DiffLine[] {
  const oldLines = String(oldText ?? '').split('\n')
  const newLines = String(newText ?? '').split('\n')
  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1
  let oldEnd = oldLines.length - 1
  let newEnd = newLines.length - 1
  while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1
    newEnd -= 1
  }

  const output: DiffLine[] = oldLines.slice(0, prefix).map((line) => row('same', line, line))
  const oldMiddle = oldLines.slice(prefix, oldEnd + 1)
  const newMiddle = newLines.slice(prefix, newEnd + 1)
  if ((oldMiddle.length + 1) * (newMiddle.length + 1) > 1_000_000) {
    oldMiddle.forEach((line) => output.push(row('removed', line, '')))
    newMiddle.forEach((line) => output.push(row('added', '', line)))
  } else {
    const dp = Array.from({ length: oldMiddle.length + 1 }, () => new Array<number>(newMiddle.length + 1).fill(0))
    for (let oldIndex = oldMiddle.length - 1; oldIndex >= 0; oldIndex -= 1) {
      for (let newIndex = newMiddle.length - 1; newIndex >= 0; newIndex -= 1) {
        dp[oldIndex][newIndex] = oldMiddle[oldIndex] === newMiddle[newIndex]
          ? dp[oldIndex + 1][newIndex + 1] + 1
          : Math.max(dp[oldIndex + 1][newIndex], dp[oldIndex][newIndex + 1])
      }
    }
    let oldIndex = 0
    let newIndex = 0
    let removed: string[] = []
    let added: string[] = []
    const flush = () => {
      const paired = Math.min(removed.length, added.length)
      for (let index = 0; index < paired; index += 1) output.push(row('changed', removed[index], added[index]))
      removed.slice(paired).forEach((line) => output.push(row('removed', line, '')))
      added.slice(paired).forEach((line) => output.push(row('added', '', line)))
      removed = []
      added = []
    }
    while (oldIndex < oldMiddle.length && newIndex < newMiddle.length) {
      if (oldMiddle[oldIndex] === newMiddle[newIndex]) {
        flush()
        output.push(row('same', oldMiddle[oldIndex], newMiddle[newIndex]))
        oldIndex += 1
        newIndex += 1
      } else if (dp[oldIndex + 1][newIndex] >= dp[oldIndex][newIndex + 1]) {
        removed.push(oldMiddle[oldIndex])
        oldIndex += 1
      } else {
        added.push(newMiddle[newIndex])
        newIndex += 1
      }
    }
    removed.push(...oldMiddle.slice(oldIndex))
    added.push(...newMiddle.slice(newIndex))
    flush()
  }
  for (let offset = 0; offset < oldLines.length - oldEnd - 1; offset += 1) {
    const oldLine = oldLines[oldEnd + 1 + offset]
    const newLine = newLines[newEnd + 1 + offset]
    output.push(row('same', oldLine, newLine))
  }
  return output
}
