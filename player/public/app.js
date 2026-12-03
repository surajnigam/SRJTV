const searchInput = document.querySelector('#search')
const countryFilter = document.querySelector('#country-filter')
const languageFilter = document.querySelector('#language-filter')
const qualityFilter = document.querySelector('#quality-filter')
const qualitySwitch = document.querySelector('#quality-switch')
const countriesEl = document.querySelector('#countries')
const channelsEl = document.querySelector('#channels')
const playlistTitle = document.querySelector('#playlist-title')
const resultCount = document.querySelector('#result-count')
const playingName = document.querySelector('#playing-name')
const playingQuality = document.querySelector('#playing-quality')
const statusEl = document.querySelector('#status')
const liveBadge = document.querySelector('#live-badge')
const overlay = document.querySelector('#overlay')
const overlayText = document.querySelector('#overlay-text')
const spinner = document.querySelector('#spinner')
const video = document.querySelector('#video')

let playlistData = []
let activePlaylist = ''
let query = ''
let offset = 0
let total = 0
let exhausted = false
let loading = false
let listGen = 0
let visible = []
let activeVariantId = ''
let playToken = 0
let hls = null
let mpegPlayer = null
let dashPlayer = null
let searchTimer = 0
let activeGroup = null

function showOverlay(message, spinning) {
  overlay.hidden = false
  overlayText.textContent = message
  spinner.hidden = !spinning
}

function hideOverlay() {
  overlay.hidden = true
  spinner.hidden = true
}

function setStatus(message) {
  statusEl.textContent = message
}

function setNow(name, quality, logo) {
  playingName.textContent = name || 'Nothing selected'
  playingQuality.textContent = quality || ''
  document.title = name ? `${name} · SRJ TV` : 'SRJ TV'
  const nowLogo = document.querySelector('#now-logo')
  nowLogo.hidden = true
  nowLogo.removeAttribute('src')
  if (logo) {
    nowLogo.onload = () => { nowLogo.hidden = false }
    nowLogo.onerror = () => { nowLogo.hidden = true }
    nowLogo.src = logo
  }
  playingName.classList.remove('swap')
  void playingName.offsetWidth
  playingName.classList.add('swap')
}

function setLive(on) {
  liveBadge.hidden = !on
  document.querySelector('.player-wrap')?.classList.toggle('is-live', Boolean(on))
}

function flashZap() {
  const wrap = document.querySelector('.player-wrap')
  if (!wrap) return
  wrap.classList.remove('zap')
  void wrap.offsetWidth
  wrap.classList.add('zap')
}

function flag(code) {
  if (!/^[a-z]{2}$/i.test(code)) return ''
  return String.fromCodePoint(...code.toUpperCase().split('').map((char) => 0x1f1e6 + char.charCodeAt(0) - 65))
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = src
    script.onload = () => resolve()
    script.onerror = () => reject(new Error('Could not load the video library'))
    document.head.appendChild(script)
  })
}

async function ensureHls() {
  if (window.Hls) return true
  try {
    await loadScript('https://cdn.jsdelivr.net/npm/hls.js@1.6.13/dist/hls.min.js')
  } catch {
    return false
  }
  return Boolean(window.Hls)
}

async function ensurePlayers() {
  const hlsReady = await ensureHls()
  if (!window.mpegts) {
    try { await loadScript('/vendor/mpegts.js') } catch { /* MPEG-TS playback stays unavailable */ }
  }
  if (!window.dashjs) {
    try { await loadScript('/vendor/dash.all.min.js') } catch { /* DASH playback stays unavailable */ }
  }
  return hlsReady
}

function currentPlaylist() {
  return playlistData.find((item) => item.id === activePlaylist)
}

function updateHeading() {
  if (query.trim().length >= 2) {
    playlistTitle.textContent = 'All countries'
    return
  }
  const playlist = currentPlaylist()
  if (!playlist) {
    playlistTitle.textContent = 'Channels'
    return
  }
  playlistTitle.textContent =
    playlist.source === 'Main' ? playlist.country : `${playlist.country} · ${playlist.source}`
}

function playlistButton(item, label, sub) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = `playlist${sub ? ' sub' : ''}${item.id === activePlaylist ? ' active' : ''}`
  button.setAttribute('aria-label', sub ? `${item.country} ${label}` : `${label} ${item.source}`)
  const name = document.createElement('span')
  name.className = 'playlist-name'
  if (!sub) {
    const icon = document.createElement('span')
    icon.textContent = flag(item.code)
    name.appendChild(icon)
  }
  const text = document.createElement('span')
  text.textContent = label
  name.appendChild(text)
  const count = document.createElement('span')
  count.className = 'count'
  count.textContent = item.channels.toLocaleString()
  button.append(name, count)
  button.addEventListener('click', () => selectPlaylist(item.id))
  return button
}

