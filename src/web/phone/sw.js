/*
 * The phone's helper for working where the signal is poor (a service worker).
 *
 * - An inspection, a tag or a wind reading is sent with a reference made when
 *   Save was pressed and the time by the phone's clock. With no signal, it is
 *   kept on the phone (IndexedDB) and sent by itself when there is signal,
 *   while the person who took it is signed in. The app records it at the time
 *   Save was pressed and says it came late (src/web/entry.ts).
 * - Nothing else is kept. Taking a tag off, approving a lift, and everything
 *   that depends on the records as they stand now, is done with signal.
 * - The tag, wind and inspection forms a person has opened are kept so that
 *   they open with no signal. They are deleted on signing out.
 *
 * Plain JavaScript, no libraries: the file is served as it is.
 */
'use strict'

const SHELL_CACHE = 'crane-shell-v2'
const FORM_CACHE = 'crane-forms-v1'
const SHELL = ['/app.css', '/outbox', '/outbox.js', '/page.js', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/apple-touch-icon.png']
const KEPT = { '/tag': 'tag', '/wind': 'wind reading', '/inspect': 'inspection' }
const FORM_PAGE = /^\/(tag|wind|inspect)$/
const DB_NAME = 'crane-outbox'

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL_CACHE && k !== FORM_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

// ── the outbox, kept in IndexedDB ────────────────────────────────────────────

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries', { keyPath: 'ref' })
      if (!db.objectStoreNames.contains('sent')) db.createObjectStore('sent', { keyPath: 'ref' })
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}
async function store(name, mode, work) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, mode)
    const result = work(tx.objectStore(name))
    tx.oncomplete = () => resolve(result && 'result' in result ? result.result : undefined)
    tx.onerror = () => reject(tx.error)
  })
}
const allOf = (name) => store(name, 'readonly', (s) => s.getAll())
const put = (name, value) => store(name, 'readwrite', (s) => s.put(value))
const remove = (name, key) => store(name, 'readwrite', (s) => s.delete(key))

async function tell(what) {
  for (const c of await self.clients.matchAll({ includeUncontrolled: true })) c.postMessage({ outbox: what })
}

