/**
 * MAIN-world controller for the YouTube player. It needs the page world because the
 * player's public API (getPlayerResponse, getStatsForNerds, seekTo, loadVideoById)
 * only exists there.
 *
 * Responsibilities: skip ads that still reach the player (client-side and server-side
 * stitched), mute while they are visible, recover from the "ad blockers are not allowed"
 * wall and from its silent variant (a stream that never starts) by reloading the video
 * with a reshaped request, and start a watch-page player left sitting unstarted.
 */

import type { YouTubeSettings } from '../../shared/settings.ts'
import {
  AD_STATE_CLASSES,
  FALLBACK_PLAYBACK_RATE,
  IDLE_START_DELAY_MS,
  MAX_CLIENT_AD_SECONDS,
  OVERLAY_CLOSE_SELECTORS,
  OVERLAY_OPEN_CLASS,
  PLAYER_POLL_INTERVAL_MS,
  PLAYER_SELECTORS,
  RESUME_ATTEMPT_DELAYS_MS,
  SKIP_BUTTON_DISABLED_CLASS,
  SKIP_BUTTON_SELECTORS,
  SKIP_CLICK_THROTTLE_MS,
  STALL_RECOVERY_DELAY_MS,
  VIDEO_SELECTORS,
  WALL_RECOVERY_THROTTLE_MS,
} from './config.ts'
import {
  getStartSeconds,
  getVideoId,
  isEnforcementWall,
  isPlaybackStalled,
  isPremiumUser,
  isSsapAdPlaying,
  isStartupStall,
  PLAYER_STATE,
  readProgressState,
  shouldSeekPastSsapAd,
  type PlayerApi,
} from './player-state.ts'
import { nextRecoveryMode, RECOVERY_MODES, type RequestMode } from './request-shaping.ts'

export interface ControllerDependencies {
  getSettings: () => YouTubeSettings
  getMode: () => RequestMode
  setMode: (mode: RequestMode) => void
  onAdSkipped: () => void
  now?: () => number
}

type PlayerElement = HTMLElement & PlayerApi

interface AdSession {
  mutedByUs: boolean
  previousMuted: boolean
  previousRate: number
  rateChanged: boolean
  /** We clicked, seeked or fast-forwarded; the player may be left paused once the ad ends. */
  skipped: boolean
  counted: boolean
}

export interface PlayerController {
  start: () => void
  /** Starts the player again if it is idle, retrying briefly in case YouTube pauses after us. */
  resumePlayback: () => void
}

/** Give a reload this long to produce a new player response before trying the next shape. */
const WALL_RECOVERY_RESPONSE_TIMEOUT_MS = 10000

function querySafe<T extends Element>(root: ParentNode, selector: string): T | null {
  try {
    return root.querySelector<T>(selector)
  } catch {
    return null
  }
}

function safeCall<T>(fn: (() => T) | undefined, thisArg: unknown): T | undefined {
  if (typeof fn !== 'function') return undefined
  try {
    return fn.call(thisArg)
  } catch {
    return undefined
  }
}

const isClickable = (button: HTMLElement): boolean =>
  button.offsetParent !== null &&
  button.getAttribute('aria-disabled') !== 'true' &&
  !button.closest(`.${SKIP_BUTTON_DISABLED_CLASS}`)

