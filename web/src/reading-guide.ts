type Verdict = { code: string; rules: string[] }
type Example = {
  text: string
  result?: { verdict: string; corrected_reading?: string; alternative_readings?: string[]; reason?: string }
}
type GuideSection = { id: string; title: string } & (
  | { type: 'rules'; rules: string[] }
  | { type: 'verdicts'; verdicts: Verdict[] }
  | { type: 'examples'; examples: Example[] }
)

export const verdictLabels: Readonly<Record<string, string>> = {
  correct: '修正なし', incorrect: '要修正', ambiguous: '保留', invalid: '判定対象外',
}

const sectionIds: Readonly<Record<string, string>> = {
  入力: 'input', 読みの裏取り: 'sources', 判定: 'verdicts', 入力表記: 'notation', 例: 'examples',
}

export function parseReadingGuide(text: string): GuideSection[] {
  const [, ...blocks] = text.trim().split(/\r?\n(?=\S)/)
  return blocks.map((block, index) => {
    const [title, ...lines] = block.trimEnd().split(/\r?\n/)
    const id = sectionIds[title] ?? `section-${index + 1}`
    if (title === '判定') {
      const verdicts: Verdict[] = []
      for (const line of lines.filter(line => line.trim())) {
        const entry = line.match(/^ {2}(\w+) +(.+)$/)
        if (entry) verdicts.push({ code: entry[1], rules: [entry[2]] })
        else verdicts.at(-1)?.rules.push(line.trim())
      }
      return { id, title, type: 'verdicts', verdicts }
    }
    if (title === '例') {
      const examples = lines.join('\n').trim().split(/\n\s*\n/).map(block => {
        const parts = block.split('\n').map(line => line.trim())
        const last = parts.at(-1)
        if (last?.startsWith('{')) {
          const result: Example['result'] = JSON.parse(last)
          return { text: parts.slice(0, -1).join(''), result }
        }
        return { text: parts.join('') }
      })
      return { id, title, type: 'examples', examples }
    }
    return { id, title, type: 'rules', rules: lines.map(line => line.trim()).filter(Boolean) }
  })
}
