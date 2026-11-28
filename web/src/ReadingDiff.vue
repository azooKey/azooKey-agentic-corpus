<script setup lang="ts">
import { computed } from 'vue'
import { diffArrays } from 'diff'

const props = defineProps<{ before: string; after: string }>()
const segmenter = new Intl.Segmenter('ja', { granularity: 'grapheme' })
const characters = (value: string) => Array.from(segmenter.segment(value), item => item.segment)

const readings = computed(() => {
  const changes = diffArrays(characters(props.before), characters(props.after))
    .map(change => ({ ...change, text: change.value.join('') }))
  return [
    { label: '元の読み', parts: changes.filter(change => !change.added)
      .map(change => ({ text: change.text, tag: change.removed ? 'del' : 'span' })) },
    { label: '提案された読み', parts: changes.filter(change => !change.removed)
      .map(change => ({ text: change.text, tag: change.added ? 'ins' : 'span' })) },
  ]
})
</script>

<template>
  <dl class="reading-diff">
    <div v-for="reading in readings" :key="reading.label">
      <dt>{{ reading.label }}</dt>
      <dd><component v-for="(part, index) in reading.parts" :key="index" :is="part.tag">{{ part.text }}</component></dd>
    </div>
  </dl>
</template>
