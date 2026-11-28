// Git prefixes each hunk body line with its change type, even when the
// file content itself starts with "++" or "--".
export function annotateDiffWithLineNumbers(diff: string): string {
  let position: { oldLine: number; newLine: number } | undefined
  return diff
    .split('\n')
    .map((line) => {
      if (line.startsWith('@@')) {
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
        position = hunk ? { oldLine: Number(hunk[1]), newLine: Number(hunk[2]) } : undefined
      } else if (line.startsWith('diff ')) {
        position = undefined
      } else if (position) {
        switch (line[0]) {
          case '+':
            return `${line} [Line ${position.newLine++}]`
          case '-':
            return `${line} [Line ${position.oldLine++} removed]`
          case ' ':
            position.oldLine++
            position.newLine++
        }
      }
      return line
    })
    .join('\n')
}
