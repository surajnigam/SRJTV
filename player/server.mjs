import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STREAMS_DIR = path.join(ROOT, 'streams')
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public')
const HOST = process.env.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1')
const PORT = Number(process.env.PORT) || 4173
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const channels = new Map()
const playlists = []
const sessions = new Map()
const logos = new Map()
const LOGOS_URL = 'https://iptv-org.github.io/api/logos.json'
const LOGOS_CACHE = path.join(ROOT, 'temp', 'logos.json')

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' })

function cleanHeader(value) {
  return String(value || '')
    .replace(/[\r\n]/g, '')
    .slice(0, 500)
}

function readAttr(header, key) {
  const match = header.match(new RegExp(`${key}="([^"]*)"`, 'i'))
  return match ? match[1] : ''
}

function splitQuality(name) {
  const match = name.match(/^(.*)\(([^)]+)\)\s*$/)
  if (!match) return { name, quality: '' }
  return { name: match[1].trim() || name, quality: match[2].trim() }
}

function qualityRank(quality) {
  const text = quality.toLowerCase()
  if (text.includes('8k')) return 8000
  if (text.includes('4k')) return 4000
  const match = text.match(/(\d{3,4})/)
  if (match) return Number(match[1])
  if (text === 'fhd') return 1080
  if (text === 'hd') return 720
  if (text === 'sd') return 480
  return 0
}

function prettySource(suffix) {
  if (!suffix) return 'Main'
  return suffix
    .split('_')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

function logoRank(logo) {
  const formats = { PNG: 0, JPEG: 1, JPG: 1, WEBP: 2, AVIF: 2, APNG: 3, GIF: 4, SVG: 5 }
  const format = formats[String(logo.format || '').toUpperCase()] ?? 6
  const size = Math.abs(512 - (Number(logo.width) || 0)) + Math.abs(512 - (Number(logo.height) || 0))
  return [(logo.in_use ? 0 : 1), format, size]
}

function preferLogo(next, current) {
  const a = logoRank(next)
  const b = logoRank(current)
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i]
  }
  return false
}