function renderCountries() {
  const filter = countryFilter.value.trim().toLowerCase()
  const groups = new Map()
  for (const playlist of playlistData) {
    const haystack = `${playlist.country} ${playlist.source} ${playlist.code}`.toLowerCase()
    if (filter && !haystack.includes(filter)) continue
    if (!groups.has(playlist.code)) groups.set(playlist.code, [])
    groups.get(playlist.code).push(playlist)
  }
  countriesEl.replaceChildren()
  if (!groups.size) {
    const empty = document.createElement('div')
    empty.className = 'empty'
    empty.textContent = 'No countries match.'
    countriesEl.appendChild(empty)
    return
  }
  for (const items of groups.values()) {
    const wrap = document.createElement('div')
    wrap.className = 'country-group'
    if (items.length === 1) {
      wrap.appendChild(playlistButton(items[0], items[0].country, false))
    } else {
      const label = document.createElement('div')
      label.className = 'country-label'
      label.setAttribute('role', 'heading')
      label.setAttribute('aria-level', '3')
      label.textContent = items[0].country
      wrap.appendChild(label)
      for (const item of items) wrap.appendChild(playlistButton(item, item.source, true))
    }
    countriesEl.appendChild(wrap)
  }
}

function applyActive() {
  document.querySelectorAll('.channel').forEach((row) => {
    const ids = (row.dataset.ids || '').split(' ')
    row.classList.toggle('active', ids.includes(activeVariantId))
  })
  document.querySelectorAll('.chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.id === activeVariantId)
  })
}

function thumbColor(name) {
  let hash = 0
  for (const char of name) hash = (hash * 33 + char.charCodeAt(0)) >>> 0
  const hue = [4, 18, 200, 214, 262, 328, 152][hash % 7]
  return `hsl(${hue} 42% 32%)`
}

function renderChannel(group) {
  const row = document.createElement('div')
  row.className = 'channel'
  row.tabIndex = 0
  row.setAttribute('role', 'button')
  row.setAttribute('aria-label', group.name)
  row.dataset.ids = group.variants.map((variant) => variant.id).join(' ')
  const thumb = document.createElement('div')
  thumb.className = 'thumb'
  thumb.style.background = thumbColor(group.name)
  const letter = document.createElement('span')
  letter.className = 'letter'
  letter.textContent = (group.name.trim()[0] || '?').toUpperCase()
  thumb.appendChild(letter)
  if (group.logo) {
    thumb.classList.add('has-logo')
    const img = document.createElement('img')
    img.alt = ''
    img.loading = 'lazy'
    img.referrerPolicy = 'no-referrer'
    img.addEventListener('error', () => {
      img.remove()
      thumb.classList.remove('has-logo')
    })
    img.src = group.logo
    thumb.appendChild(img)
  }
  const text = document.createElement('div')
  text.className = 'channel-text'
  const name = document.createElement('div')
  name.className = 'channel-name'
  name.textContent = group.name
  text.appendChild(name)
  const meta = [group.place, group.language].filter(Boolean).join(' · ')
  if (meta) {
    const where = document.createElement('div')
    where.className = 'channel-where'
    where.textContent = meta
    text.appendChild(where)
  }
  const variants = document.createElement('div')
  variants.className = 'variants'
  group.variants.forEach((variant, index) => {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'chip'
    chip.dataset.id = variant.id
    chip.textContent = variant.label || variant.quality || 'Play'
    chip.title = `Play ${group.name} (${chip.textContent})`
    chip.addEventListener('click', (event) => {
      event.stopPropagation()
      playGroup(group, index, false)
    })
    variants.appendChild(chip)
  })
  text.appendChild(variants)
  row.append(thumb, text)
  row.addEventListener('click', () => playGroup(group, 0, true))
  row.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') playGroup(group, 0, true)
  })
  return row
}

async function fetchChannels(reset) {
  if (!activePlaylist) return
  if (reset) {
    listGen += 1
    offset = 0
    total = 0
    exhausted = false
    channelsEl.scrollTop = 0
  } else if (loading || exhausted) {
    return
  }

  const gen = listGen
  loading = true
  const requestedOffset = reset ? 0 : offset
  if (reset) {
    channelsEl.replaceChildren()
    visible = []
    resultCount.textContent = 'Loading…'
    const listTop = channelsEl.getBoundingClientRect().top
    if (listTop < 64) window.scrollTo(0, Math.max(0, window.scrollY + listTop - 72))
  }

  try {
    const worldwide = query.trim().length >= 2
    const params = new URLSearchParams({
      q: worldwide ? query : '',
      offset: String(requestedOffset),
      limit: '80'
    })
    if (worldwide) params.set('scope', 'all')
    else params.set('playlist', activePlaylist)
    if (languageFilter.value) params.set('language', languageFilter.value)
    if (qualityFilter.value) params.set('quality', qualityFilter.value)
    const response = await fetch(`/api/channels?${params}`)
    const data = await response.json()
    if (gen !== listGen) return
    if (!response.ok) {
      exhausted = true
      resultCount.textContent = 'Could not load channels'
      return
    }
    total = data.total
    offset = requestedOffset + data.channels.length
    exhausted = offset >= data.total
    for (const group of data.channels) {
      visible.push(group)
      channelsEl.appendChild(renderChannel(group))
    }
    if (!data.channels.length && reset) {
      const empty = document.createElement('div')
      empty.className = 'empty'
      empty.textContent = query
        ? 'No channel matches that search with these filters.'
        : 'No channels match this language and quality.'
      channelsEl.appendChild(empty)
    }
    applyActive()
    updateHeading()
    resultCount.textContent = worldwide
      ? `${data.total.toLocaleString()} matches`
      : `${data.total.toLocaleString()} channels`
  } catch {
    if (gen !== listGen) return
    exhausted = true
    resultCount.textContent = 'Could not load channels'
  } finally {
    if (gen === listGen) loading = false
  }

  if (gen === listGen && !exhausted && document.documentElement.scrollHeight <= window.innerHeight + 80) {
    void fetchChannels(false)
  }
}

