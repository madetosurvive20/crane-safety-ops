/*
 * The outbox: what is kept on this phone to send, what the app refused and
 * why, and what was sent. Reads the phone's own store; asks the helper to send.
 */
'use strict'
;(() => {
  const root = document.getElementById('outbox')
  if (!('serviceWorker' in navigator) || !('indexedDB' in window)) {
    root.textContent = 'This phone’s browser cannot keep entries to send later. With no signal, write the entry down and enter it when there is signal.'
    return
  }
  navigator.serviceWorker.register('/sw.js').catch(() => {})

  // Putting the app on the home screen: the browser's own offer where it makes one (Android), the steps where it does not (iPhone).
  let offer = null
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault()
    offer = e
    render()
  })
  window.addEventListener('appinstalled', () => {
    offer = null
    render()
  })
  const standalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
  const iphone = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  const persisted = async () => (navigator.storage && navigator.storage.persisted ? navigator.storage.persisted() : false)

  const read = () =>
    new Promise((resolve) => {
      const req = indexedDB.open('crane-outbox', 1)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('entries', { keyPath: 'ref' })
        req.result.createObjectStore('sent', { keyPath: 'ref' })
      }
      req.onerror = () => resolve({ entries: [], sent: [] })
      req.onsuccess = () => {
        const tx = req.result.transaction(['entries', 'sent'])
        const e = tx.objectStore('entries').getAll()
        const s = tx.objectStore('sent').getAll()
        tx.oncomplete = () => resolve({ entries: e.result, sent: s.result })
        tx.onerror = () => resolve({ entries: [], sent: [] })
      }
    })
  const worker = () => navigator.serviceWorker.ready.then((r) => r.active)
  const when = (iso) => new Date(iso).toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
  const el = (tag, attrs, ...kids) => {
    const n = document.createElement(tag)
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v)
    n.append(...kids.filter((k) => k !== null && k !== undefined))
    return n
  }
  const STATE = { waiting: ['Waiting for signal', 'note'], signin: ['Sign in to send it', 'todo'], other: ['Someone else’s', 'note'], refused: ['Refused', 'stop'] }

  async function render() {
    const [{ entries, sent }, keepsIt] = await Promise.all([read(), persisted()])
    root.textContent = ''
    const kept = el('section', { class: 'card' }, el('h2', {}, 'Kept on this phone'))
    if (!entries.length) kept.append(el('p', { class: 'muted' }, 'Nothing is waiting to be sent.'))
    for (const i of entries.sort((a, b) => (a.taken_at < b.taken_at ? -1 : 1))) {
      const [label, cls] = STATE[i.state] || STATE.waiting
      const item = el(
        'article',
        { class: `crane ${i.state === 'refused' ? 'stop' : 'ok'}` },
        el('header', {}, el('h3', {}, `${i.what[0].toUpperCase()}${i.what.slice(1)}${i.crane ? `, ${i.crane}` : ''}`), el('span', { class: `badge ${cls}` }, label)),
        el('p', {}, `Save pressed ${when(i.taken_at)}.`),
        i.note ? el('p', { class: i.state === 'refused' ? 'bad-text' : 'muted' }, i.note) : null,
        i.what === 'tag' && i.state !== 'refused' ? el('p', { class: 'bad-text' }, 'Not shown as stopped in the app until it is sent. The tag on the crane is what stops it.') : null,
      )
      if (i.state === 'refused' || i.state === 'other') {
        const b = el('button', { type: 'button' }, 'Take it off this phone')
        b.addEventListener('click', async () => {
          if (!confirm(i.state === 'refused' ? 'The app did not record it. Take it off this phone? Enter it again if it still needs recording.' : 'It was taken by someone else on this phone and is not sent. Take it off this phone? Nothing of it will be recorded.')) return
          ;(await worker()).postMessage({ do: 'forget', ref: i.ref })
        })
        item.append(b)
      }
      kept.append(item)
    }
    const sendNow = el('button', { type: 'button', class: 'primary' }, 'Send now')
    sendNow.addEventListener('click', async () => (await worker()).postMessage({ do: 'send' }))
    if (entries.some((i) => i.state !== 'refused')) kept.append(sendNow)
    root.append(kept)

    const ready = el('section', { class: 'card' }, el('h2', {}, 'Ready for no signal'), el('p', { class: 'muted' }, 'Keep the tag-out, wind and inspection forms on this phone, so that they open where there is no signal. Do it with signal, before going out.'))
    const keep = el('button', { type: 'button' }, 'Keep the forms on this phone')
    const said = el('p', { class: 'muted', role: 'status' })
    keep.addEventListener('click', async () => {
      said.textContent = 'Keeping the forms…'
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {})
      try {
        const res = await fetch('/outbox/token', { headers: { Accept: 'application/json' }, redirect: 'manual' })
        if (res.status !== 200) return void (said.textContent = 'Sign in first, with signal.')
        ;(await worker()).postMessage({ do: 'keep-forms', urls: (await res.json()).forms })
      } catch {
        said.textContent = 'No signal now. Try again where there is.'
      }
    })
    ready.append(keep, said)
    root.append(ready)

    // What this phone does on its own, and what the person has to do.
    const phone = el('section', { class: 'card', id: 'this-phone' }, el('h2', {}, 'This phone'))
    const facts = el('ul', { class: 'list' })
    if (standalone()) facts.append(el('li', {}, 'Opened from the home screen.'))
    else if (offer) {
      const add = el('button', { type: 'button' }, 'Put the app on the home screen')
      add.addEventListener('click', async () => {
        offer.prompt()
        await offer.userChoice.catch(() => null)
        offer = null
        render()
      })
      facts.append(el('li', {}, 'The app can go on the home screen, and open from there like any other. ', add))
    } else if (iphone())
      facts.append(
        el('li', {}, 'To put the app on the home screen: in Safari, press Share, then Add to Home Screen. Sign in again in the app it adds: it does not share Safari’s sign-in. Use that app from then on.'),
      )
    else facts.append(el('li', {}, 'To put the app on the home screen, use the browser’s menu: Install app, or Add to Home screen.'))

    if (keepsIt) facts.append(el('li', {}, 'This phone keeps what is kept here until it is sent.'))
    else {
      const ask = el('button', { type: 'button' }, 'Ask this phone to keep them')
      ask.addEventListener('click', async () => {
        if (navigator.storage && navigator.storage.persist) await navigator.storage.persist().catch(() => false)
        render()
      })
      facts.append(
        el(
          'li',
          { class: 'bad-text' },
          iphone()
            ? 'This phone may clear what is kept here if it runs short of space, and Safari clears it after 7 days of use without opening the app. The app on the home screen is not cleared that way. Send what is kept as soon as there is signal. '
            : 'This phone may clear what is kept here if it runs short of space. Send what is kept as soon as there is signal. ',
          navigator.storage && navigator.storage.persist ? ask : null,
        ),
      )
    }
    facts.append(
      el(
        'li',
        {},
        'SyncManager' in window
          ? 'What is kept is sent by itself when there is signal, even with the app closed, while you are signed in.'
          : 'This phone does not send in the background. Open the app when there is signal: it sends what is kept as it opens.',
      ),
    )
    phone.append(facts)
    root.append(phone)

    if (sent.length) {
      const done = el('section', { class: 'card' }, el('h2', {}, 'Sent'))
      const list = el('ul', { class: 'list' })
      for (const s of sent.sort((a, b) => (a.sent_at < b.sent_at ? 1 : -1)))
        list.append(el('li', {}, `${s.what[0].toUpperCase()}${s.what.slice(1)}${s.crane ? `, ${s.crane}` : ''}: Save pressed ${when(s.taken_at)} by this phone's clock; sent ${when(s.sent_at)}. ${s.message || ''} `, s.location ? el('a', { href: s.location }, 'See it') : null))
      done.append(list)
      root.append(done)
    }
    root.dataset.ready = '1'
  }
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (!e.data || !e.data.outbox) return
    if (typeof e.data.outbox === 'object' && 'kept_forms' in e.data.outbox) {
      const said = root.querySelector('[role=status]')
      if (said) said.textContent = `${e.data.outbox.kept_forms} form${e.data.outbox.kept_forms === 1 ? '' : 's'} kept on this phone.`
      return
    }
    render()
  })
  render()
})()
