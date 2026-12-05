import { createReadStream } from 'node:fs'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { normalizeSample } from '../sample'

const input = createReadStream(process.argv[2], 'utf8')
for await (const line of createInterface({ input, crlfDelay: Infinity })) {
  if (!line.trim()) continue
  const sample = normalizeSample(JSON.parse(line))
  if (!process.stdout.write(JSON.stringify(sample) + '\n')) await once(process.stdout, 'drain')
}
