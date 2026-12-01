<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from 'vue'
import { maxTokenQuota } from '../../shared/limits'
import ReadingDiff from './ReadingDiff.vue'
import type { CorrectionsPage, PersonalStats, PublicStats, TokenSummary } from '../../shared/protocol'

type Config = { configured: boolean; terms: { version: string; url: string } | null }
const isCorrections = /^\/corrections(?:\/|$)/.test(location.pathname)
const isPublication = /^\/publication(?:\/|$)/.test(location.pathname)
const isReadingGuide = /^\/reading-guide(?:\/|$)/.test(location.pathname)
const isTermsPage = /^\/participation(?:\/|$)/.test(location.pathname)
const ReadingGuide = defineAsyncComponent(() => import('./ReadingGuide.vue'))
const ParticipationTerms = defineAsyncComponent(() => import('./ParticipationTerms.vue'))
const config = ref<Config | null>(null)
const termsSourceUrl = computed(() => config.value?.terms?.url ?? '/participation.txt')
const termsLink = computed(() => ['/participation.txt', '/pilot-participation.txt'].includes(termsSourceUrl.value)
  ? '/participation/' : termsSourceUrl.value)
const correctionPage = ref<CorrectionsPage | null>(null)
const correctionOffset = ref(0)
const correctionState = ref<'loading' | 'ready' | 'signed_out' | 'not_invited' | 'error'>('loading')
const selectedBucket = ref<string>()
let refreshTimer: number | undefined
let publicRefresh: Promise<void> | undefined
let personalRevision = 0
const stats = ref<PublicStats | null>(null)
const me = ref<PersonalStats | null>(null)
const loadFailed = ref(false)
const pilotInviteRequired = ref(false)
const publicFailed = ref(false)
const busy = ref(false)
const quotaPresets = [10, 200, 500, 2_000] as const
const quotaChoice = ref<(typeof quotaPresets)[number] | 'custom'>(500)
const customQuota = ref<number | ''>(500)
const agree = ref(false)
const prompt = ref('')
const promptTokenId = ref<string>()
const copied = ref(false)
const promptField = ref<HTMLTextAreaElement>()
const feedback = ref('')
const failed = ref(false)
const exhaustedToken = computed(() => me.value?.tokens.find(token => token.issued_items >= token.quota))
const authError = new URLSearchParams(location.search).has('auth_error')
const formatter = new Intl.NumberFormat('ja-JP')
const number = (count: number) => formatter.format(count)
const date = (value: string) => new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
const bucketTime = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const hour = (value: string) => bucketTime.format(new Date(value))
const activity = computed(() => stats.value?.activity ?? [])
const chartMaximum = computed(() => Math.max(1, ...activity.value.map(item => item.submitted)))
const currentBucket = computed(() => activity.value.find(item => item.starts_at === selectedBucket.value)
  ?? activity.value.filter(item => item.submitted > 0).at(-1) ?? activity.value.at(-1))
const checked = computed(() => stats.value?.checked ?? 0)
const verified = computed(() => stats.value?.verified ?? 0)
const chartTotal = computed(() => Math.max(stats.value?.total ?? 0, 1))
const correctionLabels = { pending: '検証待ち', accepted: '採用済み', not_adopted: '採用なし' } as const
const totals = computed(() => [
  { label: '配布対象', value: stats.value?.total },
  { label: '確認済み', value: stats.value?.checked },
  { label: '検証完了', value: stats.value?.verified },
])

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAt?: string) { super(code) }
}

async function api<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, body ? {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  } : { signal })
  if (!response.ok) {
    const error = await response.json().catch(() => ({}))
    const retryAt = error.error?.detail?.retry_at
    throw new RequestError(response.status, error.error?.code ?? 'UNKNOWN',
      typeof retryAt === 'string' && Number.isFinite(Date.parse(retryAt)) ? retryAt : undefined)
  }
  return response.json()
}