function qualityRank(quality) {
  const text = String(quality || '').toLowerCase()
  if (text.includes('8k')) return 8000
  if (text.includes('4k')) return 4000
  const match = text.match(/(\d{3,4})/)
  if (match) return Number(match[1])
  if (text === 'fhd') return 1080
  if (text === 'hd') return 720
  if (text === 'sd') return 480
  return 0
}

function orderVariants(variants) {
  const pref = qualityFilter.value
  if (!pref) return variants
  const score = (quality) => {
    const rank = qualityRank(quality)
    if (!rank) return 5000
    if (pref === '1080') return rank >= 1080 ? 1080 - rank : 2000 + Math.abs(rank - 1080)
    if (pref === '720') return rank >= 720 && rank < 1080 ? 0 : Math.abs(rank - 720)
    return rank < 720 ? rank : 1000 + rank
  }
  return [...variants].sort((a, b) => score(a.quality) - score(b.quality))
}

function renderQualitySwitch(group) {
  qualitySwitch.replaceChildren()
  if (!group) return
  group.variants.forEach((variant, index) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'chip'
    button.dataset.id = variant.id
    button.textContent = variant.label || variant.quality || 'Play'
    button.addEventListener('click', () => playGroup(group, index, false))
    qualitySwitch.appendChild(button)
  })
}

function fillLanguages() {
  const worldwide = query.trim().length >= 2
  const source = worldwide ? playlistData : [currentPlaylist()].filter(Boolean)
  const names = new Set()
  for (const playlist of source) {
    for (const language of playlist.languages || []) names.add(language)
  }
  const previous = languageFilter.value
  languageFilter.replaceChildren()
  const any = document.createElement('option')
  any.value = ''
  any.textContent = 'Any language'
  languageFilter.appendChild(any)
  for (const name of [...names].sort()) {
    const option = document.createElement('option')
    option.value = name
    option.textContent = name
    languageFilter.appendChild(option)
  }
  languageFilter.value = [...names].includes(previous) ? previous : ''
}

function showPane(pane) {
  document.querySelector('.app').dataset.pane = pane
  document.querySelectorAll('#mobile-tabs button').forEach((button) => {
    const selected = button.dataset.pane === pane
    button.classList.toggle('active', selected)
    button.setAttribute('aria-selected', selected ? 'true' : 'false')
  })
}

function selectPlaylist(id) {
  clearTimeout(searchTimer)
  activePlaylist = id
  query = ''
  searchInput.value = ''
  sessionStorage.setItem('iptv-playlist', id)
  updateHeading()
  fillLanguages()
  renderCountries()
  showPane('channels')
  void fetchChannels(true)
}

function clearPlayer() {
  if (hls) {
    try { hls.destroy() } catch { /* already closed */ }
    hls = null
  }
  if (mpegPlayer) {
    try { mpegPlayer.pause() } catch { /* already closed */ }
    try { mpegPlayer.unload() } catch { /* already closed */ }
    try { mpegPlayer.detachMediaElement() } catch { /* already closed */ }
    try { mpegPlayer.destroy() } catch { /* already closed */ }
    mpegPlayer = null
  }
  if (dashPlayer) {
    try { dashPlayer.reset() } catch { /* already closed */ }
    dashPlayer = null
  }
  video.pause()
  video.removeAttribute('src')
  video.load()
}

function modesToTry(mode) {
  if (mode === 'mpegts') return ['mpegts', 'hls']
  if (mode === 'flv') return ['flv', 'mpegts']
  if (mode === 'dash') return ['dash']
  if (mode === 'direct') return ['direct']
  if (mode === 'auto') return ['hls', 'mpegts']
  return ['hls']
}

