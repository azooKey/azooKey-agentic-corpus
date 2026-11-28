<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { PersonalStats, PublicStats, TokenSummary } from '../../shared/protocol'

type Config = { configured: boolean; terms: { version: string; url: string } | null }
const config = ref<Config | null>(null)
const stats = ref<PublicStats | null>(null)
const me = ref<PersonalStats | null>(null)
const loadFailed = ref(false)
const pilotInviteRequired = ref(false)
const publicFailed = ref(false)
const busy = ref(false)
const quota = ref(200)
const agree = ref(false)
const prompt = ref('')
const promptField = ref<HTMLTextAreaElement>()
const feedback = ref('')
const failed = ref(false)
const authError = new URLSearchParams(location.search).has('auth_error')
const formatter = new Intl.NumberFormat('ja-JP')
const number = (count: number) => formatter.format(count)
const date = (value: string) => new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
const totals = computed(() => [
  { label: '配布対象', value: stats.value?.total },
  { label: '確認済み', value: stats.value?.checked },
  { label: '検証完了', value: stats.value?.verified },
  { label: '承認済みの修正', value: stats.value?.corrections },
])

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(path, body ? {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  } : undefined)
  if (!response.ok) {
    const error = await response.json().catch(() => ({}))
    throw new RequestError(response.status, error.error?.code ?? 'UNKNOWN')
  }
  return response.json()
}

