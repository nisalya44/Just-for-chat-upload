import { randomUUID } from 'node:crypto'
import type {
  MediaCandidateSummary,
  MediaDetectionSnapshot,
  MediaDetectionSource,
  MediaKind,
  MediaProtection
} from '../../shared/media'

const MAX_SOURCE_URL_LENGTH = 16_384
const DEFAULT_MAX_CANDIDATES_PER_TAB = 100
const MAX_DIMENSION = 32_768
// Only main-frame cross-document navigation invalidates candidates.
export function isNewMainFrameDocumentNavigation(details: {
  isMainFrame: boolean
  isSameDocument: boolean
}): boolean {
  return details.isMainFrame && !details.isSameDocument
}

const VALID_KINDS = new Set<MediaKind>(['video', 'audio', 'unknown'])
const VALID_SOURCES = new Set<MediaDetectionSource>([
  'html5',
  'network',
  'hls',
  'dash',
  'site-extractor'
])
const VALID_PROTECTION = new Set<MediaProtection>([
  'unknown',
  'drm-protected'
])

export interface MediaCandidateInput {
  /** Sensitive source URL: retained in the main process only. */
  url: string
  kind: MediaKind
  source: MediaDetectionSource
  title?: string | null
  mimeType?: string | null
  container?: string | null
  width?: number | null
  height?: number | null
  durationSeconds?: number | null
  sizeBytes?: number | null
  protection?: MediaProtection
}

interface StoredCandidate {
  summary: MediaCandidateSummary
  sourceUrl: string
}

interface TabDetectionState {
  generation: number
  revision: number
  candidates: Map<string, StoredCandidate>
}

export interface MediaDetectionCoordinatorOptions {
  createId?: () => string
  now?: () => number
  maxCandidatesPerTab?: number
}

function boundedText(value: string | null | undefined, maxLength: number): string | null {
  if (typeof value !== 'string') return null

  const normalized = value.trim()
  return normalized === '' ? null : normalized.slice(0, maxLength)
}

function dimension(value: number | null | undefined): number | null {
  if (value == null) return null

  return Number.isInteger(value) && value >= 1 && value <= MAX_DIMENSION
    ? value
    : null
}