function runEngine(mode, src, token) {
  return new Promise((resolve) => {
    let settled = false
    const end = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(Boolean(ok) && token === playToken)
    }
    const timer = setTimeout(() => {
      if (token === playToken) clearPlayer()
      end(false)
    }, 8000)
    const onPlaying = () => end(true)
    video.addEventListener('playing', onPlaying)
    const fail = () => {
      video.removeEventListener('playing', onPlaying)
      end(false)
    }

    if (mode === 'direct') {
      video.src = src
      video.addEventListener('error', fail, { once: true })
      video.play().catch((error) => {
        if (error && error.name === 'NotAllowedError') end(true)
      })
      return
    }

    if (mode === 'hls') {
      if (window.Hls && window.Hls.isSupported()) {
        const player = new window.Hls({
          manifestLoadingTimeOut: 12000,
          levelLoadingTimeOut: 12000,
          fragLoadingTimeOut: 20000
        })
        hls = player
        let mediaRetried = false
        player.on(window.Hls.Events.ERROR, (_, data) => {
          if (!data.fatal) return
          if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && !mediaRetried) {
            mediaRetried = true
            player.recoverMediaError()
            return
          }
          fail()
        })
        player.on(window.Hls.Events.MANIFEST_PARSED, () => {
          video.play().catch((error) => {
            if (error && error.name === 'NotAllowedError') end(true)
          })
        })
        player.loadSource(src)
        player.attachMedia(video)
        return
      }
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = src
        video.addEventListener('error', fail, { once: true })
        video.play().catch((error) => {
          if (error && error.name === 'NotAllowedError') end(true)
        })
        return
      }
      fail()
      return
    }

    if ((mode === 'mpegts' || mode === 'flv') && window.mpegts && window.mpegts.isSupported()) {
      const player = window.mpegts.createPlayer(
        { type: mode === 'flv' ? 'flv' : 'mpegts', isLive: true, url: src },
        { enableWorker: false, enableStashBuffer: false, stashInitialSize: 128, lazyLoad: false }
      )
      mpegPlayer = player
      player.on(window.mpegts.Events.ERROR, fail)
      player.attachMediaElement(video)
      player.load()
      const played = player.play()
      if (played && typeof played.catch === 'function') {
        played.catch((error) => {
          if (error && error.name === 'NotAllowedError') end(true)
        })
      }
      return
    }

    if (mode === 'dash' && window.dashjs) {
      const player = window.dashjs.MediaPlayer().create()
      const sessionMatch = String(src).match(/\/media\/([a-f0-9]{24})/)
      const sessionId = sessionMatch ? sessionMatch[1] : ''
      function RequestModifier() {}
      RequestModifier.prototype.modifyRequestURL = function (url) {
        try {
          const parsed = new URL(url, location.href)
          if (parsed.origin === location.origin || !sessionId) return url
          return `/media/${sessionId}?u=${encodeURIComponent(parsed.href)}`
        } catch {
          return url
        }
      }
      RequestModifier.prototype.modifyRequestHeader = function (xhr) {
        return xhr
      }
      try {
        player.extend('RequestModifier', RequestModifier)
      } catch {
        /* keep the default loader */
      }
      dashPlayer = player
      player.on(window.dashjs.MediaPlayer.events.ERROR, fail)
      player.initialize(video, src, true)
      return
    }

    fail()
  })
}

async function attemptPlay(variant, token) {
  clearPlayer()
  let response
  try {
    response = await fetch('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: variant.id }),
      signal: AbortSignal.timeout(20000)
    })
  } catch {
    return false
  }
  let data = {}
  try {
    data = await response.json()
  } catch {
    return false
  }
  if (token !== playToken || !response.ok || !data.src) return false

  for (const mode of modesToTry(data.mode)) {
    if (token !== playToken) return false
    const ok = await runEngine(mode, data.src, token)
    if (token !== playToken) return false
    if (ok) return true
    clearPlayer()
  }
  return false
}

async function playVariants(group, variants, token, placeNote) {
  for (const variant of variants) {
    if (token !== playToken) return false
    activeVariantId = variant.id
    applyActive()
    const label = variant.label || variant.quality || ''
    setNow(group.name, placeNote ? `${label} · ${placeNote}` : label, group.logo || '')
    const message = placeNote
      ? `Trying ${group.name} from ${placeNote}…`
      : `Starting ${group.name}${label ? ` (${label})` : ''}…`
    setStatus(message)
    showOverlay(message, true)
    const ok = await attemptPlay(variant, token)
    if (token !== playToken) return false
    if (ok) {
      hideOverlay()
      setLive(true)
      setStatus(placeNote ? `Playing ${group.name} from ${placeNote}` : `Playing ${group.name}`)
      renderQualitySwitch(group)
      applyActive()
      return true
    }
  }
  return false
}

function revealPlayer() {
  const header = document.querySelector('.top')?.offsetHeight || 0
  const top = document.querySelector('.player-wrap').getBoundingClientRect().top
  if (top < header - 8) {
    window.scrollTo({ top: Math.max(0, window.scrollY + top - header), behavior: 'smooth' })
  }
}

async function playGroup(group, startIndex, allowFallback) {
  pauseLiveTranslate()
  flashZap()
  revealPlayer()
  const token = ++playToken
  activeGroup = group
  renderQualitySwitch(group)
  setLive(false)
  const chosen = allowFallback ? orderVariants(group.variants).slice(0, 4) : [group.variants[startIndex]].filter(Boolean)
  const started = await playVariants(group, chosen, token, group.place || '')
  if (token !== playToken) return
  if (started) return
  if (allowFallback) {
    setStatus(`Looking for ${group.name} in other countries…`)
    try {
      const params = new URLSearchParams({ scope: 'all', q: group.name, exact: '1', limit: '8' })
      if (languageFilter.value) params.set('language', languageFilter.value)
      const response = await fetch(`/api/channels?${params}`)
      const data = await response.json()
      const others = (data.channels || []).filter((item) => item.place && item.place !== group.place).slice(0, 3)
      for (const other of others) {
        if (token !== playToken) return
        const ok = await playVariants(other, orderVariants(other.variants).slice(0, 2), token, other.place)
        if (ok) {
          activeGroup = other
          renderQualitySwitch(other)
          return
        }
      }
    } catch {
      /* keep the failure message below */
    }
  }
  if (token !== playToken) return
  setLive(false)
  const message = 'This channel did not start. Its links look offline or blocked. Try another language or quality, or pick a different country in the list.'
  setStatus(message)
  showOverlay(message, false)
}

video.addEventListener('playing', () => {
  hideOverlay()
  setLive(true)
})