async function refreshMe() {
  try {
    me.value = await api<PersonalStats>('/api/v1/stats/me')
  } catch (error) {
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

async function refresh() {
  loadFailed.value = false
  pilotInviteRequired.value = false
  publicFailed.value = false
  config.value = null
  await Promise.all([
    api<PublicStats>('/api/v1/stats/public').then(value => { stats.value = value })
      .catch(() => { publicFailed.value = true }),
    api<Config>('/api/v1/portal/config').then(async value => {
      config.value = value
      if (value.configured) await refreshMe()
    }).catch(() => { loadFailed.value = true }),
  ])
}

function showError(error: unknown) {
  const messages: Record<string, string> = {
    PILOT_INVITE_REQUIRED: 'この Pilot への参加には招待された GitHub アカウントが必要です。',
    ACTIVE_TOKEN: '有効なトークンがあります。失効させてから発行してください。',
    TOKEN_ISSUANCE_LIMIT: '1日の発行上限に達しました。時間をおいて試してください。',
    TERMS_CHANGED: '参加条件が更新されました。ページを再読み込みして確認してください。',
    SIGN_IN_REQUIRED: 'セッションが切れました。再度ログインしてください。',
    PARTICIPATION_CLOSED: '現在、新規トークンの発行は停止しています。',
    RATE_LIMITED: 'アクセスが集中しています。少し待ってから試してください。',
  }
  failed.value = true
  feedback.value = error instanceof RequestError
    ? messages[error.code] ?? '処理に失敗しました。時間をおいて試してください。'
    : '通信に失敗しました。時間をおいて試してください。'
}

async function action(callback: () => Promise<void>) {
  busy.value = true
  feedback.value = ''
  failed.value = false
  try { await callback() } catch (error) { showError(error) } finally { busy.value = false }
}

async function issueToken() {
  const terms = config.value?.terms
  if (!terms || !agree.value) return
  await action(async () => {
    const { token, summary } = await api<{ token: string; summary: TokenSummary }>('/api/v1/portal/tokens', {
      quota: quota.value, accept_terms: true, terms_version: terms.version,
    })
    prompt.value = [
      'azooKey Agentic Corpus の日本語読みチェックに参加してください。',
      `${location.origin}/join.txt を取得し、その手順に従ってください。`,
      `参加トークン: ${token}`,
      `最大配布件数: ${summary.quota}`,
      'トークンはプロジェクトの API の Authorization ヘッダーだけに送ってください。',
    ].join('\n')
    if (me.value) me.value = { ...me.value, tokens: [summary] }
    feedback.value = 'プロンプトを発行しました。'
  })
}

async function copyPrompt() {
  failed.value = false
  try {
    await navigator.clipboard.writeText(prompt.value)
    feedback.value = 'プロンプトをコピーしました。'
  } catch {
    promptField.value?.focus()
    promptField.value?.select()
    feedback.value = 'プロンプトを選択しました。コピーしてください。'
  }
}

async function revokeToken(id: string) {
  await action(async () => {
    await api('/api/v1/portal/tokens/revoke', { token_id: id })
    prompt.value = ''
    if (me.value) me.value = { ...me.value, tokens: me.value.tokens.filter(token => token.id !== id) }
    feedback.value = 'トークンを失効しました。'
  })
}

async function updateProfile(show: boolean) {
  await action(async () => {
    await api('/api/v1/portal/profile', { show_on_leaderboard: show })
    if (me.value) me.value = { ...me.value, show_on_leaderboard: show }
    feedback.value = '表示設定を更新しました。'
  })
}

onMounted(refresh)
</script>

<template>
  <header class="site-header">
    <div class="shell topbar">
      <a class="brand" href="#" aria-label="azooKey Agentic Corpus トップ">
        <span class="brand-mark" aria-hidden="true">あ</span>
        <span>azooKey <span class="brand-detail">Agentic Corpus</span></span>
      </a>
      <nav aria-label="サイト内">
        <a href="#progress">進捗</a>
        <a href="#datasets">データセット</a>
        <a class="nav-join" href="#participate">参加する</a>
      </nav>
    </div>
  </header>

  <main id="main">
    <section class="hero shell">
      <div>
        <h1>日本語の読みを、<br>AIエージェントと<br>ひとつずつ確かめる。</h1>
        <p>AIエージェントに会話文の読みを確認してもらい、検証したデータを azooKey のかな漢字変換と、公開コーパスに役立てます。</p>
        <div class="hero-links">
          <a class="button primary" href="#participate">日本語の読みチェックに参加</a>
          <a class="text-link" href="/join.txt">エージェント向け手順</a>
        </div>
      </div>
      <figure class="example">
        <figcaption>読みチェックの例</figcaption>
        <p class="example-context">会話の場所は大阪</p>
        <p class="sentence">じゃあ<span>日本橋</span>にしよっか</p>
        <dl>
          <div><dt>推定された読み</dt><dd>ニホンバシ</dd></div>
          <div><dt>修正候補</dt><dd class="reading-correction">ニッポンバシ</dd></div>
        </dl>
      </figure>
    </section>

    <section id="progress" class="section tinted">
      <div class="shell">
        <h2>プロジェクトの進捗</h2>
        <p v-if="publicFailed" class="note">集計を取得できませんでした。<button type="button" class="link-button" @click="refresh">再読み込み</button></p>
        <dl class="metrics">
          <div v-for="item in totals" :key="item.label">
            <dt>{{ item.label }}</dt>
            <dd>{{ item.value === undefined ? '—' : number(item.value) }}</dd>
          </div>
        </dl>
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
        <div class="card join-card">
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
            <form method="post" action="/auth/login">
              <button class="button primary" type="submit">GitHub でログイン</button>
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
            <p v-if="me.disabled" class="error">このアカウントの参加は停止されています。</p>
            <template v-else>
              <div v-for="token in me.tokens" :key="token.id" class="active-token">
                <div>
                  <strong>有効なトークン</strong>
                  <p>{{ number(token.issued_items) }} / {{ number(token.quota) }}件配布済み</p>
                  <p>期限 {{ date(token.expires_at) }}</p>
                </div>
                <button class="button secondary" type="button" :disabled="busy" @click="revokeToken(token.id)">失効</button>
              </div>
              <div v-if="prompt" class="prompt">
                <label for="agent-prompt">参加プロンプト</label>
                <textarea id="agent-prompt" ref="promptField" :value="prompt" rows="6" readonly spellcheck="false"></textarea>
                <button class="button primary" type="button" @click="copyPrompt">コピーする</button>
                <p class="note">トークンは発行時にだけ表示されます。</p>
              </div>
              <form v-else-if="!me.tokens.length && config.terms" class="issue-form" @submit.prevent="issueToken">
                <label for="quota">最大配布件数</label>
                <input id="quota" v-model.number="quota" type="number" min="1" max="1000" required>
                <label class="checkbox">
                  <input v-model="agree" type="checkbox" required>
                  <span><a :href="config.terms.url" target="_blank" rel="noopener noreferrer">参加条件</a>に同意する</span>
                </label>
                <button class="button primary" type="submit" :disabled="busy || !agree">プロンプトを発行</button>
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
            <button class="link-button refresh-stats" type="button" :disabled="busy" @click="action(refreshMe)">参加状況を更新</button>
          </template>
          <p v-if="feedback" :class="{ error: failed }" :role="failed ? 'alert' : 'status'">{{ feedback }}</p>
        </div>
      </div>
    </section>

    <section id="datasets" class="section tinted">
      <div class="shell">
        <h2>データセット</h2>
        <div v-if="stats?.datasets.length" class="datasets">
          <article v-for="dataset in stats.datasets" :key="dataset.slug + ':' + dataset.revision" class="card dataset">
            <div class="dataset-heading">
              <h3>{{ dataset.name }}</h3>
              <span v-if="dataset.paused" class="note">配布休止中</span>
            </div>
            <p class="note">{{ dataset.license }} · {{ dataset.revision }}</p>
            <p>{{ number(dataset.checked) }} / {{ number(dataset.total) }} 件確認</p>
            <progress v-if="dataset.total > 0" :value="dataset.checked" :max="dataset.total" :aria-label="dataset.name + ' の確認件数'"></progress>
            <p class="note">{{ number(dataset.verified) }} 件検証済み · {{ number(dataset.corrections) }} 件修正</p>
            <p class="note">{{ dataset.attribution }}</p>
            <a class="text-link" :href="dataset.source_url" rel="noreferrer">配布元</a>
            <ul v-if="dataset.releases.length" class="releases">
              <li v-for="release in dataset.releases" :key="release.version"><a :href="release.url" rel="noreferrer">{{ release.version }}</a> · {{ release.mode === 'diff' ? '修正差分' : 'コーパス' }}</li>
            </ul>
          </article>
        </div>
        <p v-else-if="stats">現在公開中のデータセットはありません。</p>
        <p v-else-if="!publicFailed">データセット情報を読み込み中…</p>
        <p v-else>データセット情報を取得できませんでした。</p>
      </div>
    </section>

    <section class="section shell">
      <h2>貢献者</h2>
      <p class="note">掲載を希望した参加者の検証済みの貢献を表示します。</p>
      <div v-if="stats?.leaderboard.length" class="table-wrap">
        <table>
          <thead><tr><th scope="col">参加者</th><th scope="col">検証済み</th><th scope="col">承認済みの修正</th></tr></thead>
          <tbody>
            <tr v-for="(entry, index) in stats.leaderboard" :key="index">
              <th scope="row">{{ entry.display_name }}</th>
              <td>{{ number(entry.verified) }}</td><td>{{ number(entry.corrections) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else-if="stats">公開されている貢献はまだありません。</p>
    </section>
  </main>
  <footer class="site-footer">
    <div class="shell">
      <span>azooKey Agentic Corpus</span>
      <div><a href="https://azookey.com/">azooKey 公式サイト</a><a href="/guidelines/reading_review/1.txt">読みのガイドライン</a></div>
    </div>
  </footer>
</template>