function size(value: number | null | undefined): number | null {
  if (value == null) return null

  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function duration(value: number | null | undefined): number | null {
  if (value == null) return null

  return Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Media source policy:
 * - HTTP and HTTPS are permitted without embedded credentials.
 * - Blob URLs are retained only for HTML5 media inspection.
 * - File, data, javascript and other protocols are refused.
 */
function isAllowedSourceUrl(rawUrl: string, source: MediaDetectionSource): boolean {
  let parsed: URL

  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return (
      parsed.hostname !== '' &&
      parsed.username === '' &&
      parsed.password === ''
    )
  }

  if (parsed.protocol !== 'blob:' || source !== 'html5' || parsed.origin === 'null') {
    return false
  }

  try {
    const origin = new URL(parsed.origin)

    return (
      (origin.protocol === 'http:' || origin.protocol === 'https:') &&
      origin.hostname !== '' &&
      origin.username === '' &&
      origin.password === ''
    )
  } catch {
    return false
  }
}

/**
 * Main-process owner of media detection state.
 *
 * Sensitive source URLs never appear in MediaDetectionSnapshot.
 * No Electron dependency: lifecycle rules remain independently testable.
 */
export class MediaDetectionCoordinator {
  private readonly tabs = new Map<string, TabDetectionState>()
  private readonly createId: () => string
  private readonly now: () => number
  private readonly maxCandidatesPerTab: number
  private disposed = false

  constructor(options: MediaDetectionCoordinatorOptions = {}) {
    this.createId = options.createId ?? randomUUID
    this.now = options.now ?? Date.now
    this.maxCandidatesPerTab =
      options.maxCandidatesPerTab ?? DEFAULT_MAX_CANDIDATES_PER_TAB

    if (
      !Number.isInteger(this.maxCandidatesPerTab) ||
      this.maxCandidatesPerTab < 1 ||
      this.maxCandidatesPerTab > 500
    ) {
      throw new RangeError('maxCandidatesPerTab must be between 1 and 500.')
    }
  }

  /** Registers a tab. Repeated registration does not reset existing state. */
  registerTab(tabId: string): MediaDetectionSnapshot | null {
    if (this.disposed || !/^[A-Za-z0-9-]{1,64}$/.test(tabId)) return null

    if (!this.tabs.has(tabId)) {
      this.tabs.set(tabId, {
        generation: 0,
        revision: 0,
        candidates: new Map()
      })
    }

    return this.getSnapshot(tabId)
  }

  /** Starts a new document generation and removes previous-document candidates. */
  beginDocumentNavigation(tabId: string): MediaDetectionSnapshot | null {
    return this.resetDocument(tabId)
  }

  /** Invalidates candidates after a renderer crash or equivalent document loss. */
  invalidateDocument(tabId: string): MediaDetectionSnapshot | null {
    return this.resetDocument(tabId)
  }

  /** Adds a candidate only when its originating document generation is still current. */
  addCandidate(
    tabId: string,
    generation: number,
    input: MediaCandidateInput
  ): MediaDetectionSnapshot | null {
    const state = this.activeState(tabId)

    if (
      !state ||
      typeof input !== 'object' ||
      input === null ||
      !Number.isSafeInteger(generation) ||
      generation !== state.generation ||
      typeof input.url !== 'string' ||
      input.url.trim() === '' ||
      input.url !== input.url.trim() ||
      input.url.length > MAX_SOURCE_URL_LENGTH ||
      !VALID_KINDS.has(input.kind) ||
      !VALID_SOURCES.has(input.source) ||
      !isAllowedSourceUrl(input.url, input.source)
    ) {
      return null
    }

    const protection = input.protection ?? 'unknown'

    if (!VALID_PROTECTION.has(protection)) return null

    const details = {
      kind: input.kind,
      source: input.source,
      title: boundedText(input.title, 512),
      mimeType: boundedText(input.mimeType, 128),
      container: boundedText(input.container, 32),
      width: dimension(input.width),
      height: dimension(input.height),
      durationSeconds: duration(input.durationSeconds),
      sizeBytes: size(input.sizeBytes),
      protection
    }

    const existing = [...state.candidates.values()].find(
      ({ summary, sourceUrl }) =>
        sourceUrl === input.url &&
        summary.kind === input.kind &&
        summary.source === input.source
    )

    if (existing) {
      const previous = existing.summary

      const changed =
        previous.title !== details.title ||
        previous.mimeType !== details.mimeType ||
        previous.container !== details.container ||
        previous.width !== details.width ||
        previous.height !== details.height ||
        previous.durationSeconds !== details.durationSeconds ||
        previous.sizeBytes !== details.sizeBytes ||
        previous.protection !== details.protection

      if (!changed) return this.getSnapshot(tabId)

      existing.summary = {
        ...previous,
        ...details
      }

      state.revision += 1

      return this.getSnapshot(tabId)
    }

    if (state.candidates.size >= this.maxCandidatesPerTab) return null

    const id = this.createId()
    const detectedAt = this.now()

    if (
      typeof id !== 'string' ||
      id.length === 0 ||
      id.length > 64 ||
      state.candidates.has(id) ||
      !Number.isFinite(detectedAt) ||
      detectedAt < 0
    ) {
      return null
    }

    const summary: MediaCandidateSummary = {
      id,
      tabId,
      ...details,
      detectedAt
    }

    state.candidates.set(id, {
      summary,
      sourceUrl: input.url
    })

    state.revision += 1

    return this.getSnapshot(tabId)
  }

  /** Removes a candidate only for the current generation of its owning tab. */
  removeCandidate(
    tabId: string,
    generation: number,
    candidateId: string
  ): MediaDetectionSnapshot | null {
    const state = this.activeState(tabId)

    if (!state || generation !== state.generation) return null
    if (!state.candidates.delete(candidateId)) return null

    state.revision += 1
    return this.getSnapshot(tabId)
  }

  getSnapshot(tabId: string): MediaDetectionSnapshot | null {
    const state = this.activeState(tabId)
    if (!state) return null

    return {
      tabId,
      generation: state.generation,
      revision: state.revision,
      candidates: [...state.candidates.values()].map(({ summary }) => ({
        ...summary
      }))
    }
  }

/**
   * Internal main-process-only lookup for future manifest analysis.
   *
   * Never expose this method through IPC, preload or renderer contracts.
   * A source URL is returned only for the exact current tab generation.
   */
  getSourceUrlForMainProcess(
    tabId: string,
    generation: number,
    candidateId: string
  ): string | null {
    const state = this.activeState(tabId)

    if (!state || generation !== state.generation) return null

    return state.candidates.get(candidateId)?.sourceUrl ?? null
  }

  /** Removes all state belonging to a closed tab. Safe to repeat. */
  closeTab(tabId: string): void {
    if (this.disposed) return
    this.tabs.delete(tabId)
  }

  /** Clears every tab and permanently closes the coordinator. */
  dispose(): void {
    if (this.disposed) return

    this.disposed = true
    this.tabs.clear()
  }

  private activeState(tabId: string): TabDetectionState | null {
    if (this.disposed) return null
    return this.tabs.get(tabId) ?? null
  }

  private resetDocument(tabId: string): MediaDetectionSnapshot | null {
    const state = this.activeState(tabId)
    if (!state) return null

    state.generation += 1
    state.revision += 1
    state.candidates.clear()

    return this.getSnapshot(tabId)
  }
}