function nearListEnd() {
  const root = document.documentElement
  const page = window.scrollY + window.innerHeight >= root.scrollHeight - 500
  const boxScrolls = channelsEl.scrollHeight > channelsEl.clientHeight + 8
  const box = boxScrolls && channelsEl.scrollTop + channelsEl.clientHeight >= channelsEl.scrollHeight - 280
  return page || box
}

window.addEventListener('scroll', () => {
  if (document.querySelector('.app').dataset.pane === 'countries') return
  if (nearListEnd()) void fetchChannels(false)
}, { passive: true })

channelsEl.addEventListener('scroll', () => {
  if (nearListEnd()) void fetchChannels(false)
})

searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    query = searchInput.value.trim()
    fillLanguages()
    void fetchChannels(true)
  }, 180)
})

document.querySelector('#mobile-tabs').addEventListener('click', (event) => {
  const button = event.target.closest('button')
  if (button) showPane(button.dataset.pane)
})

const volumeInput = document.querySelector('#volume')
const brightnessInput = document.querySelector('#brightness')
const readout = document.querySelector('#gesture-readout')
const playerWrap = document.querySelector('.player-wrap')
const playToggle = document.querySelector('#play-toggle')
const muteButton = document.querySelector('#mute')
let readoutTimer = 0
let lastVolume = 100

function setVolume(percent, announce = true) {
  const value = Math.max(0, Math.min(100, Math.round(percent)))
  volumeInput.value = String(value)
  volumeInput.style.setProperty('--fill', `${value}%`)
  video.volume = value / 100
  video.muted = value === 0
  if (value > 0) lastVolume = value
  muteButton.classList.toggle('is-muted', value === 0)
  muteButton.setAttribute('aria-label', value === 0 ? 'Unmute' : 'Mute')
  sessionStorage.setItem('iptv-volume', String(value))
  if (announce) showReadout(`Volume ${value}%`)
}

function setBrightness(percent, announce = true) {
  const value = Math.max(40, Math.min(160, Math.round(percent)))
  brightnessInput.value = String(value)
  brightnessInput.style.setProperty('--fill', `${((value - 40) / 120) * 100}%`)
  video.style.filter = `brightness(${value}%)`
  sessionStorage.setItem('iptv-bright', String(value))
  if (announce) showReadout(`Brightness ${value}%`)
}

function showReadout(text) {
  readout.hidden = false
  readout.textContent = text
  clearTimeout(readoutTimer)
  readoutTimer = setTimeout(() => { readout.hidden = true }, 700)
}

setVolume(Number(sessionStorage.getItem('iptv-volume') || 100), false)
setBrightness(Number(sessionStorage.getItem('iptv-bright') || 100), false)

document.querySelector('#vol-down').addEventListener('click', () => setVolume(Number(volumeInput.value) - 10))
document.querySelector('#vol-up').addEventListener('click', () => setVolume(Number(volumeInput.value) + 10))
volumeInput.addEventListener('input', () => setVolume(volumeInput.value))
brightnessInput.addEventListener('input', () => setBrightness(brightnessInput.value))

function syncPlayButton() {
  const playing = !video.paused && !video.ended
  playToggle.classList.toggle('is-playing', playing)
  playToggle.setAttribute('aria-label', playing ? 'Pause' : 'Play')
}

function togglePlay() {
  if (video.paused) video.play().catch(() => {})
  else video.pause()
}

function toggleMute() {
  if (Number(volumeInput.value) === 0) setVolume(lastVolume || 100)
  else setVolume(0)
}

function toggleFull() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
  else playerWrap.requestFullscreen?.().catch(() => {})
}

function stepChannel(direction) {
  if (!visible.length) return
  const index = visible.findIndex((group) => group.variants.some((variant) => variant.id === activeVariantId))
  let next = index < 0 ? (direction > 0 ? 0 : visible.length - 1) : index + direction
  if (next >= visible.length) {
    if (!exhausted) void fetchChannels(false)
    next = visible.length - 1
  }
  if (next < 0) next = 0
  if (next === index) return
  playGroup(visible[next], 0, true)
}

playToggle.addEventListener('click', togglePlay)
muteButton.addEventListener('click', toggleMute)
document.querySelector('#full').addEventListener('click', toggleFull)
document.querySelector('#ch-prev').addEventListener('click', () => stepChannel(-1))
document.querySelector('#ch-next').addEventListener('click', () => stepChannel(1))
video.addEventListener('play', syncPlayButton)
video.addEventListener('pause', syncPlayButton)

document.querySelector('#rotate').addEventListener('click', () => {
  const next = !document.body.classList.contains('force-landscape')
  document.body.classList.toggle('force-landscape', next)
  if (!next) {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    try { screen.orientation?.unlock?.() } catch { /* already unlocked */ }
    return
  }
  playerWrap.requestFullscreen?.().then(() => {
    screen.orientation?.lock?.('landscape').catch(() => {})
  }).catch(() => {})
})