function indexLogos(list) {
  logos.clear()
  for (const logo of list) {
    if (!logo?.channel || !/^https:\/\//i.test(logo.url || '')) continue
    const key = logo.feed ? `${logo.channel}@${logo.feed}` : logo.channel
    const current = logos.get(key)
    if (!current || preferLogo(logo, current)) logos.set(key, logo.url)
  }
}

function logoFor(tvgId) {
  if (!tvgId) return ''
  const at = tvgId.indexOf('@')
  const channel = at >= 0 ? tvgId.slice(0, at) : tvgId
  const feed = at >= 0 ? tvgId.slice(at + 1) : ''
  return (feed && logos.get(`${channel}@${feed}`)) || logos.get(channel) || ''
}

async function loadLogos() {
  try {
    const maxAge = 7 * 24 * 60 * 60 * 1000
    let text = ''
    if (fs.existsSync(LOGOS_CACHE) && Date.now() - fs.statSync(LOGOS_CACHE).mtimeMs < maxAge) {
      text = fs.readFileSync(LOGOS_CACHE, 'utf8')
    } else {
      const response = await fetch(LOGOS_URL, { signal: AbortSignal.timeout(30000) })
      if (!response.ok) throw new Error(`logo list returned ${response.status}`)
      text = await response.text()
      fs.mkdirSync(path.dirname(LOGOS_CACHE), { recursive: true })
      fs.writeFileSync(LOGOS_CACHE, text)
    }
    indexLogos(JSON.parse(text))
    console.log(`Channel logos ready: ${logos.size}`)
  } catch (error) {
    console.error(`Channel logos unavailable: ${error.message}`)
  }
}

function countryName(code) {
  const upper = code.toUpperCase()
  try {
    const display = regionNames.of(upper)
    if (display && display.toUpperCase() !== upper) return display
  } catch {
    /* unknown region code */
  }
  return upper
}

function parseExtinf(line) {
  const comma = line.indexOf(',')
  const header = comma >= 0 ? line.slice(0, comma) : line
  const rawName = comma >= 0 ? line.slice(comma + 1).trim() : ''
  const tvgId = readAttr(header, 'tvg-id')
  const split = splitQuality(rawName || tvgId || 'Untitled')
  return { name: split.name, quality: split.quality, tvgId, language: detectLanguage(split.name, tvgId) }
}

const LANGUAGE_WORDS = [
  'english', 'hindi', 'arabic', 'spanish', 'french', 'german', 'portuguese', 'russian',
  'mandarin', 'cantonese', 'chinese', 'tamil', 'telugu', 'bengali', 'bangla', 'marathi',
  'punjabi', 'kannada', 'malayalam', 'gujarati', 'urdu', 'turkish', 'italian', 'korean',
  'japanese', 'indonesian', 'thai', 'vietnamese', 'polish', 'dutch', 'swedish', 'norwegian',
  'danish', 'finnish', 'greek', 'hebrew', 'persian', 'farsi', 'ukrainian', 'romanian',
  'hungarian', 'czech', 'bulgarian', 'serbian', 'croatian', 'slovak', 'malay', 'nepali',
  'sinhala', 'odia', 'oriya', 'assamese', 'swahili', 'filipino', 'tagalog'
]

function languageLabel(token) {
  const aliases = { bangla: 'Bengali', farsi: 'Persian', oriya: 'Odia', mandarin: 'Chinese', cantonese: 'Chinese' }
  const name = aliases[token] || token
  return name.charAt(0).toUpperCase() + name.slice(1)
}

function detectLanguage(name, tvgId) {
  const tokens = new Set(
    `${name} ${tvgId}`
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
  )
  for (const word of LANGUAGE_WORDS) {
    if (tokens.has(word)) return languageLabel(word)
  }
  return ''
}

function passesQuality(quality, filter) {
  if (!filter) return true
  const rank = qualityRank(quality)
  if (!rank) return false
  if (filter === '1080') return rank >= 1080
  if (filter === '720') return rank >= 720 && rank < 1080
  if (filter === 'sd') return rank < 720
  return true
}

function parsePlaylist(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const items = []
  let pending = null

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#EXTINF')) {
      pending = { meta: line, ua: '', referrer: '' }
      continue
    }
    if (line.startsWith('#EXTVLCOPT:') && pending) {
      const body = line.slice('#EXTVLCOPT:'.length)
      const eq = body.indexOf('=')
      if (eq > 0) {
        const key = body.slice(0, eq).trim().toLowerCase()
        const value = body.slice(eq + 1).trim()
        if (key === 'http-user-agent') pending.ua = value
        if (key === 'http-referrer' || key === 'http-referer') pending.referrer = value
      }
      continue
    }
    if (line.startsWith('#') || !pending || !/^https?:\/\//i.test(line)) {
      if (!line.startsWith('#') && pending) pending = null
      continue
    }
    items.push({
      ...parseExtinf(pending.meta),
      url: line,
      ua: pending.ua,
      referrer: pending.referrer
    })
    pending = null
  }

  return items
}

function buildCatalog() {
  if (!fs.existsSync(STREAMS_DIR)) {
    throw new Error(`Playlist folder not found: ${STREAMS_DIR}`)
  }

  const files = fs
    .readdirSync(STREAMS_DIR)
    .filter((file) => file.toLowerCase().endsWith('.m3u'))
    .sort()

  let nextId = 1
  for (const file of files) {
    let items = []
    try {
      const text = fs.readFileSync(path.join(STREAMS_DIR, file), 'utf8')
      items = parsePlaylist(text)
    } catch (error) {
      console.error(`Skipped ${file}: ${error.message}`)
      continue
    }
    if (!items.length) continue

    const ids = []
    const names = new Set()
    const languages = new Set()
    for (const item of items) {
      const id = String(nextId++)
      channels.set(id, { id, playlist: file, ...item })
      ids.push(id)
      names.add(item.name.toLowerCase())
      if (item.language) languages.add(item.language)
    }

    const stem = file.replace(/\.m3u$/i, '')
    const [code, ...rest] = stem.split('_')
    playlists.push({
      id: file,
      code: code.toLowerCase(),
      country: countryName(code),
      source: prettySource(rest.join('_')),
      channels: names.size,
      streams: ids.length,
      languages: [...languages].sort(),
      ids
    })
  }

  playlists.sort(
    (a, b) =>
      a.country.localeCompare(b.country) ||
      Number(b.source === 'Main') - Number(a.source === 'Main') ||
      a.source.localeCompare(b.source)
  )
}

