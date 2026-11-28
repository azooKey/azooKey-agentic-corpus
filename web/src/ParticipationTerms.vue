<script setup lang="ts">
import { computed } from 'vue'
import publicTerms from '../public/participation.txt?raw'
import pilotTerms from '../public/pilot-participation.txt?raw'

const props = defineProps<{ sourceUrl: string }>()
const termsByUrl = new Map([
  ['/participation.txt', publicTerms],
  ['/pilot-participation.txt', pilotTerms],
])
const urlLine = /^https:\/\/[^\s]+$/

const paragraphs = computed(() => {
  const text = termsByUrl.get(props.sourceUrl)
  if (!text) return []
  return text.trim().split(/\r?\n[ \t]*\r?\n/).slice(1).map(block => {
    const lines = block.split(/\r?\n/).map(line => line.trim())
    return { text: lines.filter(line => !urlLine.test(line)).join(''), links: lines.filter(line => urlLine.test(line)) }
  })
})
</script>

<template>
  <main id="main" class="shell publication-page">
    <header class="page-heading">
      <h1>参加条件</h1>
    </header>
    <div v-if="paragraphs.length" class="terms-content">
      <div v-for="(paragraph, index) in paragraphs" :key="index" class="terms-paragraph">
        <p>{{ paragraph.text }}</p>
        <a v-for="link in paragraph.links" :key="link" class="text-link" :href="link" rel="noreferrer">{{ link }}</a>
      </div>
      <a class="text-link" :href="sourceUrl">テキスト版を読む</a>
    </div>
    <a v-else class="text-link" :href="sourceUrl">現在の参加条件を読む</a>
  </main>
</template>