// ── pages made here ──────────────────────────────────────────────────────────

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
function page(title, body, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><link rel="stylesheet" href="/app.css"></head>
<body><header class="top"><span class="brand"><strong>Crane Safety Ops</strong><span>No signal</span></span></header><main>${body}</main>
<footer class="rule">The rules decide; a person signs. The software clears no crane, certifies no person and approves no lift: the people named on each record do.</footer></body></html>`
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } })
}
const when = (iso) => new Date(iso).toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })

function keptPage(item) {
  const warning = {
    tag: '<p class="alert stop" role="alert">Until it is sent, the crane is <strong>not</strong> shown as stopped in the app, and nobody is told. The tag on the crane is what stops it: make sure it is in the cab (for one function, on that control where it is seen), and tell the operator and your supervisor now, by radio or in person.</p>',
    'wind reading': '<p class="alert warn" role="status">Until it is sent, the board does not have this reading. If the wind is over the crane’s limit, stop the lift and tell the operator and your supervisor now.</p>',
    inspection: '<p class="alert warn" role="status">Until it is sent, the inspection is not on the record and the board does not count it. If it found a hazard, tag the crane out and tell your supervisor now.</p>',
  }[item.what]
  return page(
    'Kept on this phone',
    `<section class="card"><h1>Kept on this phone, not sent yet</h1>
<p>There is no signal. The ${esc(item.what)}${item.crane ? ` for ${esc(item.crane)}` : ''} is kept on this phone with the time you pressed Save, ${esc(when(item.taken_at))}. It is sent by itself when there is signal, while you are signed in, and recorded as taken at that time (corrected if this phone's clock is off), marked as sent late.</p>
${warning}
<p><a href="/outbox">Outbox</a> · <a href="/tag">Tag out</a> · <a href="/wind">Wind</a></p></section>`,
    202,
  )
}

function notKeptPage() {
  return page(
    'Not recorded',
    `<section class="card"><h1>No signal: this was not recorded</h1>
<p class="alert stop" role="alert">Nothing was sent. Only an inspection, a tag-out or a wind reading is kept on this phone to send later. Taking a tag off, approving a lift, signing in to a briefing, and anything else that depends on the records as they stand now, is done with signal.</p>
<p><a href="/outbox">Outbox</a> · <a href="/tag">Tag out</a> · <a href="/wind">Wind</a></p></section>`,
    503,
  )
}

function noPage(url) {
  return page(
    'No signal',
    `<section class="card"><h1>No signal</h1>
<p>This page needs the records as they stand now, and this phone cannot reach them.</p>
<p>${FORM_PAGE.test(url.pathname) ? 'This form was not opened on this phone with signal, so it is not kept here. ' : ''}With no signal you can still tag a crane out, log the wind, and make an inspection whose form you opened with signal. They are kept on this phone and sent when there is signal.</p>
<p><a href="/tag">Tag out</a> · <a href="/wind">Wind</a> · <a href="/outbox">Outbox</a></p></section>`,
    503,
  )
}

// ── sending ──────────────────────────────────────────────────────────────────

function bodyOf(fields, urlencoded, csrf) {
  if (urlencoded) {
    const p = new URLSearchParams()
    for (const [k, v] of fields) if (typeof v === 'string') p.append(k, k === 'csrf' && csrf ? csrf : v)
    return p
  }
  const f = new FormData()
  for (const [k, v] of fields) f.append(k, k === 'csrf' && csrf && typeof v === 'string' ? csrf : v)
  return f
}

async function keepOrSend(request, path) {
  const urlencoded = (request.headers.get('content-type') || '').startsWith('application/x-www-form-urlencoded')
  const form = await request.formData()
  const fields = [...form.entries()]
  const ref = crypto.randomUUID()
  const taken_at = new Date().toISOString()
  try {
    return await fetch(path, {
      method: 'POST',
      body: bodyOf(fields, urlencoded),
      headers: { 'X-Entry-Ref': ref, 'X-Taken-At': taken_at },
      credentials: 'same-origin',
      redirect: 'manual',
      signal: AbortSignal.timeout(30000),
    })
  } catch {
    // No answer: kept, under the same reference, so that if the app did get it, sending it again records nothing twice.
    const item = { ref, path, what: KEPT[path], crane: form.get('crane') || null, taken_at, urlencoded, fields, account: form.get('taken_by') || null, state: 'waiting', note: null }
    await put('entries', item)
    if (self.registration.sync) self.registration.sync.register('outbox').catch(() => {})
    await tell('changed')
    return keptPage(item)
  }
}

let flushing = null
let lastFlush = 0
function flush() {
  if (!flushing) {
    lastFlush = Date.now()
    flushing = sendKept().finally(() => {
      flushing = null
    })
  }
  return flushing
}

async function sendKept() {
  const items = (await allOf('entries')).filter((i) => i.state !== 'refused').sort((a, b) => (a.taken_at < b.taken_at ? -1 : 1))
  if (!items.length) return
  let who
  try {
    const res = await fetch('/outbox/token', { credentials: 'same-origin', headers: { Accept: 'application/json' }, redirect: 'manual' })
    if (res.status !== 200) {
      for (const i of items) await put('entries', { ...i, state: 'signin', note: 'Sign in to send it.' })
      return tell('changed')
    }
    who = await res.json()
  } catch {
    return // still no signal
  }
  for (const i of items) {
    if (i.account !== who.account_id) {
      await put('entries', { ...i, state: 'other', note: 'Taken by someone else on this phone. It is sent when they sign in here.' })
      continue
    }
    let res
    try {
      res = await fetch(i.path, {
        method: 'POST',
        body: bodyOf(i.fields, i.urlencoded, who.csrf),
        headers: { 'X-Entry-Ref': i.ref, 'X-Taken-At': i.taken_at, 'X-Entry-Late': '1', 'X-Phone-Now': new Date().toISOString(), Accept: 'application/json' },
        credentials: 'same-origin',
        redirect: 'manual',
        signal: AbortSignal.timeout(60000),
      })
    } catch {
      break // the signal went again
    }
    const answer = await res.json().catch(() => null)
    if (res.status === 200 && answer && answer.ok) {
      await remove('entries', i.ref)
      await put('sent', { ref: i.ref, what: i.what, crane: i.crane, taken_at: i.taken_at, sent_at: new Date().toISOString(), message: answer.message, location: answer.location })
    } else if (res.status === 401 || res.status === 0 || res.type === 'opaqueredirect') {
      await put('entries', { ...i, state: 'signin', note: 'Sign in to send it.' })
      break
    } else if (res.status === 409) {
      await put('entries', { ...i, state: 'other', note: (answer && answer.error) || 'Taken by someone else on this phone.' })
    } else if (res.status >= 400 && res.status < 500) {
      await put('entries', { ...i, state: 'refused', note: (answer && answer.error) || `The app refused it (${res.status}).` })
    } else {
      break // the app is having trouble; try again later
    }
  }
  // Keep the last 20 sent, for the outbox to show.
  const sent = (await allOf('sent')).sort((a, b) => (a.sent_at < b.sent_at ? 1 : -1))
  for (const old of sent.slice(20)) await remove('sent', old.ref)
  await tell('changed')
}

async function keepForms(urls) {
  const cache = await caches.open(FORM_CACHE)
  let kept = 0
  for (const u of urls) {
    try {
      const res = await fetch(u, { credentials: 'same-origin', redirect: 'manual' })
      if (res.status === 200) {
        await cache.put(u, res)
        kept++
      }
    } catch {
      break
    }
  }
  await tell({ kept_forms: kept })
}

// ── the requests ─────────────────────────────────────────────────────────────

self.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  const path = url.pathname

  if (request.method === 'POST') {
    if (KEPT[path]) return event.respondWith(keepOrSend(request, path))
    if (path === '/logout')
      return event.respondWith(
        fetch(request).then((res) => {
          caches.delete(FORM_CACHE)
          return res
        }),
      )
    if (request.mode === 'navigate') return event.respondWith(fetch(request).catch(() => notKeptPage()))
    return
  }
  if (request.method !== 'GET') return

  if (SHELL.includes(path))
    return event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone()
            caches.open(SHELL_CACHE).then((c) => c.put(path, copy))
          }
          return res
        })
        .catch(() => caches.match(path).then((hit) => hit || noPage(url))),
    )

  if (request.mode !== 'navigate') return
  event.respondWith(
    fetch(request)
      .then((res) => {
        // Signal is back: send what is kept (not more than once a minute from here).
        if (Date.now() - lastFlush > 60000) event.waitUntil(flush())
        if (FORM_PAGE.test(path) && res.status === 200 && !res.redirected) {
          const copy = res.clone()
          event.waitUntil(caches.open(FORM_CACHE).then((c) => c.put(request.url, copy)))
        }
        return res
      })
      .catch(() => (FORM_PAGE.test(path) ? caches.open(FORM_CACHE).then((c) => c.match(request.url)) : Promise.resolve(undefined)).then((hit) => hit || noPage(url))),
  )
})

self.addEventListener('sync', (event) => {
  if (event.tag === 'outbox') event.waitUntil(flush())
})

self.addEventListener('message', (event) => {
  const m = event.data || {}
  if (m.do === 'send') event.waitUntil(flush())
  if (m.do === 'keep-forms' && Array.isArray(m.urls)) event.waitUntil(keepForms(m.urls.filter((u) => typeof u === 'string' && u.startsWith('/'))))
  if (m.do === 'forget' && typeof m.ref === 'string') event.waitUntil(remove('entries', m.ref).then(() => tell('changed')))
})