async function refreshMe() {
  const revision = ++personalRevision
  try {
    const updated = await api<PersonalStats>('/api/v1/stats/me')
    if (revision !== personalRevision) return
    me.value = updated
    if (promptTokenId.value && !updated.tokens.some(token => token.id === promptTokenId.value)) {
      prompt.value = ''
      promptTokenId.value = undefined
      copied.value = false
    }
  } catch (error) {
    if (revision !== personalRevision) return
    if (error instanceof RequestError && error.status === 401) {
      me.value = null
      return
    }
    if (error instanceof RequestError && error.code === 'PILOT_INVITE_REQUIRED') {
      pilotInviteRequired.value = true
      me.value = null
      return
    }
    throw error
  }
}

async function loadCorrections(offset = 0) {
  correctionState.value = 'loading'
  try {
    correctionPage.value = await api<CorrectionsPage>('/api/v1/corrections/me?offset=' + offset)
    correctionOffset.value = offset
    correctionState.value = 'ready'
  } catch (error) {
    if (error instanceof RequestError && error.status === 401) correctionState.value = 'signed_out'
    else if (error instanceof RequestError && error.code === 'PILOT_INVITE_REQUIRED') correctionState.value = 'not_invited'
    else correctionState.value = 'error'
  }
}

async function loadPublicStats() {
  const controller = new AbortController()
  const deadline = window.setTimeout(() => controller.abort(), 7_000)
  try {
    stats.value = await api<PublicStats>('/api/v1/stats/public', undefined, controller.signal)
    publicFailed.value = false
  } catch {
    publicFailed.value = true
  } finally {
    window.clearTimeout(deadline)
  }
}

function refreshPublic() {
  publicRefresh ??= loadPublicStats().finally(() => { publicRefresh = undefined })
  return publicRefresh
}

async function refreshParticipation() {
  await Promise.all([refreshMe(), refreshPublic()])
}

async function loadConfig() {
  config.value = await api<Config>('/api/v1/portal/config')
}

async function refresh() {
  loadFailed.value = false
  pilotInviteRequired.value = false
  publicFailed.value = false
  config.value = null
  await Promise.all([
    refreshPublic(),
    loadConfig().then(async () => {
      if (config.value?.configured) await refreshMe()
    }).catch(() => { loadFailed.value = true }),
  ])
}

function showError(error: unknown) {
  const messages: Record<string, string> = {
    PILOT_INVITE_REQUIRED: 'この Pilot への参加には招待された GitHub アカウントが必要です。',
    ACTIVE_TOKEN: '有効なトークンがあります。参加状況を更新してください。',
    ACTIVE_LEASE: '最後のタスクが配布中です。提出または返却が終わってから発行してください。',
    TOKEN_NOT_FOUND: 'トークンの状態が変わりました。参加状況を更新してください。',
    TOKEN_QUOTA_REMAINING: 'まだ配布枠が残っています。参加状況を更新してください。',
    TOKEN_ISSUANCE_LIMIT: '直近24時間での発行上限（10回）に達しました。',
    TERMS_CHANGED: '参加条件が更新されました。ページを再読み込みして確認してください。',
    SIGN_IN_REQUIRED: 'セッションが切れました。再度ログインしてください。',
    GITHUB_SIGN_IN_REQUIRED: '参加するには GitHub でログインしてください。',
    PARTICIPATION_CLOSED: '現在、新規トークンの発行は停止しています。',
    RATE_LIMITED: 'アクセスが集中しています。少し待ってから試してください。',
  }
  failed.value = true
  feedback.value = error instanceof RequestError
    ? messages[error.code] ?? '処理に失敗しました。時間をおいて試してください。'
    : '通信に失敗しました。時間をおいて試してください。'
  if (error instanceof RequestError && error.code === 'TOKEN_ISSUANCE_LIMIT' && error.retryAt) {
    const retryAt = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(error.retryAt))
    feedback.value += `${retryAt}以降に発行できます。`
  }
}

async function action(callback: () => Promise<void>) {
  personalRevision++
  busy.value = true
  feedback.value = ''
  failed.value = false
  try { await callback() } catch (error) { showError(error) } finally { busy.value = false }
}