const translateButton = document.querySelector('#translate')
const translatePanel = document.querySelector('#translate-panel')
const translateFrom = document.querySelector('#translate-from')
const translateState = document.querySelector('#translate-state')
const audioOriginal = document.querySelector('#audio-original')
const audioTranslated = document.querySelector('#audio-translated')
const voicePick = document.querySelector('#voice-pick')
const speakNow = document.querySelector('#speak-now')
const captionBox = document.querySelector('#caption')
const captionSource = document.querySelector('#caption-source')
const captionText = document.querySelector('#caption-text')
const SpeechRecognitionAPI = window.SpeechRecognition || window.webkitSpeechRecognition
let translateOn = false
let recognition = null
let lastHeard = ''
let lastLine = null
let speakBusy = false
let holdRecognition = false
let duckRestore = null
let audioMode = 'original'
let speakWatch = 0
const speakQueue = []

function setTranslateState(label, listening) {
  translateState.textContent = label
  translateState.classList.toggle('on', Boolean(listening))
}

function showCaption(source, hinglish) {
  captionSource.textContent = source || ''
  captionText.textContent = hinglish || ''
  captionBox.hidden = !(source || hinglish)
  speakNow.disabled = !lastLine
}

function hideCaption() {
  captionBox.hidden = true
  captionSource.textContent = ''
  captionText.textContent = ''
  lastLine = null
  speakNow.disabled = true
}

function fillVoiceList() {
  if (!window.speechSynthesis) return
  const voices = window.speechSynthesis.getVoices()
  const score = (voice) => {
    if (/^hi(-|$)/i.test(voice.lang) || /hindi/i.test(voice.name)) return 0
    if (/^en-IN|^en_IN/i.test(voice.lang) || /india/i.test(voice.name)) return 1
    if (/^en/i.test(voice.lang)) return 2
    return 3
  }
  const list = [...voices].sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name))
  const current = voicePick.value || sessionStorage.getItem('iptv-voice') || ''
  voicePick.innerHTML = '<option value="">Auto (best for Hinglish)</option>'
  for (const voice of list) {
    const option = document.createElement('option')
    option.value = voice.voiceURI
    option.textContent = `${voice.name} (${voice.lang})`
    voicePick.appendChild(option)
  }
  if ([...voicePick.options].some((option) => option.value === current)) voicePick.value = current
}

function pickSpeakVoice() {
  const voices = window.speechSynthesis?.getVoices?.() || []
  if (voicePick.value) {
    const chosen = voices.find((voice) => voice.voiceURI === voicePick.value)
    if (chosen) return chosen
  }
  return voices.find((voice) => /^en-IN|^en_IN/i.test(voice.lang))
    || voices.find((voice) => /india/i.test(voice.name))
    || voices.find((voice) => /^hi(-|$)/i.test(voice.lang))
    || voices.find((voice) => /hindi/i.test(voice.name))
    || voices.find((voice) => /^en/i.test(voice.lang))
    || voices[0]
    || null
}

function voiceCanSpeakHindi(voice) {
  if (!voice) return false
  return /^hi(-|$)/i.test(voice.lang) || /hindi/i.test(voice.name)
}

function restoreDuckedVolume() {
  if (duckRestore == null) return
  const restore = duckRestore
  duckRestore = null
  if (audioMode !== 'translated') setVolume(restore, false)
}

function applyAudioMode() {
  audioOriginal.classList.toggle('is-on', audioMode === 'original')
  audioTranslated.classList.toggle('is-on', audioMode === 'translated')
  if (audioMode === 'translated') {
    if (duckRestore == null) duckRestore = Number(volumeInput.value) || lastVolume || 100
    setVolume(0, false)
    if (lastLine) queueSpeak(lastLine, true)
  } else {
    speakQueue.length = 0
    window.speechSynthesis?.cancel?.()
    speakBusy = false
    clearInterval(speakWatch)
    holdRecognition = false
    const restore = duckRestore == null ? Number(volumeInput.value) || lastVolume || 100 : duckRestore
    duckRestore = null
    setVolume(restore || 100, false)
  }
}

function setAudioMode(mode) {
  audioMode = mode === 'translated' ? 'translated' : 'original'
  applyAudioMode()
  setStatus(audioMode === 'translated'
    ? 'Translated voice on. Channel sound is muted. Tap Speak if needed.'
    : 'Original channel sound on.')
}

function pauseRecognitionForSpeech() {
  holdRecognition = true
  if (!recognition) return
  try {
    recognition.onend = null
    recognition.stop()
  } catch { /* already stopped */ }
}

function resumeRecognitionAfterSpeech() {
  holdRecognition = false
  if (translateOn && !speakBusy && !speakQueue.length) startRecognition()
}

function queueSpeak(line, force) {
  if (!window.speechSynthesis || !line) return
  if (!force && audioMode !== 'translated') return
  const hinglish = line.hinglish || line.text || ''
  const hindi = line.hindi || ''
  if (!hinglish && !hindi) return
  speakQueue.push({ hinglish, hindi, force: Boolean(force) })
  drainSpeakQueue()
}

function finishUtterance() {
  speakBusy = false
  clearInterval(speakWatch)
  if (!speakQueue.length) {
    if (audioMode !== 'translated') restoreDuckedVolume()
    resumeRecognitionAfterSpeech()
  }
  drainSpeakQueue()
}

