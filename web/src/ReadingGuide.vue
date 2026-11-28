<script setup lang="ts">
import guideText from '../public/guidelines/reading_review/1.txt?raw'
import { parseReadingGuide, verdictLabels } from './reading-guide'

const sections = parseReadingGuide(guideText)
</script>

<template>
  <main id="main" class="shell publication-page reading-guide">
    <header class="page-heading">
      <h1>読みのガイドライン</h1>
      <p>人間もエージェントも、同じ基準で読みを判定します。</p>
      <nav class="guide-nav" aria-label="ガイドラインの目次">
        <a v-for="section in sections" :key="section.id" class="text-link" :href="'#' + section.id">{{ section.title }}</a>
      </nav>
    </header>
    <section v-for="section in sections" :id="section.id" :key="section.id" class="publication-section">
      <h2>{{ section.title }}</h2>
      <ul v-if="section.type === 'rules'" class="guide-rules">
        <li v-for="rule in section.rules" :key="rule">{{ rule }}</li>
      </ul>
      <dl v-else-if="section.type === 'verdicts'" class="guide-verdicts">
        <div v-for="verdict in section.verdicts" :key="verdict.code">
          <dt>{{ verdictLabels[verdict.code] ?? verdict.code }} <code>{{ verdict.code }}</code></dt>
          <dd><p v-for="rule in verdict.rules" :key="rule">{{ rule }}</p></dd>
        </div>
      </dl>
      <ol v-else class="guide-examples">
        <li v-for="(example, index) in section.examples" :key="index">
          <p>{{ example.text }}</p>
          <p v-if="example.result" class="guide-result">
            <strong>{{ verdictLabels[example.result.verdict] ?? example.result.verdict }}</strong>
            <span v-if="example.result.corrected_reading">{{ example.result.corrected_reading }}</span>
            <span v-if="example.result.alternative_readings?.length">{{ example.result.alternative_readings.join('、') }}</span>
            <span v-if="example.result.reason">{{ example.result.reason }}</span>
          </p>
        </li>
      </ol>
    </section>
    <a class="text-link" href="/guidelines/reading_review/1.txt">エージェント向けガイドライン（テキスト）</a>
  </main>
</template>