export function createPlayerController(deps: ControllerDependencies): PlayerController {
  const now = deps.now ?? (() => Date.now())
  let player: PlayerElement | null = null
  let classObserver: MutationObserver | null = null
  let session: AdSession | null = null
  let lastClickAt = 0
  let lastRecoveryAt = 0
  let recoveryVideoId: string | null = null
  let recoveryAttempts = 0
  let pendingWallResponse: unknown = null
  let resumeTimers: number[] = []
  let watchedVideoId: string | null = null
  let stallSince: number | null = null
  let idleSince: number | null = null
  let idleStarted = false

  const findPlayer = (): PlayerElement | null => {
    for (const selector of PLAYER_SELECTORS) {
      const candidate = querySafe<PlayerElement>(document, selector)
      if (candidate) return candidate
    }
    return null
  }

  const findVideo = (root: HTMLElement): HTMLVideoElement | null => {
    for (const selector of VIDEO_SELECTORS) {
      const candidate = querySafe<HTMLVideoElement>(root, selector)
      if (candidate) return candidate
    }
    return null
  }

  const isAdShowing = (element: HTMLElement): boolean => AD_STATE_CLASSES.some(name => element.classList.contains(name))
  const isShortsPage = (): boolean => location.pathname.startsWith('/shorts/')
  const isWatchPage = (): boolean => location.pathname === '/watch'

  const clickButtons = (root: HTMLElement, selectors: readonly string[]): boolean => {
    if (now() - lastClickAt < SKIP_CLICK_THROTTLE_MS) return false
    let clicked = false
    for (const selector of selectors) {
      const button = querySafe<HTMLElement>(root, selector)
      if (!button || !isClickable(button)) continue
      button.click()
      lastClickAt = now()
      clicked = true
    }
    return clicked
  }

  const attemptResume = (): void => {
    if (!player || !player.isConnected || isShortsPage() || isAdShowing(player)) return
    const video = findVideo(player)
    if (!isPlaybackStalled(safeCall(player.getPlayerState, player), video)) return
    if (typeof player.playVideo === 'function') safeCall(player.playVideo, player)
    else if (video) video.play().catch(() => undefined)
  }

  const resumePlayback = (): void => {
    for (const timer of resumeTimers) clearTimeout(timer)
    resumeTimers = RESUME_ATTEMPT_DELAYS_MS.map(delay => window.setTimeout(attemptResume, delay))
  }

  const skipAdPlayback = (element: PlayerElement, video: HTMLVideoElement | null, active: AdSession): void => {
    const stats = safeCall(element.getStatsForNerds, element)
    const progress = readProgressState(safeCall(element.getProgressState, element))

    if (isSsapAdPlaying(stats)) {
      if (shouldSeekPastSsapAd(progress) && typeof element.seekTo === 'function' && progress) {
        element.seekTo(progress.duration, true)
        active.skipped = true
      }
      return
    }
    if (!video) return

    const duration = video.duration
    const isSeparateAdMedia =
      progress !== null &&
      Number.isFinite(duration) &&
      duration > 0 &&
      duration <= MAX_CLIENT_AD_SECONDS &&
      Math.abs(progress.duration - duration) <= 2

    if (isSeparateAdMedia) {
      if (video.currentTime < duration - 0.2) {
        video.currentTime = duration
        active.skipped = true
      }
      return
    }
    if (video.playbackRate !== FALLBACK_PLAYBACK_RATE) {
      if (!active.rateChanged) active.previousRate = video.playbackRate
      video.playbackRate = FALLBACK_PLAYBACK_RATE
      active.rateChanged = true
      active.skipped = true
    }
  }

  const handleAd = (element: PlayerElement): void => {
    const settings = deps.getSettings()
    const video = findVideo(element)
    if (!session) {
      session = { mutedByUs: false, previousMuted: video?.muted ?? false, previousRate: video?.playbackRate ?? 1, rateChanged: false, skipped: false, counted: false }
    }

    if (settings.muteAds && video && !session.mutedByUs) {
      session.previousMuted = video.muted
      video.muted = true
      session.mutedByUs = true
    }
    if (settings.skipAds) {
      if (clickButtons(element, SKIP_BUTTON_SELECTORS)) session.skipped = true
      skipAdPlayback(element, video, session)
    }
    if (!session.counted) {
      session.counted = true
      deps.onAdSkipped()
    }
  }

  const endAdSession = (element: PlayerElement): void => {
    if (!session) return
    const video = findVideo(element)
    if (video) {
      if (session.mutedByUs) video.muted = session.previousMuted
      if (session.rateChanged && video.playbackRate === FALLBACK_PLAYBACK_RATE) video.playbackRate = session.previousRate
    }
    // Ending an ad by seeking or skipping can leave the content paused; the user was watching, so play on.
    const skipped = session.skipped
    session = null
    if (skipped) resumePlayback()
  }

  /** Reloads the video with the next request shape; false once the ladder is exhausted or throttled. */
  const reloadWithNextShape = (element: PlayerElement, response: unknown, videoId: string): boolean => {
    if (typeof element.loadVideoById !== 'function') return false
    if (now() - lastRecoveryAt < WALL_RECOVERY_THROTTLE_MS) return false
    if (recoveryVideoId !== videoId) {
      recoveryVideoId = videoId
      recoveryAttempts = 0
    }
    if (recoveryAttempts >= RECOVERY_MODES.length) return false

    const mode = nextRecoveryMode(deps.getMode()) ?? RECOVERY_MODES[0]
    if (!mode) return false
    recoveryAttempts += 1
    lastRecoveryAt = now()
    deps.setMode(mode)
    element.loadVideoById(videoId, getStartSeconds(response, location.search))
    return true
  }

  const recoverFromWall = (element: PlayerElement, response: unknown): void => {
    if (!isEnforcementWall(response)) return
    const videoId = getVideoId(response)
    if (!videoId) return
    // The same wall response still being reported means the reload is in flight; wait for it.
    if (response === pendingWallResponse && now() - lastRecoveryAt < WALL_RECOVERY_RESPONSE_TIMEOUT_MS) return
    if (reloadWithNextShape(element, response, videoId)) pendingWallResponse = response
  }

  /** The silent wall: buffering with nothing buffered and nothing decoded, for longer than a start takes. */
  const recoverFromStall = (element: PlayerElement, response: unknown): void => {
    const stalled = isStartupStall(safeCall(element.getPlayerStateObject, element), safeCall(element.getStatsForNerds, element))
    if (!stalled) {
      stallSince = null
      return
    }
    stallSince ??= now()
    if (now() - stallSince < STALL_RECOVERY_DELAY_MS) return
    const videoId = getVideoId(response) ?? watchedVideoId
    if (videoId && reloadWithNextShape(element, response, videoId)) stallSince = null
  }

  /** A watch-page player sitting unstarted on a visible tab was meant to play; start it once. */
  const startIdlePlayer = (element: PlayerElement): void => {
    const state = safeCall(element.getPlayerState, element)
    const idle = (state === PLAYER_STATE.UNSTARTED || state === PLAYER_STATE.CUED) && document.visibilityState === 'visible'
    if (!idle) {
      idleSince = null
      return
    }
    idleSince ??= now()
    if (idleStarted || now() - idleSince < IDLE_START_DELAY_MS) return
    idleStarted = true
    safeCall(element.playVideo, element)
  }

  const trackWatchedVideo = (response: unknown): void => {
    const videoId = getVideoId(response) ?? new URLSearchParams(location.search).get('v')
    if (videoId === watchedVideoId) return
    watchedVideoId = videoId
    stallSince = null
    idleSince = null
    idleStarted = false
  }

  const isPremium = (): boolean =>
    isPremiumUser((window as Window & { ytInitialData?: unknown }).ytInitialData, document.getElementById('masthead')?.getAttribute('logo-type') ?? null)

  const tick = (): void => {
    if (!player || !player.isConnected) attachPlayer()
    if (!player || isShortsPage()) return

    const settings = deps.getSettings()
    const adShowing = isAdShowing(player)
    if (!isWatchPage()) {
      // Request shapes only make sense for watch-page player requests; drop them elsewhere.
      if (deps.getMode() !== 'none') deps.setMode('none')
    } else if (settings.removeEnforcementDialog && !isPremium()) {
      const response = safeCall(player.getPlayerResponse, player)
      trackWatchedVideo(response)
      recoverFromWall(player, response)
      if (!adShowing) {
        recoverFromStall(player, response)
        startIdlePlayer(player)
      }
    }

    if (adShowing) handleAd(player)
    else if (session) endAdSession(player)

    if (settings.skipAds && player.classList.contains(OVERLAY_OPEN_CLASS)) clickButtons(player, OVERLAY_CLOSE_SELECTORS)
  }

  function attachPlayer(): void {
    const found = findPlayer()
    if (!found || found === player) return
    classObserver?.disconnect()
    player = found
    classObserver = new MutationObserver(tick)
    classObserver.observe(player, { attributes: true, attributeFilter: ['class'] })
  }

  return {
    start: () => {
      setInterval(tick, PLAYER_POLL_INTERVAL_MS)
      document.addEventListener('yt-navigate-finish', () => {
        attachPlayer()
        tick()
      })
      attachPlayer()
    },
    resumePlayback: () => {
      if (!player || !player.isConnected) attachPlayer()
      resumePlayback()
    },
  }
}