function drainSpeakQueue() {
  if (speakBusy || !speakQueue.length || !window.speechSynthesis) return
  const item = speakQueue.shift()
  if (audioMode !== 'translated' && !item.force) {
    drainSpeakQueue()
    return
  }
  speakBusy = true
  pauseRecognitionForSpeech()
  if (audioMode === 'translated') {
    if (duckRestore == null) duckRestore = Number(volumeInput.value) || lastVolume || 100
    setVolume(0, false)
  } else if (duckRestore == null) {
    duckRestore = Number(volumeInput.value)
    setVolume(Math.min(duckRestore, 18), false)
  }

  const voice = pickSpeakVoice()
  const useHindi = voiceCanSpeakHindi(voice) && item.hindi
  const text = (useHindi ? item.hindi : item.hinglish) || item.hinglish || item.hindi
  if (!text) {
    finishUtterance()
    return
  }

  try { window.speechSynthesis.cancel() } catch { /* ignore */ }
  const utter = new SpeechSynthesisUtterance(text)
  utter.volume = 1
  utter.rate = 0.95
  utter.pitch = 1
  if (voice) {
    utter.voice = voice
    utter.lang = voice.lang || (useHindi ? 'hi-IN' : 'en-IN')
  } else {
    utter.lang = useHindi ? 'hi-IN' : 'en-IN'
  }
  utter.onend = finishUtterance
  utter.onerror = finishUtterance
  clearInterval(speakWatch)
  speakWatch = setInterval(() => {
    if (window.speechSynthesis.paused) window.speechSynthesis.resume()
  }, 200)
  window.speechSynthesis.resume()
  window.speechSynthesis.speak(utter)
  setTranslateState('Speaking', true)
  setStatus(`Speaking: ${item.hinglish || text}`)
}

async function translateLine(text, from) {
  const response = await fetch(`/api/translate?from=${encodeURIComponent(from)}&q=${encodeURIComponent(text)}`)
  const data = await response.json().catch(() => ({}))
  if (!response.ok || !(data.hinglish || data.text)) throw new Error(data.error || 'translate failed')
  return {
    hinglish: data.hinglish || data.text,
    hindi: data.hindi || data.text
  }
}

async function handleHeard(text, isFinal) {
  const source = text.trim()
  if (!source) return
  showCaption(source, isFinal ? '…' : '')
  if (!isFinal) return
  if (source === lastHeard) return
  lastHeard = source
  const from = translateFrom.value === 'mr' ? 'mr' : 'en'
  try {
    const line = await translateLine(source, from)
    if (!translateOn) return
    lastLine = line
    showCaption(source, line.hinglish)
    queueSpeak(line, false)
    setStatus(`Hinglish: ${line.hinglish}`)
  } catch {
    if (translateOn) setTranslateState('Translate failed', true)
  }
}

function stopRecognition() {
  if (!recognition) return
  try { recognition.onresult = null; recognition.onerror = null; recognition.onend = null; recognition.stop() } catch { /* already stopped */ }
  recognition = null
}

function pauseLiveTranslate() {
  holdRecognition = false
  stopRecognition()
  speakQueue.length = 0
  window.speechSynthesis?.cancel?.()
  speakBusy = false
  clearInterval(speakWatch)
  if (audioMode === 'translated') {
    if (duckRestore == null) duckRestore = lastVolume || 100
    setVolume(0, false)
  } else {
    restoreDuckedVolume()
  }
  lastHeard = ''
  if (translateOn) setTranslateState('Paused', false)
}

function startRecognition() {
  if (!translateOn || !SpeechRecognitionAPI || holdRecognition || speakBusy) return
  stopRecognition()
  recognition = new SpeechRecognitionAPI()
  recognition.continuous = true
  recognition.interimResults = true
  recognition.maxAlternatives = 1
  recognition.lang = translateFrom.value === 'mr' ? 'mr-IN' : 'en-IN'
  recognition.onresult = (event) => {
    let interim = ''
    let finalText = ''
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const piece = event.results[i][0]?.transcript || ''
      if (event.results[i].isFinal) finalText += `${piece} `
      else interim += piece
    }
    if (finalText.trim()) void handleHeard(finalText, true)
    else if (interim.trim()) void handleHeard(interim, false)
  }
  recognition.onerror = (event) => {
    if (!translateOn || holdRecognition) return
    if (event.error === 'not-allowed') {
      setTranslateState('Mic blocked', false)
      setStatus('Allow microphone access to translate live audio.')
      return
    }
    if (event.error === 'no-speech' || event.error === 'aborted') return
    setTranslateState(event.error || 'Error', true)
  }
  recognition.onend = () => {
    if (translateOn && !holdRecognition && !speakBusy) {
      try { recognition.start() } catch { /* restart race */ }
    }
  }
  try {
    recognition.start()
    setTranslateState('Listening', true)
  } catch {
    setTranslateState('Could not start', false)
  }
}

function setLiveTranslate(on) {
  translateOn = on
  translateButton.classList.toggle('is-on', on)
  translateButton.setAttribute('aria-pressed', on ? 'true' : 'false')
  translatePanel.hidden = !on
  if (!on) {
    holdRecognition = false
    stopRecognition()
    speakQueue.length = 0
    window.speechSynthesis?.cancel?.()
    speakBusy = false
    clearInterval(speakWatch)
    audioMode = 'original'
    applyAudioMode()
    hideCaption()
    lastHeard = ''
    setTranslateState('Off', false)
    return
  }
  if (!SpeechRecognitionAPI) {
    setTranslateState('Unsupported', false)
    setStatus('Live translate needs Chrome or Edge.')
    translateOn = false
    translateButton.classList.remove('is-on')
    translateButton.setAttribute('aria-pressed', 'false')
    return
  }
  fillVoiceList()
  setStatus('Allow the mic. Use Original sound or Translated voice, then tap Speak if you want.')
  startRecognition()
}