function variantLabel(quality, index, total) {
  const base = quality || 'Link'
  return total > 1 ? `${base} · ${index}` : base
}

function listChannels(scope, query, offset, limit, worldwide, filters = {}) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const exact = filters.exact && query.trim()
  const groups = []
  const index = new Map()

  scope.forEach((playlist) => {
    playlist.ids.forEach((id, order) => {
      const channel = channels.get(id)
      if (!channel) return
      if (filters.language && channel.language !== filters.language) return
      if (!passesQuality(channel.quality, filters.quality)) return
      if (exact) {
        if (channel.name.toLowerCase() !== query.trim().toLowerCase()) return
      } else if (words.length) {
        const haystack = `${channel.name} ${channel.tvgId} ${channel.language} ${playlist.country} ${playlist.source}`.toLowerCase()
        if (!words.every((word) => haystack.includes(word))) return
      }
      const key = worldwide
        ? `${channel.name.toLowerCase()}|${playlist.id}`
        : channel.name.toLowerCase()
      let group = index.get(key)
      if (!group) {
        const place =
          playlist.source === 'Main' ? playlist.country : `${playlist.country} · ${playlist.source}`
        group = {
          name: channel.name,
          tvgId: channel.tvgId,
          language: channel.language,
          place: worldwide ? place : '',
          logo: logoFor(channel.tvgId),
          variants: []
        }
        index.set(key, group)
        groups.push(group)
      } else if (group.language && channel.language && group.language !== channel.language) {
        group.language = ''
      } else if (!group.language && channel.language) {
        group.language = channel.language
      }
      if (!group.logo) group.logo = logoFor(channel.tvgId)
      group.variants.push({
        id: channel.id,
        quality: channel.quality,
        language: channel.language,
        secure: channel.url.startsWith('https:'),
        order
      })
    })
  })

  if (worldwide) {
    groups.sort((a, b) => a.name.localeCompare(b.name) || a.place.localeCompare(b.place))
  }

  for (const group of groups) {
    group.variants.sort(
      (a, b) =>
        qualityRank(b.quality) - qualityRank(a.quality) ||
        Number(b.secure) - Number(a.secure) ||
        a.order - b.order
    )
    const totals = new Map()
    for (const variant of group.variants) {
      const base = variant.quality || 'Link'
      totals.set(base, (totals.get(base) || 0) + 1)
    }
    const seen = new Map()
    group.variants = group.variants.map((variant) => {
      const base = variant.quality || 'Link'
      const count = (seen.get(base) || 0) + 1
      seen.set(base, count)
      return {
        id: variant.id,
        quality: variant.quality,
        label: variantLabel(variant.quality, count, totals.get(base)),
        language: variant.language || ''
      }
    })
  }

  return {
    total: groups.length,
    offset,
    channels: groups.slice(offset, offset + limit)
  }
}

function detectMode(url) {
  let pathname = ''
  try {
    pathname = new URL(url).pathname.toLowerCase()
  } catch {
    return 'auto'
  }
  if (pathname.endsWith('.mpd')) return 'dash'
  if (pathname.endsWith('.flv')) return 'flv'
  if (pathname.endsWith('.ts')) return 'mpegts'
  if (pathname.endsWith('.mp4') || pathname.endsWith('.webm') || pathname.endsWith('.m4v')) return 'direct'
  if (pathname.endsWith('.m3u8') || pathname.endsWith('.m3u')) return 'hls'
  return 'auto'
}

function hasTsSync(buffer) {
  if (!buffer.length || buffer[0] !== 0x47) {
    const start = buffer.indexOf(0x47)
    if (start < 0 || start + 188 >= buffer.length) return false
    return buffer[start + 188] === 0x47
  }
  return buffer.length < 189 || buffer[188] === 0x47
}