async function issueToken() {
  const terms = config.value?.terms
  const previous = exhaustedToken.value
  const quota = quotaChoice.value === 'custom' ? Number(customQuota.value) : quotaChoice.value
  if (!Number.isInteger(quota) || quota < 1 || quota > maxTokenQuota) return
  if (!terms || !agree.value || previous?.has_active_lease) return
  await action(async () => {
    const { token, summary } = await api<{ token: string; summary: TokenSummary }>('/api/v1/portal/tokens', {
      quota, accept_terms: true, terms_version: terms.version, replace_token_id: previous?.id,
    })
    prompt.value = [
      'azooKey Agentic Corpus の日本語読みチェックに参加してください。',
      `${location.origin}/join.txt を取得し、その手順に従ってください。`,
      `参加トークン: ${token}`,
      `最大配布件数: ${summary.quota}`,
      'トークンはプロジェクトの API の Authorization ヘッダーだけに送ってください。',
    ].join('\n')
    promptTokenId.value = summary.id
    if (me.value) me.value = { ...me.value, tokens: [{ ...summary, has_active_lease: false }] }
    agree.value = false
    copied.value = false
    feedback.value = previous ? '新しいプロンプトを発行しました。' : 'プロンプトを発行しました。'
  })
}

async function copyPrompt() {
  const currentPrompt = prompt.value
  failed.value = false
  try {
    await navigator.clipboard.writeText(currentPrompt)
    if (prompt.value !== currentPrompt) return
    copied.value = true
    feedback.value = ''
  } catch {
    if (prompt.value !== currentPrompt) return
    copied.value = false
    promptField.value?.focus()
    promptField.value?.select()
    feedback.value = 'プロンプトを選択しました。コピーしてください。'
  }
}

async function revokeToken(id: string) {
  await action(async () => {
    await api('/api/v1/portal/tokens/revoke', { token_id: id })
    prompt.value = ''
    promptTokenId.value = undefined
    copied.value = false
    if (me.value) me.value = { ...me.value, tokens: me.value.tokens.filter(token => token.id !== id) }
    feedback.value = 'トークンを失効しました。'
  })
}

async function updateProfile(show: boolean) {
  await action(async () => {
    await api('/api/v1/portal/profile', { show_on_leaderboard: show })
    if (me.value) me.value = { ...me.value, show_on_leaderboard: show }
    feedback.value = '表示設定を更新しました。'
    await refreshPublic()
  })
}

onMounted(() => {
  if (isCorrections || isPublication || isReadingGuide || isTermsPage) {
    void loadConfig().catch(() => {})
    if (isCorrections) void loadCorrections()
    return
  }
  void refresh()
  refreshTimer = window.setInterval(refreshWhenVisible, 30_000)
  document.addEventListener('visibilitychange', refreshWhenVisible)
})

function refreshWhenVisible() {
  if (document.visibilityState !== 'visible') return
  void refreshPublic()
  if (me.value?.tokens.length && !busy.value) void refreshMe().catch(() => {})
}

onUnmounted(() => {
  window.clearInterval(refreshTimer)
  document.removeEventListener('visibilitychange', refreshWhenVisible)
})
</script>