function toggleLiveTranslate() {
  setLiveTranslate(!translateOn)
}

fillVoiceList()
window.speechSynthesis?.addEventListener?.('voiceschanged', fillVoiceList)
speakNow.disabled = true
translateButton.addEventListener('click', toggleLiveTranslate)
translateFrom.addEventListener('change', () => {
  lastHeard = ''
  if (translateOn) startRecognition()
})
audioOriginal.addEventListener('click', () => setAudioMode('original'))
audioTranslated.addEventListener('click', () => setAudioMode('translated'))
speakNow.addEventListener('click', () => {
  if (!lastLine) {
    setStatus('No translation yet. Wait for a caption, then tap Speak.')
    return
  }
  queueSpeak(lastLine, true)
})
voicePick.addEventListener('change', () => {
  sessionStorage.setItem('iptv-voice', voicePick.value)
  if (lastLine) queueSpeak(lastLine, true)
})

let drag = null
video.addEventListener('pointerdown', (event) => {
  if (!window.matchMedia('(max-width: 1100px)').matches) return
  if (event.pointerType === 'mouse' && event.button !== 0) return
  const rect = video.getBoundingClientRect()
  if (event.clientY > rect.bottom - 48) return
  drag = {
    side: event.clientX < rect.left + rect.width / 2 ? 'bright' : 'volume',
    y: event.clientY,
    start: Number(event.clientX < rect.left + rect.width / 2 ? brightnessInput.value : volumeInput.value)
  }
  video.setPointerCapture(event.pointerId)
})
video.addEventListener('pointermove', (event) => {
  if (!drag) return
  const next = drag.start + (drag.y - event.clientY) / 2
  if (drag.side === 'volume') setVolume(next)
  else setBrightness(next)
})
function endDrag() { drag = null }
video.addEventListener('pointerup', endDrag)
video.addEventListener('pointercancel', endDrag)

countryFilter.addEventListener('input', renderCountries)
countryFilter.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return
  event.preventDefault()
  const first = countriesEl.querySelector('.playlist')
  if (first) first.click()
})

languageFilter.addEventListener('change', () => {
  void fetchChannels(true)
})
qualityFilter.addEventListener('change', () => {
  void fetchChannels(true)
})

document.addEventListener('keydown', (event) => {
  const typing = document.activeElement?.closest('input, select, textarea')
  if (event.key === '/' && !typing) {
    event.preventDefault()
    searchInput.focus()
    return
  }
  if (typing || document.activeElement?.closest('button')) return
  if (event.key === 'ArrowUp') { event.preventDefault(); setVolume(Number(volumeInput.value) + 5) }
  if (event.key === 'ArrowDown') { event.preventDefault(); setVolume(Number(volumeInput.value) - 5) }
  if (event.key === 'ArrowRight') { event.preventDefault(); stepChannel(1) }
  if (event.key === 'ArrowLeft') { event.preventDefault(); stepChannel(-1) }
  if (event.key === ' ') { event.preventDefault(); togglePlay() }
  if (event.key === 'm' || event.key === 'M') toggleMute()
  if (event.key === 'f' || event.key === 'F') toggleFull()
})

async function init() {
  showOverlay('Loading channels…', true)
  const hlsReady = await ensurePlayers()
  try {
    const response = await fetch('/api/playlists')
    const data = await response.json()
    playlistData = data.playlists || []
  } catch {
    setStatus('Could not reach the player. Start it with: node player/server.mjs')
    showOverlay('The player server is not responding.', false)
    return
  }
  if (!playlistData.length) {
    setStatus('No playlists were found in the streams folder.')
    showOverlay('No playlists were found.', false)
    return
  }
  const saved = sessionStorage.getItem('iptv-playlist')
  activePlaylist = playlistData.some((item) => item.id === saved)
    ? saved
    : playlistData.find((item) => item.id === 'in.m3u')?.id || playlistData[0].id
  updateHeading()
  fillLanguages()
  renderCountries()
  await fetchChannels(true)
  showOverlay('Select a channel to start watching.', false)
  if (!hlsReady && !video.canPlayType('application/vnd.apple.mpegurl')) {
    setStatus('The video library did not load. Refresh the page while online, then try again.')
  } else {
    setStatus('Choose a country, then a channel.')
  }
}

const installButton = document.querySelector('#install')
let installPrompt = null
const installed = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone
const ios = /iphone|ipad|ipod/i.test(navigator.userAgent)

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault()
  installPrompt = event
  installButton.hidden = false
})

if (ios && !installed) installButton.hidden = false

installButton.addEventListener('click', async () => {
  if (!installPrompt) {
    if (ios) setStatus('Tap Share, then Add to Home Screen.')
    return
  }
  installPrompt.prompt()
  const choice = await installPrompt.userChoice
  installPrompt = null
  if (choice.outcome === 'accepted') installButton.hidden = true
})

window.addEventListener('appinstalled', () => {
  installPrompt = null
  installButton.hidden = true
})

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {})
}

init()