function sniffMode(buffer, contentType, urlString) {
  const type = String(contentType || '').toLowerCase()
  const text = buffer.toString('utf8', 0, Math.min(buffer.length, 120)).replace(/^\uFEFF/, '').trimStart()
  if (text.startsWith('#EXTM3U') || type.includes('mpegurl')) return 'hls'
  if (type.includes('dash') || type.includes('/mpd') || text.startsWith('<MPD') || text.startsWith('<?xml')) {
    return 'dash'
  }
  if (buffer.length >= 3 && buffer[0] === 0x46 && buffer[1] === 0x4c && buffer[2] === 0x56) return 'flv'
  if (buffer.includes(Buffer.from('ftyp'))) return 'direct'
  if (type.includes('mp2t') || hasTsSync(buffer)) return 'mpegts'
  const guessed = detectMode(urlString)
  return guessed === 'auto' ? 'hls' : guessed
}

function readSome(incoming, limit) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    const finish = () => {
      incoming.removeAllListeners('data')
      incoming.destroy()
      resolve(Buffer.concat(chunks))
    }
    incoming.on('data', (chunk) => {
      chunks.push(chunk)
      size += chunk.length
      if (size >= limit) finish()
    })
    incoming.on('end', finish)
    incoming.on('error', finish)
  })
}

async function probeMode(session) {
  const guessed = detectMode(session.originUrl)
  if (guessed !== 'auto') return guessed
  const headers = {
    'User-Agent': session.ua,
    Accept: '*/*',
    'Accept-Encoding': 'identity',
    Range: 'bytes=0-4095'
  }
  if (session.referrer) headers.Referer = session.referrer
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 7000)
  try {
    const { incoming, finalUrl } = await fetchUpstream(session.originUrl, headers, controller.signal)
    session.hosts.add(new URL(finalUrl).hostname.toLowerCase())
    const chunk = await readSome(incoming, 4096)
    return sniffMode(chunk, incoming.headers['content-type'], finalUrl)
  } catch {
    return 'hls'
  } finally {
    clearTimeout(timer)
  }
}

function ipv4Parts(hostname) {
  if (/^\d+$/.test(hostname)) {
    const value = Number(hostname)
    if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) return null
    return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]
  }
  const match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!match) return null
  const parts = match.slice(1).map(Number)
  if (parts.some((part) => part > 255)) return null
  return parts
}

function isBlockedHost(hostname) {
  const host = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true
  }
  if (host === '::1' || host === '0.0.0.0') return true
  const mapped = host.startsWith('::ffff:') ? host.slice('::ffff:'.length) : host
  const parts = ipv4Parts(mapped)
  if (parts) {
    const [a, b] = parts
    if (a === 10 || a === 127 || a === 0) return true
    if (a === 169 && b === 254) return true
    if (a === 192 && b === 168) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 100 && b >= 64 && b <= 127) return true
  }
  if (host.includes(':') && (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80'))) {
    return true
  }
  return false
}

function createSession(channelId) {
  const channel = channels.get(String(channelId || ''))
  if (!channel) return { error: 'Channel not found', status: 404 }
  let origin
  try {
    origin = new URL(channel.url)
  } catch {
    return { error: 'This channel has an invalid stream link', status: 400 }
  }
  if ((origin.protocol !== 'http:' && origin.protocol !== 'https:') || isBlockedHost(origin.hostname)) {
    return { error: 'This stream cannot be opened in the browser player', status: 400 }
  }

  const id = crypto.randomBytes(12).toString('hex')
  const session = {
    id,
    originUrl: origin.href,
    ua: cleanHeader(channel.ua) || DEFAULT_UA,
    referrer: cleanHeader(channel.referrer),
    hosts: new Set([origin.hostname.toLowerCase()]),
    touched: Date.now(),
    mode: detectMode(origin.href),
    name: channel.name,
    quality: channel.quality
  }
  sessions.set(id, session)
  if (sessions.size > 80) {
    const oldest = [...sessions.values()].sort((a, b) => a.touched - b.touched)[0]
    if (oldest) sessions.delete(oldest.id)
  }
  return { session }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

function readRequest(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('Request too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function requestOnce(urlString, headers, signal) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlString)
    const lib = target.protocol === 'https:' ? https : http
    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers,
        rejectUnauthorized: false,
        timeout: 20000
      },
      (incoming) => resolve(incoming)
    )
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('Upstream timeout')))
    if (signal) {
      const abort = () => req.destroy(new Error('Aborted'))
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }
    req.end()
  })
}

function readIncoming(incoming, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    incoming.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        incoming.destroy()
        reject(new Error('Playlist too large'))
        return
      }
      chunks.push(chunk)
    })
    incoming.on('end', () => resolve(Buffer.concat(chunks)))
    incoming.on('error', reject)
  })
}