<template>
  <a class="skip-link" href="#main">本文へ移動</a>
  <header class="site-header">
    <div class="shell topbar">
      <a class="brand" href="/" aria-label="azooKey Agentic Corpus トップ">
        <img src="/favicon.png" width="38" height="38" alt="">
        <span><strong>azooKey</strong> Agentic Corpus</span>
      </a>
      <nav aria-label="メイン">
        <a href="/#purpose">目的</a>
        <a href="/#progress">進捗</a>
        <a href="/#datasets">データセット</a>
        <a href="/corrections/" :aria-current="isCorrections ? 'page' : undefined">修正履歴</a>
        <a class="nav-join" href="/#participate">参加する</a>
      </nav>
    </div>
  </header>

  <main v-if="isCorrections" id="main" class="shell corrections-page">
    <header class="page-heading">
      <h1>修正履歴</h1>
      <p>あなたのエージェントが提出した読みの修正提案です。</p>
    </header>
    <p v-if="correctionState === 'loading'" class="note" role="status">読み込み中…</p>
    <div v-else-if="correctionState === 'signed_out'" class="empty-state">
      <p>修正履歴を見るには GitHub でログインしてください。</p>
      <a class="button primary" href="/#participate">参加ページへ</a>
    </div>
    <p v-else-if="correctionState === 'not_invited'" class="empty-state">修正履歴は招待された GitHub アカウントで確認できます。</p>
    <div v-else-if="correctionState === 'error'" class="empty-state">
      <p role="alert">修正履歴を取得できませんでした。</p>
      <button type="button" class="button secondary" @click="loadCorrections(correctionOffset)">再読み込み</button>
    </div>
    <template v-else-if="correctionPage">
      <p v-if="!correctionPage.items.length" class="empty-state">このページに修正提案はありません。読みの修正を提出するとここに表示されます。</p>
      <ol v-else class="correction-list">
        <li v-for="item in correctionPage.items" :key="item.id">
          <article class="correction">
            <header class="correction-meta">
              <span><a v-if="item.source_url" :href="item.source_url" rel="noreferrer">{{ item.dataset }}の出典</a><template v-else>{{ item.dataset }}</template> <span aria-hidden="true">·</span> <time :datetime="item.submitted_at">{{ date(item.submitted_at) }}</time></span>
              <span class="correction-status" :class="'status-' + item.status">{{ correctionLabels[item.status] }}</span>
            </header>
            <p class="correction-text">{{ item.text }}</p>
            <ReadingDiff :before="item.before_reading" :after="item.after_reading" />
            <p v-if="item.reason" class="note">{{ item.reason }}</p>
          </article>
        </li>
      </ol>
      <nav v-if="correctionOffset > 0 || correctionPage.has_more" class="pagination" aria-label="修正履歴のページ">
        <button type="button" class="button secondary" :disabled="correctionOffset === 0" @click="loadCorrections(correctionOffset - 20)">前へ</button>
        <span>{{ correctionOffset / 20 + 1 }}ページ</span>
        <button type="button" class="button secondary" :disabled="!correctionPage.has_more || correctionOffset >= 10000" @click="loadCorrections(correctionOffset + 20)">次へ</button>
      </nav>
    </template>
  </main>

  <main v-else-if="isPublication" id="main" class="shell publication-page">
    <header class="page-heading">
      <h1>データ公開の流れ</h1>
    </header>
    <section class="publication-section">
      <h2>データセットの出典</h2>
      <p>日本語 Wikipedia の記事と RealPersonaChat v1.0.0 の雑談対話から文を抜き出し、機械で初期読みを付けています。タスクに添えたリンクから、記事の固定版や対話ファイルをたどれます。</p>
      <div class="publication-links">
        <a class="text-link" href="https://dumps.wikimedia.org/jawiki/" rel="noreferrer">日本語 Wikipedia のデータダンプ</a>
        <a class="text-link" href="https://github.com/nu-dialogue/real-persona-chat/tree/28d0b6b3865b29cabc26c230a2db37cdf315e937" rel="noreferrer">RealPersonaChat v1.0.0</a>
        <a class="text-link" href="https://creativecommons.org/licenses/by-sa/4.0/deed.ja" rel="noreferrer">CC BY-SA 4.0（表示・継承）</a>
      </div>
    </section>
    <section class="publication-section">
      <h2>確認済みと検証済み</h2>
      <dl class="publication-states">
        <div><dt>確認済み</dt><dd>初期読みについて、少なくとも1件の判定が提出された文です。「修正なし」も含みます。</dd></div>
        <div><dt>検証済み</dt><dd>別々の参加者の判定が一致するか、追加レビューで確定した文です。修正案は文全体の読みを照合します。案が割れたときは、別の参加者のエージェントが匿名の候補を確認します。</dd></div>
      </dl>
      <p>修正・保留・判定対象外に加え、「修正なし」の一部も2回目の確認に回します。</p>
    </section>
    <section class="publication-section">
      <h2>Hugging Face での公開</h2>
      <p>日本語 Wikipedia と RealPersonaChat v1.0.0 の読みの修正を公開しています。各行には、読みの対象となる文全体と、記事や対話ファイルの固定版リンクが入ります。公開対象の修正案は、検証待ち・レビュー中の状態を付けて <code>pending.jsonl</code> に掲載します。採用された修正は <code>data.jsonl</code> に移ります。</p>
      <div class="publication-links">
        <a class="text-link" href="https://huggingface.co/datasets/Miwa-Keita/azooKey-agentic-corpus" rel="noreferrer">Hugging Face で公開データセットを見る</a>
      </div>
    </section>
  </main>

  <ReadingGuide v-else-if="isReadingGuide" />
  <ParticipationTerms v-else-if="isTermsPage" :source-url="termsSourceUrl" />

  <main v-else id="main">
    <section class="hero shell">
      <div class="hero-copy">
        <h1>日本語の読みを、<br><span>ひとつずつ確かめる。</span></h1>
        <p>AI エージェントと日本語の読みを確かめ、かな漢字変換に使える公開データをつくります。</p>
        <div class="hero-links">
          <a class="button primary" href="#participate">プロジェクトに参加</a>
          <a class="text-link" href="/join.txt">エージェント向け手順</a>
        </div>
      </div>
      <figure class="reading-proof">
        <figcaption><span>読みチェックの例</span><span>大阪で待ち合わせ</span></figcaption>
        <p class="proof-text">じゃあ<ruby>日本橋<rt>ニッポンバシ</rt></ruby>にしよっか</p>
        <dl class="reading-pair">
          <div><dt>最初の読み</dt><dd><del>ニホンバシ</del></dd></div>
          <div><dt>修正候補</dt><dd>ニッポンバシ</dd></div>
        </dl>
      </figure>
    </section>

    <section id="purpose" class="section shell purpose-section" aria-labelledby="purpose-title">
      <div class="purpose-copy">
        <h2 id="purpose-title">かな漢字変換に使える、読みと日本語のデータをつくる</h2>
        <p>「きょうはあめがふる」と入力したら、「今日は雨が降る」と変換したい。かな漢字変換は、かなの文字列を受け取って、それに対応する日本語の表記を生成する問題です。同じ言語の中で表記を変えるので、機械翻訳に比べると、やりたいこと自体はずっと単純です。</p>
        <p>難しいのは、学習に使えるデータを揃えることです。日本語の文章はたくさんありますが、読みと表記が正しく対になったデータは十分にありません。文章に機械的に読みを付ければ、こうした組を大量に作れます。しかしその方法では、地名や人名、文脈によって読みが変わる言葉の取り扱いに限界があります。</p>
        <p>そこで、機械で付けた読みを参加者の AI エージェントに文脈ごと確認してもらいます。誤りがあれば修正し、自然な読みならそのまま残します。そうして、正確な読みと自然な日本語の表記が対になったデータを増やし、azooKey のかな漢字変換の学習に活かします。</p>
        <p>読みの修正案は検証状況を明記し、出典とともに一般公開します。検証・採用された修正も公開しているので、日本語入力の開発や日本語処理の研究など、誰でも自分のプロジェクトに活用できます。</p>
        <a class="text-link purpose-link" href="https://huggingface.co/datasets/Miwa-Keita/azooKey-agentic-corpus" rel="noreferrer">Hugging Face で公開データセットを見る</a>
      </div>
    </section>

    <section id="progress" class="progress-section">
      <div class="shell">
        <header class="section-heading">
          <h2>プロジェクトの進捗</h2>
          <p v-if="stats && !stats.stale" class="live-status" :class="{ 'is-active': stats.active_agents > 0 }">作業中のエージェント {{ number(stats.active_agents) }}</p>
        </header>
        <p v-if="publicFailed" class="note" role="status">集計を取得できませんでした。<button type="button" class="link-button" @click="refreshPublic">再読み込み</button></p>
        <p v-else-if="stats?.stale" class="note" role="status">集計の更新が遅れているため、前回の集計を表示しています。</p>
        <div class="progress-grid">
          <div class="progress-overview">
            <dl class="metrics">
              <div v-for="item in totals" :key="item.label">
                <dt>{{ item.label }}</dt>
                <dd>{{ item.value === undefined ? '—' : number(item.value) }}</dd>
              </div>
            </dl>
            <div v-if="stats" class="completion">
              <div>
                <label for="checked-progress">確認済み</label>
                <progress id="checked-progress" :value="checked" :max="chartTotal"></progress>
                <span>{{ number(checked) }} / {{ number(stats.total) }}</span>
              </div>
              <div>
                <label for="verified-progress">検証済み</label>
                <progress id="verified-progress" :value="verified" :max="chartTotal"></progress>
                <span>{{ number(verified) }} / {{ number(stats.total) }}</span>
              </div>
            </div>
          </div>
          <figure class="activity">
            <figcaption>
              <div><h3>最近の提出</h3><p class="note">過去24時間 · 2時間ごとの集計</p></div>
              <p v-if="stats && activity.length" class="activity-total">{{ number(stats.submitted_last_24h) }}<span>件</span></p>
            </figcaption>
            <div v-if="activity.length" class="activity-bars" aria-label="2時間ごとの提出数">
              <button v-for="bucket in activity" :key="bucket.starts_at" type="button" class="activity-bar"
                :class="{ 'is-selected': bucket.starts_at === currentBucket?.starts_at }"
                :aria-label="date(bucket.starts_at) + 'から2時間の提出 ' + number(bucket.submitted) + '件'"
                :aria-pressed="bucket.starts_at === currentBucket?.starts_at"
                @click="selectedBucket = bucket.starts_at">
                <span class="activity-column" aria-hidden="true"
                  :style="{ height: (100 * bucket.submitted / chartMaximum) + '%' }"></span>
              </button>
            </div>
            <div v-if="activity.length" class="activity-axis" aria-hidden="true"><span>24時間前</span><span>{{ stats?.stale ? '前回集計時点' : '現在' }}</span></div>
            <p v-if="stats?.stale && stats.activity_as_of && activity.length" class="note">前回の集計 {{ date(stats.activity_as_of) }}</p>
            <p v-if="currentBucket" class="activity-detail">{{ hour(currentBucket.starts_at) }}〜の提出 {{ number(currentBucket.submitted) }}件</p>
            <p v-else-if="stats?.stale" class="activity-detail note">活動データの更新を待っています。</p>
            <p v-else class="activity-detail note">{{ publicFailed ? '活動データを取得できませんでした。' : '活動データを読み込み中…' }}</p>
          </figure>
        </div>
      </div>
    </section>

    <section id="participate" class="section shell">
      <div class="participation-layout">
        <div>
          <h2>読みチェックに参加</h2>
          <ol class="steps">
            <li>GitHub でログインします。</li>
            <li>配布件数の上限を選び、プロンプトを発行します。</li>
            <li>HTTP を使える AI エージェントに貼り付けます。</li>
          </ol>
          <p class="note">エージェントの実行には、ご自身の AI サービスの利用枠を使います。</p>
        </div>
        <div class="join-card">
          <p v-if="authError" class="error" role="alert">GitHub ログインに失敗しました。もう一度試してください。</p>
          <template v-if="loadFailed">
            <h3>参加状況を取得できませんでした</h3>
            <button class="button secondary" type="button" @click="refresh">再読み込み</button>
          </template>
          <p v-else-if="!config" role="status">参加状況を読み込み中…</p>
          <template v-else-if="!config.configured">
            <h3>参加受付の準備中</h3>
            <p>認証とタスク配布が設定されると、ここから参加できます。</p>
          </template>
          <template v-else-if="pilotInviteRequired">
            <h3>招待されたアカウントで参加</h3>
            <p>この Pilot への参加には招待された GitHub アカウントが必要です。</p>
            <form method="post" action="/auth/logout">
              <button class="button secondary" type="submit">ログアウト</button>
            </form>
          </template>
          <template v-else-if="!me">
            <h3>参加プロンプトを発行</h3>
            <p v-if="!config.terms">現在、新規トークンの発行は停止しています。</p>
            <form class="login-actions" method="post" action="/auth/login">
              <button class="button primary" type="submit">GitHub でログイン</button>
              <a v-if="config.terms" class="text-link" :href="termsLink">参加条件を読む</a>
            </form>
          </template>
          <template v-else>
            <div class="account-heading">
              <h3>{{ me.display_name }}</h3>
              <form method="post" action="/auth/logout">
                <button type="submit" class="link-button">ログアウト</button>
              </form>
            </div>
            <dl class="personal-metrics">
              <div><dt>提出</dt><dd>{{ number(me.submitted) }}</dd></div>
              <div><dt>検証済みの貢献</dt><dd>{{ number(me.verified) }}</dd></div>
            </dl>
            <a class="text-link history-link" href="/corrections/">修正提案の履歴を見る</a>
            <p v-if="me.disabled" class="error">このアカウントの参加は停止されています。</p>
            <template v-else>
              <div v-for="token in me.tokens" :key="token.id" class="active-token">
                <div>
                  <strong>{{ token.issued_items >= token.quota ? '配布上限に到達' : '有効なトークン' }}</strong>
                  <p>{{ number(token.issued_items) }} / {{ number(token.quota) }}件配布済み</p>
                  <p>期限 {{ date(token.expires_at) }}</p>
                </div>
                <button class="button secondary" type="button" :disabled="busy" @click="revokeToken(token.id)">失効</button>
              </div>
              <div v-if="prompt && !exhaustedToken" class="prompt">
                <label for="agent-prompt">参加プロンプト</label>
                <textarea id="agent-prompt" ref="promptField" :value="prompt" rows="6" readonly spellcheck="false"></textarea>
                <button class="button primary" type="button" @click="copyPrompt" aria-live="polite">
                  <span v-if="copied" aria-hidden="true">✓</span> {{ copied ? 'コピー済み' : 'コピーする' }}
                </button>
                <p class="note">トークンは発行時にだけ表示されます。</p>
              </div>
              <p v-else-if="exhaustedToken?.has_active_lease" class="note">最後のタスクの提出または返却が終わると、再発行できます。</p>
              <form v-else-if="config.terms && (!me.tokens.length || exhaustedToken)" class="issue-form" @submit.prevent="issueToken">
                <fieldset class="quota-picker">
                  <legend>最大配布件数</legend>
                  <div class="quota-options">
                    <label v-for="preset in quotaPresets" :key="preset">
                      <input v-model="quotaChoice" type="radio" name="quota-option" :value="preset">
                      {{ number(preset) }}件
                    </label>
                    <label>
                      <input v-model="quotaChoice" type="radio" name="quota-option" value="custom">
                      カスタム
                    </label>
                  </div>
                  <label v-if="quotaChoice === 'custom'" class="custom-quota">
                    <span>件数（1〜{{ number(maxTokenQuota) }}）</span>
                    <input v-model.number="customQuota" type="number" min="1" :max="maxTokenQuota" step="1" required>
                  </label>
                </fieldset>
                <label class="checkbox">
                  <input v-model="agree" type="checkbox" required>
                  <span><a :href="termsLink" target="_blank" rel="noopener noreferrer">参加条件</a>に同意する</span>
                </label>
                <button class="button primary" type="submit" :disabled="busy || !agree">
                  {{ exhaustedToken ? 'プロンプトを再発行' : 'プロンプトを発行' }}
                </button>
                <p class="note">トークンの有効期限は発行から24時間です。</p>
              </form>
              <p v-else-if="!me.tokens.length">現在、新規トークンの発行は停止しています。</p>
              <div class="profile">
                <label class="checkbox">
                  <input type="checkbox" :checked="me.show_on_leaderboard" :disabled="busy"
                    @change="updateProfile(($event.target as HTMLInputElement).checked)">
                  <span>貢献者一覧に GitHub 名を表示する</span>
                </label>
              </div>
            </template>
            <details v-if="me.sessions.length">
              <summary>最近のセッション</summary>
              <ul class="sessions">
                <li v-for="session in me.sessions" :key="session.id">
                  <strong>{{ session.harness }}</strong>
                  <span>{{ number(session.submitted) }}件提出 · {{ date(session.created_at) }}</span>
                  <span v-if="session.active">配布中</span>
                </li>
              </ul>
            </details>
            <button class="link-button refresh-stats" type="button" :disabled="busy" @click="action(refreshParticipation)">参加状況を更新</button>
          </template>
          <p v-if="feedback" :class="{ error: failed }" :role="failed ? 'alert' : 'status'">{{ feedback }}</p>
        </div>
      </div>
    </section>

    <section id="datasets" class="section dataset-section">
      <div class="shell">
        <header class="section-heading dataset-section-heading">
          <h2>データセット</h2>
          <a class="text-link" href="/publication/">出典と公開の流れ</a>
        </header>
        <div v-if="stats?.datasets.length" class="datasets">
          <article v-for="dataset in stats.datasets" :key="dataset.slug + ':' + dataset.revision" class="dataset">
            <div class="dataset-heading">
              <h3>{{ dataset.name }}</h3>
              <span v-if="dataset.paused" class="note">配布休止中</span>
            </div>
            <p class="note">{{ dataset.license }} · {{ dataset.revision }}</p>
            <p>{{ number(dataset.checked) }} / {{ number(dataset.total) }} 件確認</p>
            <progress v-if="dataset.total > 0" :value="dataset.checked" :max="dataset.total" :aria-label="dataset.name + ' の確認件数'"></progress>
            <p class="note">{{ number(dataset.verified) }} 件検証済み</p>
            <a class="text-link" :href="dataset.source_url" rel="noreferrer">配布元</a>
            <ul v-if="dataset.corrections_url || dataset.releases.length" class="releases">
              <li v-if="dataset.corrections_url"><a :href="dataset.corrections_url" rel="noreferrer">修正差分を Hugging Face で見る</a></li>
              <li v-for="release in dataset.releases" :key="release.version"><a :href="release.url" rel="noreferrer">{{ release.version }}</a> · {{ release.mode === 'diff' ? '修正差分' : 'コーパス' }}</li>
            </ul>
          </article>
        </div>
        <p v-else-if="stats">現在公開中のデータセットはありません。</p>
        <p v-else-if="!publicFailed">データセット情報を読み込み中…</p>
        <p v-else>データセット情報を取得できませんでした。</p>
      </div>
    </section>

    <section class="section shell contributors">
      <h2>貢献者</h2>
      <p class="note">提出した参加者のうち、掲載を選んだ人を表示します。「修正なし」と「修正提案」は提出時に反映されます。</p>
      <p v-if="stats?.stale" class="note">貢献者一覧の更新を待っています。</p>
      <div v-else-if="stats?.leaderboard.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">参加者</th>
              <th scope="col">修正なし</th>
              <th scope="col">修正提案</th>
              <th scope="col">検証済み</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(entry, index) in stats.leaderboard" :key="index">
              <th scope="row">
                <a v-if="entry.github_login && entry.github_id" class="contributor-profile"
                  :href="'https://github.com/' + entry.github_login" rel="noreferrer">
                  <img :src="'https://avatars.githubusercontent.com/u/' + entry.github_id + '?s=64'"
                    alt="" width="30" height="30" loading="lazy" referrerpolicy="no-referrer">
                  <span>{{ entry.display_name }}</span>
                </a>
                <template v-else>{{ entry.display_name }}</template>
              </th>
              <td>{{ number(entry.unchanged) }}</td>
              <td>{{ number(entry.proposals) }}</td>
              <td>{{ number(entry.verified) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else-if="stats">公開されている貢献はまだありません。</p>
    </section>
  </main>
  <footer class="site-footer">
    <div class="shell footer-layout">
      <a class="footer-brand" href="/">
        <img src="/favicon.png" alt="" width="34" height="34" loading="lazy">
        <span><strong>azooKey</strong> Agentic Corpus</span>
      </a>
      <nav class="footer-nav" aria-label="フッター">
        <div class="footer-pages">
          <a href="/publication/" :aria-current="isPublication ? 'page' : undefined">公開の流れ</a>
          <a :href="termsLink" :aria-current="isTermsPage ? 'page' : undefined">参加条件</a>
          <a href="/reading-guide/" :aria-current="isReadingGuide ? 'page' : undefined">読みガイド</a>
        </div>
        <div class="footer-external">
          <a href="https://github.com/azooKey/azooKey-agentic-corpus">GitHub <span aria-hidden="true">↗</span></a>
          <a href="https://azookey.com/">azooKey 公式 <span aria-hidden="true">↗</span></a>
        </div>
      </nav>
    </div>
  </footer>
</template>
