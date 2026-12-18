/*
 * On every page: starts the phone's helper (sw.js), says when entries are
 * kept on this phone and not sent yet, asks it to send them when the signal
 * comes back, and warns before signing out with entries not sent.
 * Every page works without it.
 */
'use strict'
;(() => {
  if (!('serviceWorker' in navigator) || !('indexedDB' in window)) return
  navigator.serviceWorker.register('/sw.js').catch(() => {})

  const waiting = () =>
    new Promise((resolve) => {
      const req = indexedDB.open('crane-outbox', 1)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('entries', { keyPath: 'ref' })
        req.result.createObjectStore('sent', { keyPath: 'ref' })
      }
      req.onerror = () => resolve([])
      req.onsuccess = () => {
        const all = req.result.transaction('entries').objectStore('entries').getAll()
        all.onsuccess = () => resolve(all.result)
        all.onerror = () => resolve([])
      }
    })

  const note = document.getElementById('outbox-note')
  async function show() {
    const items = await waiting()
    if (!note) return
    if (!items.length) return void (note.hidden = true)
    const refused = items.filter((i) => i.state === 'refused').length
    note.hidden = false
    note.className = `alert ${refused ? 'stop' : 'warn'}`
    note.textContent = ''
    note.append(`${items.length} ${items.length === 1 ? 'entry is' : 'entries are'} kept on this phone${refused ? `, ${refused} refused by the app` : ', not sent yet'}. `)
    const a = document.createElement('a')
    a.href = '/outbox'
    a.textContent = 'Outbox'
    note.append(a)
  }
  const send = () => navigator.serviceWorker.ready.then((r) => r.active && r.active.postMessage({ do: 'send' }))

  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.outbox) show()
  })
  window.addEventListener('online', send)
  show()
  if (navigator.onLine) send()

  // Signing out with entries not sent: they stay on the phone, and are sent when the same person signs in again.
  for (const form of document.querySelectorAll('form[action="/logout"]')) {
    form.addEventListener('submit', async (e) => {
      if (form.dataset.confirmed) return
      e.preventDefault()
      const items = await waiting()
      if (!items.length || confirm(`${items.length} ${items.length === 1 ? 'entry is' : 'entries are'} kept on this phone and not sent. ${items.length === 1 ? 'It stays' : 'They stay'} here and ${items.length === 1 ? 'is' : 'are'} sent when the person who took ${items.length === 1 ? 'it' : 'them'} signs in again. Sign out?`)) {
        form.dataset.confirmed = '1'
        form.requestSubmit()
      }
    })
  }
})()