function safeResolve(base, ref) {
  try {
    if (!ref || ref.startsWith('data:')) return ''
    const absolute = new URL(ref, base)
    if (absolute.protocol !== 'http:' && absolute.protocol !== 'https:') return ''
    return absolute.href
  } catch {
    return ''
  }
}

function mediaPath(sessionId, absolute) {
  return `/media/${sessionId}?u=${encodeURIComponent(absolute)}`
}

function rewritePlaylist(text, baseUrl, session) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim()
      if (!trimmed) return line
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]*)"/gi, (match, uri) => {
          const absolute = safeResolve(baseUrl, uri)
          if (!absolute) return match
          const host = new URL(absolute).hostname.toLowerCase()
          if (isBlockedHost(host)) return match
          session.hosts.add(host)
          return `URI="${mediaPath(session.id, absolute)}"`
        })
      }
      const absolute = safeResolve(baseUrl, trimmed)
      if (!absolute) return line
      const host = new URL(absolute).hostname.toLowerCase()
      if (isBlockedHost(host)) return line
      session.hosts.add(host)
      return mediaPath(session.id, absolute)
    })
    .join('\n')
}

function prepareDash(text, baseUrl, session) {
  const directory = new URL(baseUrl)
  directory.hash = ''
  directory.search = ''
  const dir = directory.href.endsWith('/') ? directory.href : directory.href.replace(/[^/]*$/, '')
  const allow = (href) => {
    try {
      const host = new URL(href).hostname.toLowerCase()
      if (isBlockedHost(host)) return false
      session.hosts.add(host)
      return true
    } catch {
      return false
    }
  }
  allow(dir)
  let xml = text.replace(/<BaseURL>\s*([^<]+)\s*<\/BaseURL>/gi, (_, ref) => {
    const absolute = safeResolve(baseUrl, ref.trim()) || ref.trim()
    const normalized = absolute.endsWith('/') ? absolute : absolute.replace(/[^/]*$/, '')
    return allow(normalized) ? `<BaseURL>${normalized}</BaseURL>` : `<BaseURL>${ref}</BaseURL>`
  })
  if (!/<BaseURL>/i.test(xml)) {
    xml = xml.replace(/<Period\b/i, `<BaseURL>${dir}</BaseURL><Period`)
  }
  for (const href of xml.match(/https?:\/\/[^"'<\s]+/gi) || []) {
    allow(href.replace(/&amp;/g, '&'))
  }
  return xml
}

function peek(incoming, limit) {
  return new Promise((resolve) => {
    if (incoming.readableEnded) {
      resolve(Buffer.alloc(0))
      return
    }
    const onEnd = () => done(Buffer.alloc(0))
    const onError = () => done(Buffer.alloc(0))
    const onData = (chunk) => {
      const head = Buffer.from(chunk.subarray(0, Math.min(limit, chunk.length)))
      incoming.removeListener('data', onData)
      incoming.removeListener('end', onEnd)
      incoming.removeListener('error', onError)
      incoming.pause()
      incoming.unshift(chunk)
      resolve(head)
    }
    const done = (head) => {
      incoming.removeListener('data', onData)
      incoming.removeListener('end', onEnd)
      incoming.removeListener('error', onError)
      incoming.pause()
      resolve(head)
    }
    incoming.on('data', onData)
    incoming.on('end', onEnd)
    incoming.on('error', onError)
  })
}

function isPlaylistResponse(incoming, urlString) {
  const type = String(incoming.headers['content-type'] || '').toLowerCase()
  if (type.includes('mpegurl') || type.includes('m3u8') || type.includes('audio/x-mpegurl')) return true
  if (type.startsWith('video/') || type.startsWith('audio/')) return false
  const pathname = new URL(urlString).pathname.toLowerCase()
  if (pathname.endsWith('.m3u8') || pathname.endsWith('.m3u')) return true
  return false
}

async function fetchUpstream(startUrl, headers, signal) {
  let current = startUrl
  for (let hop = 0; hop <= 5; hop += 1) {
    const incoming = await requestOnce(current, headers, signal)
    const status = incoming.statusCode || 0
    const location = incoming.headers.location
    if ([301, 302, 303, 307, 308].includes(status) && location) {
      const next = new URL(location, current)
      if ((next.protocol !== 'http:' && next.protocol !== 'https:') || isBlockedHost(next.hostname)) {
        incoming.resume()
        throw Object.assign(new Error('Stream redirected to a blocked address'), { status: 502 })
      }
      incoming.resume()
      current = next.href
      continue
    }
    return { incoming, finalUrl: current }
  }
  throw Object.assign(new Error('Too many redirects'), { status: 502 })
}

async function proxyMedia(req, res, session, targetUrl) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20000)
  res.on('close', () => {
    if (!res.writableEnded) controller.abort()
    clearTimeout(timer)
  })

  const headers = {
    'User-Agent': session.ua,
    Accept: '*/*',
    'Accept-Encoding': 'identity'
  }
  if (session.referrer) headers.Referer = session.referrer
  if (req.headers.range) headers.Range = req.headers.range

  let incoming
  let finalUrl
  try {
    const result = await fetchUpstream(targetUrl, headers, controller.signal)
    incoming = result.incoming
    finalUrl = result.finalUrl
    session.hosts.add(new URL(finalUrl).hostname.toLowerCase())
    session.touched = Date.now()
  } catch (error) {
    clearTimeout(timer)
    if (!res.headersSent) {
      sendJson(res, error.status || 502, { error: 'The stream server did not respond' })
    }
    return
  }

  const status = incoming.statusCode || 502
  if (status >= 400) {
    const headersOut = { 'Cache-Control': 'no-store' }
    if (incoming.headers['content-type']) headersOut['Content-Type'] = incoming.headers['content-type']
    res.writeHead(status, headersOut)
    incoming.pipe(res)
    return
  }

  const type = String(incoming.headers['content-type'] || '').toLowerCase()
  const pathName = new URL(finalUrl).pathname.toLowerCase()
  let kind = 'media'
  if (isPlaylistResponse(incoming, finalUrl)) kind = 'hls'
  else if (type.includes('dash') || type.includes('mpd') || pathName.endsWith('.mpd')) kind = 'dash'
  else if (!type.startsWith('video/') && !type.startsWith('audio/')) {
    const head = await peek(incoming, 240)
    const text = head.toString('utf8').replace(/^\uFEFF/, '').trimStart()
    if (text.startsWith('#EXTM3U')) kind = 'hls'
    else if (text.startsWith('<MPD') || text.startsWith('<?xml') || text.includes('<MPD')) kind = 'dash'
    incoming.resume()
  }

  if (kind === 'hls' || kind === 'dash') {
    try {
      const body = await readIncoming(incoming, 8_000_000)
      const raw = body.toString('utf8')
      const rewritten = kind === 'dash' ? prepareDash(raw, finalUrl, session) : rewritePlaylist(raw, finalUrl, session)
      const payload = Buffer.from(rewritten, 'utf8')
      clearTimeout(timer)
      res.writeHead(200, {
        'Content-Type':
          kind === 'dash' ? 'application/dash+xml; charset=utf-8' : 'application/vnd.apple.mpegurl; charset=utf-8',
        'Content-Length': payload.length,
        'Cache-Control': 'no-store'
      })
      res.end(payload)
    } catch (error) {
      clearTimeout(timer)
      if (!res.headersSent) sendJson(res, 502, { error: error.message || 'Could not read the stream description' })
    }
    return
  }

  const headersOut = { 'Cache-Control': 'no-store' }
  if (incoming.headers['content-type']) headersOut['Content-Type'] = incoming.headers['content-type']
  if (incoming.headers['content-length']) headersOut['Content-Length'] = incoming.headers['content-length']
  if (incoming.headers['content-range']) headersOut['Content-Range'] = incoming.headers['content-range']
  if (incoming.headers['accept-ranges']) headersOut['Accept-Ranges'] = incoming.headers['accept-ranges']
  res.writeHead(status, headersOut)
  incoming.pipe(res)
}

