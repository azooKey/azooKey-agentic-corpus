import { z } from 'zod'
import { maxTokenQuota } from './limits'
import { capability, sampleId } from './tasks'

export const sessionRequest = z.strictObject({
  request_id: z.uuid(),
  harness: z.string().trim().min(1).max(100),
  model: z.string().trim().max(120).default(''),
  model_version: z.string().trim().max(100).default(''),
  capabilities: z.array(capability).min(1).max(12),
})

export const claimRequest = z.strictObject({
  request_id: z.uuid(),
  session_id: z.uuid(),
  max_items: z.number().int().min(1).max(50).default(20),
})

export const leaseRequest = z.strictObject({ lease_id: z.uuid() })
export const issueRequest = z.strictObject({
  quota: z.number().int().min(1).max(maxTokenQuota),
  accept_terms: z.literal(true),
  replace_token_id: z.uuid().optional(),
  terms_version: z.string().max(100),
})
export const profileRequest = z.strictObject({ show_on_leaderboard: z.boolean() })
export const revokeRequest = z.strictObject({ token_id: z.uuid() })
export const submissionRequest = z.strictObject({
  lease_id: z.uuid(),
  submission_id: z.uuid(),
  task_type: capability.shape.task_type,
  task_version: capability.shape.version,
  annotations: z.array(z.strictObject({
    sample_id: sampleId,
    result: z.record(z.string(), z.unknown()),
  })).min(1).max(50),
})

export interface TokenSummary {
  id: string
  quota: number
  issued_items: number
  expires_at: string
}

export interface PersonalStats {
  display_name: string
  disabled: boolean
  show_on_leaderboard: boolean
  submitted: number
  verified: number
  tokens: (TokenSummary & { has_active_lease: boolean })[]
  sessions: { id: string; created_at: string; harness: string; submitted: number; active: boolean }[]
}

export interface PublicStats {
  stale?: boolean
  total: number
  checked: number
  verified: number
  corrections: number
  active_agents: number
  submitted_last_24h: number
  activity_as_of?: string
  activity: { starts_at: string; submitted: number }[]
  datasets: {
    slug: string
    name: string
    revision: string
    source_url: string
    license: string
    attribution: string
    paused: boolean
    total: number
    checked: number
    verified: number
    corrections: number
    corrections_url?: string
    releases: { version: string; created_at: string; mode: 'corpus' | 'diff'; url: string }[]
  }[]
  leaderboard: {
    display_name: string
    github_login?: string
    github_id?: string
    unchanged: number
    proposals: number
    verified: number
    corrections: number
  }[]
}


export interface CorrectionsPage {
  items: {
    id: string
    submitted_at: string
    dataset: string
    source_url?: string
    text: string
    before_reading: string
    after_reading: string
    reason: string | null
    status: 'pending' | 'accepted' | 'not_adopted'
  }[]
  has_more: boolean
}