function toHinglish(text) {
  const consonants = {
    क: 'k', ख: 'kh', ग: 'g', घ: 'gh', ङ: 'n',
    च: 'ch', छ: 'chh', ज: 'j', झ: 'jh', ञ: 'n',
    ट: 't', ठ: 'th', ड: 'd', ढ: 'dh', ण: 'n',
    त: 't', थ: 'th', द: 'd', ध: 'dh', न: 'n',
    प: 'p', फ: 'ph', ब: 'b', भ: 'bh', म: 'm',
    य: 'y', र: 'r', ल: 'l', व: 'v', श: 'sh',
    ष: 'sh', स: 's', ह: 'h', क्ष: 'ksh', त्र: 'tr', ज्ञ: 'gy',
    ड़: 'd', ढ़: 'dh', फ़: 'f', ज़: 'z', ऑ: 'o'
  }
  const independents = {
    अ: 'a', आ: 'aa', इ: 'i', ई: 'ee', उ: 'u', ऊ: 'oo',
    ए: 'e', ऐ: 'ai', ओ: 'o', औ: 'au', ऋ: 'ri'
  }
  const matras = {
    'ा': 'aa', 'ि': 'i', 'ी': 'ee', 'ु': 'u', 'ू': 'oo',
    'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au', 'ृ': 'ri',
    'ं': 'n', 'ँ': 'n', 'ः': 'h', '्': ''
  }
  let out = ''
  let i = 0
  const source = String(text || '')
  while (i < source.length) {
    const three = source.slice(i, i + 3)
    const two = source.slice(i, i + 2)
    if (consonants[three]) {
      out += consonants[three]
      i += 3
      const matra = matras[source[i]]
      if (matra !== undefined) {
        out += matra
        i += 1
      } else if (source[i] !== '्') out += 'a'
      continue
    }
    if (consonants[two]) {
      out += consonants[two]
      i += 2
      const matra = matras[source[i]]
      if (matra !== undefined) {
        out += matra
        i += 1
      } else if (source[i] !== '्') out += 'a'
      continue
    }
    const ch = source[i]
    if (independents[ch]) {
      out += independents[ch]
      i += 1
      continue
    }
    if (consonants[ch]) {
      out += consonants[ch]
      i += 1
      const matra = matras[source[i]]
      if (matra !== undefined) {
        out += matra
        i += 1
      } else if (source[i] !== '्') out += 'a'
      continue
    }
    if (matras[ch] !== undefined) {
      out += matras[ch]
      i += 1
      continue
    }
    out += ch
    i += 1
  }
  return out
    .replace(/a(?=\s|[.,!?…]|$)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function contentType(file) {
  switch (path.extname(file)) {
    case '.html':
      return 'text/html; charset=utf-8'
    case '.js':
      return 'text/javascript; charset=utf-8'
    case '.css':
      return 'text/css; charset=utf-8'
    case '.svg':
      return 'image/svg+xml'
    case '.png':
      return 'image/png'
    case '.webmanifest':
      return 'application/manifest+json'
    default:
      return 'application/octet-stream'
  }
}

function serveStatic(res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const file = path.resolve(PUBLIC_DIR, relative)
  const fromRoot = path.relative(PUBLIC_DIR, file)
  if (fromRoot.startsWith('..') || path.isAbsolute(fromRoot)) {
    sendJson(res, 403, { error: 'Forbidden' })
    return
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    sendJson(res, 404, { error: 'Not found' })
    return
  }
  res.writeHead(200, { 'Content-Type': contentType(file), 'Cache-Control': 'no-cache' })
  fs.createReadStream(file).pipe(res)
}

async function handle(req, res) {
  const url = new URL(req.url || '/', `http://${HOST}`)

  if (req.method === 'GET' && url.pathname === '/api/playlists') {
    sendJson(res, 200, {
      playlists: playlists.map(({ ids, ...playlist }) => playlist)
    })
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/translate') {
    const text = (url.searchParams.get('q') || '').trim().slice(0, 500)
    const from = url.searchParams.get('from') === 'mr' ? 'mr' : 'en'
    if (!text) {
      sendJson(res, 400, { error: 'Missing text' })
      return
    }
    try {
      let hindi = ''
      const google = new URL('https://translate.googleapis.com/translate_a/single')
      google.searchParams.set('client', 'gtx')
      google.searchParams.set('sl', from)
      google.searchParams.set('tl', 'hi')
      google.searchParams.set('dt', 't')
      google.searchParams.set('q', text)
      const googleRes = await fetch(google, { signal: AbortSignal.timeout(12000) })
      if (googleRes.ok) {
        const payload = await googleRes.json()
        if (Array.isArray(payload?.[0])) {
          hindi = payload[0].map((part) => part?.[0] || '').join('').trim()
        }
      }
      if (!hindi) {
        const memory = new URL('https://api.mymemory.translated.net/get')
        memory.searchParams.set('q', text)
        memory.searchParams.set('langpair', `${from}|hi`)
        const memoryRes = await fetch(memory, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(12000)
        })
        if (memoryRes.ok) {
          const payload = await memoryRes.json()
          hindi = String(payload?.responseData?.translatedText || '').trim()
        }
      }
      if (!hindi) {
        sendJson(res, 502, { error: 'No translation returned' })
        return
      }
      const hinglish = toHinglish(hindi)
      sendJson(res, 200, { text: hinglish, hindi, hinglish, from, to: 'hinglish' })
    } catch {
      sendJson(res, 502, { error: 'Translation unavailable' })
    }
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/channels') {
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0)
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 80))
    const query = (url.searchParams.get('q') || '').slice(0, 100)
    const filters = {
      language: (url.searchParams.get('language') || '').slice(0, 40),
      quality: url.searchParams.get('quality') || '',
      exact: url.searchParams.get('exact') === '1'
    }
    const worldwide = url.searchParams.get('scope') === 'all'
    if (worldwide) {
      sendJson(res, 200, listChannels(playlists, query, offset, limit, true, filters))
      return
    }
    const playlist = playlists.find((item) => item.id === url.searchParams.get('playlist'))
    if (!playlist) {
      sendJson(res, 404, { error: 'Playlist not found' })
      return
    }
    sendJson(res, 200, listChannels([playlist], query, offset, limit, false, filters))
    return
  }

  if (req.method === 'POST' && url.pathname === '/api/session') {
    const raw = await readRequest(req)
    let body = {}
    try {
      body = raw ? JSON.parse(raw) : {}
    } catch {
      sendJson(res, 400, { error: 'Invalid request' })
      return
    }
    const created = createSession(body.id)
    if (!created.session) {
      sendJson(res, created.status || 400, { error: created.error })
      return
    }
    const { session } = created
    session.mode = await probeMode(session)
    sendJson(res, 200, {
      sessionId: session.id,
      mode: session.mode,
      src: `/media/${session.id}`,
      name: session.name,
      quality: session.quality
    })
    return
  }

  const mediaMatch = url.pathname.match(/^\/media\/([a-f0-9]{24})$/)
  if (req.method === 'GET' && mediaMatch) {
    const session = sessions.get(mediaMatch[1])
    if (!session) {
      sendJson(res, 404, { error: 'This playback session expired. Select the channel again.' })
      return
    }
    session.touched = Date.now()
    const requested = url.searchParams.get('u')
    let target = session.originUrl
    if (requested) {
      let parsed
      try {
        parsed = new URL(requested)
      } catch {
        sendJson(res, 400, { error: 'Invalid stream address' })
        return
      }
      const host = parsed.hostname.toLowerCase()
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        isBlockedHost(host) ||
        !session.hosts.has(host)
      ) {
        sendJson(res, 403, { error: 'That address is not part of the selected stream' })
        return
      }
      target = parsed.href
    }
    await proxyMedia(req, res, session, target)
    return
  }

  if (req.method === 'GET') {
    serveStatic(res, decodeURIComponent(url.pathname))
    return
  }

  sendJson(res, 405, { error: 'Method not allowed' })
}

function listen(port, attemptsLeft) {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      console.error(error)
      if (!res.headersSent) sendJson(res, 500, { error: 'Player error' })
    })
  })
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE' && attemptsLeft > 0) {
      listen(port + 1, attemptsLeft - 1)
      return
    }
    console.error(error)
    process.exit(1)
  })
  server.listen(port, HOST, () => {
    console.log(`IPTV player ready at http://${HOST}:${port}`)
    console.log(`${playlists.length} playlists, ${channels.size} streams`)
  })
}

setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000
  for (const [id, session] of sessions) {
    if (session.touched < cutoff) sessions.delete(id)
  }
}, 5 * 60 * 1000).unref()

buildCatalog()
loadLogos().finally(() => listen(PORT, process.env.PORT ? 0 : 10))
