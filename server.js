import express from 'express'
import multer from 'multer'
import forge from 'node-forge'
import { PDFDocument, rgb, StandardFonts, degrees, PDFName, PDFString } from 'pdf-lib'
import { plainAddPlaceholder } from '@signpdf/placeholder-plain'
import { P12Signer } from '@signpdf/signer-p12'
import pkg from '@signpdf/signpdf'
import * as fs from 'fs'
import * as crypto from 'crypto'
import fontkit from '@pdf-lib/fontkit'
import QRCode from 'qrcode'
import { randomUUID } from 'crypto'
import verifyPDF from '@ninja-labs/verify-pdf'

const version = "v1.212"
const signpdf = pkg.default
const API_TOKEN = process.env.API_TOKEN
const BASE_URL = process.env.BASE_URL || 'https://localhost:3000'
const LOGO_SVG_URL = process.env.LOGO_SVG_URL || 'https://cocheteau.de/logo-cocheteau.svg'
const SIGNATURES_DIR = '/app/signatures'

if (!fs.existsSync(SIGNATURES_DIR)) fs.mkdirSync(SIGNATURES_DIR)

// Multer liefert originalname als Latin-1 → zurück nach UTF-8 und Umlaute zusammensetzen (NFC)
function fixFilename(name) {
  if (!name) return name
  // Enthält Zeichen > 255, ist der Name schon korrektes Unicode
  if ([...name].some(c => c.charCodeAt(0) > 255)) return name.normalize('NFC')
  const decoded = Buffer.from(name, 'latin1').toString('utf8')
  // Ungültiges UTF-8 → Name war nicht verfälscht, nur normalisieren
  if (decoded.includes('\uFFFD')) return name.normalize('NFC')
  return decoded.normalize('NFC')
}

// Zugriffsprotokoll: eine Zeile (JSON) pro Aufruf des Prüflinks
function logAccess(docId, req, via) {
  const entry = {
    ts: new Date().toISOString(),
    ip: req.ip,
    ua: req.headers['user-agent'] || '',
    lang: req.headers['accept-language'] || '',
    via,
  }
  fs.appendFile(`${SIGNATURES_DIR}/${docId}.access.jsonl`, JSON.stringify(entry) + '\n', () => {})
}

function readAccessLog(docId) {
  const p = `${SIGNATURES_DIR}/${docId}.access.jsonl`
  if (!fs.existsSync(p)) return []
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).reverse()
}

const app = express()
// Hinter einem Reverse Proxy (nginx, Traefik, ...) liefert req.ip sonst nur die Proxy-IP
app.set('trust proxy', true)
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } })

// API Token Middleware – /verify ist öffentlich
app.use((req, res, next) => {
  if (req.path.startsWith('/verify')) return next()
  const token = req.headers['x-api-token']
  if (!token || token !== API_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized' })
  }
  next()
})

// Signatur speichern
function saveSignature(hash, meta, filename, signers = null) {
  const data = {
    ...meta,
    signed_at: new Date().toISOString(),
    filename,
    ...(signers ? { multi: true, signers } : {}),
  }
  fs.writeFileSync(`${SIGNATURES_DIR}/${hash}.json`, JSON.stringify(data, null, 2))
}

// Signatur laden (repariert dabei auch alte, falsch gespeicherte Dateinamen)
function loadSignature(hash) {
  const path = `${SIGNATURES_DIR}/${hash}.json`
  if (!fs.existsSync(path)) return null
  const data = JSON.parse(fs.readFileSync(path))
  if (data.filename) data.filename = fixFilename(data.filename)
  return data
}

// Verify-Seite
app.get('/verify', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>PDF Signatur prüfen</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f5f5f5; color: #333; }
    .container { max-width: 680px; margin: 48px auto; padding: 0 24px; }
    h1 { font-size: 22px; font-weight: 600; margin-bottom: 8px; }
    .subtitle { color: #666; font-size: 14px; margin-bottom: 32px; }
    .dropzone {
      border: 2px dashed #ccc; border-radius: 12px; padding: 48px 24px;
      text-align: center; background: #fff; cursor: pointer; transition: border-color 0.2s;
    }
    .dropzone:hover, .dropzone.drag { border-color: #0071e3; }
    .dropzone input { display: none; }
    .dropzone svg { margin-bottom: 12px; color: #999; }
    .dropzone p { color: #666; font-size: 14px; }
    .dropzone strong { color: #0071e3; }
    .result { border-radius: 12px; overflow: hidden; background: #fff; }
    .result-header { padding: 20px 24px; display: flex; align-items: center; gap: 12px; }
    .result-header.valid { background: #e6f4ea; }
    .result-header.invalid { background: #fce8e6; }
    .result-header.warning { background: #fff3e0; }
    .result-header.warning .icon { color: #e65100; }
    .result-header .icon { font-size: 28px; }
    .result-header .title { font-size: 17px; font-weight: 600; }
    .result-header .subtitle { font-size: 13px; color: #555; margin-top: 2px; }
    .result-body { padding: 0 24px 24px; }
    .section { margin-top: 20px; }
    .section-title { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; color: #999; margin-bottom: 8px; }
    .row { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #f0f0f0; font-size: 14px; }
    .row:last-child { border-bottom: none; }
    .row .label { color: #666; }
    .row .value { font-weight: 500; text-align: right; max-width: 60%; word-break: break-all; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 100px; font-size: 12px; font-weight: 500; }
    .badge.ses { background: #e8eaf6; color: #3949ab; }
    .loading { text-align: center; padding: 32px; color: #666; font-size: 14px; display: none; }
    .result-layout { display: none; margin-top: 24px; gap: 24px; align-items: flex-start; }
    .result-layout.visible { display: flex; }
    .preview-col { flex: 0 0 280px; }
    .preview-col a { display: block; border-radius: 12px; overflow: hidden; box-shadow: 0 2px 12px rgba(0,0,0,0.12); transition: box-shadow 0.2s; cursor: pointer; }
    .preview-col a:hover { box-shadow: 0 4px 20px rgba(0,0,0,0.2); }
    .preview-col canvas { display: block; width: 100%; height: auto; }
    .preview-hint { text-align: center; font-size: 11px; color: #aaa; margin-top: 6px; }
    .report-col { flex: 1; min-width: 0; }
    @media (max-width: 700px) {
      .result-layout.visible { flex-direction: column; }
      .preview-col { flex: none; width: 100%; }
    }
  </style>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"></script>
</head>
<body>
<div class="container">
  <center><object type="image/svg+xml"
    data="${LOGO_SVG_URL}"
    role="img"
    style="pointer-events:none;width:140px"></object> </center>
    <br/>
  <h1>PDF Signatur prüfen</h1>
  <p class="subtitle">Wähle ein signiertes PDF – die Prüfung erfolgt lokal in deinem Browser.</p>
  <div class="loading" id="loading">Prüfe Signatur…</div>
  <div class="result-layout" id="resultLayout">
    <div class="preview-col" id="previewCol" style="display:none">
      <a id="previewLink" target="_blank">
        <canvas id="previewCanvas"></canvas>
      </a>
      <p class="preview-hint" id="previewHint">Klicken zum Öffnen</p>
    </div>
    <div class="report-col">
      <div class="result" id="result">
        <div class="result-header" id="resultHeader">
          <div class="icon" id="resultIcon"></div>
          <div>
            <div class="title" id="resultTitle"></div>
            <div class="subtitle" id="resultSubtitle"></div>
          </div>
        </div>
        <div class="result-body" id="resultBody"></div>
      </div>
    </div>
  </div>
  <p style="margin-top:4px;font-size:12px;color:#aaa" align="right">© cocheteau's PDF signer ${version} &nbsp;</p>
</div>
  <div class="dropzone" id="dropzone" style="margin-top:24px">
    <input type="file" id="fileInput" accept="application/pdf">
    <svg width="40" height="40" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5"
        d="M9 13h6m-3-3v6m5 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/>
    </svg>
    <p><strong>PDF auswählen</strong> oder hierher ziehen</p>
    <p style="margin-top:4px;font-size:12px;color:#aaa">Das Dokument verlässt deinen Browser nicht</p>
  </div>
<script>
const dropzone = document.getElementById('dropzone')
const fileInput = document.getElementById('fileInput')
const loading  = document.getElementById('loading')
const result   = document.getElementById('result')

// HTML-Escaping für Werte, die per innerHTML eingefügt werden
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
}

// Kurzbeschreibung des Browsers aus dem User-Agent
function shortUA(ua) {
  ua = ua || ''
  const b = ua.includes('Edg/') ? 'Edge' : ua.includes('Chrome/') ? 'Chrome' : ua.includes('Firefox/') ? 'Firefox' : ua.includes('Safari/') ? 'Safari' : 'Browser?'
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : ua.includes('Android') ? 'Android' : ua.includes('Windows') ? 'Windows' : ua.includes('Mac OS X') ? 'macOS' : ua.includes('Linux') ? 'Linux' : ''
  return b + (os ? ' / ' + os : '')
}

function renderAccessLog(rows) {
  const items = rows.length
    ? rows.map(r => \`<div class="row"><span class="label">\${new Date(r.ts).toLocaleString('de-DE')}</span><span class="value" style="font-size:12px">\${esc(r.ip)}<br>\${esc(shortUA(r.ua))}</span></div>\`).join('')
    : '<p style="font-size:14px;color:#888">Noch keine Zugriffe</p>'
  document.getElementById('resultBody').insertAdjacentHTML('beforeend',
    \`<div class="section"><div class="section-title">Prüfprotokoll (\${rows.length})</div>\${items}</div>\`)
}

dropzone.addEventListener('click', () => fileInput.click())
dropzone.addEventListener('dragover', e => { e.preventDefault(); dropzone.classList.add('drag') })
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag'))
dropzone.addEventListener('drop', e => { e.preventDefault(); dropzone.classList.remove('drag'); handleFile(e.dataTransfer.files[0]) })
fileInput.addEventListener('change', () => handleFile(fileInput.files[0]))

let currentFile = null
const isDE = navigator.language.toLowerCase().startsWith('de')

// Auto-load wenn ?id= Parameter vorhanden
async function autoLoadFromId() {
  const urlParams = new URLSearchParams(window.location.search)
  const autoId = urlParams.get('id')
  if (!autoId) return

  document.getElementById('loading').style.display = 'block'
  try {
    const showLog = urlParams.get('log') === 'true'
    const resp = await fetch('/verify/check?hash=' + autoId + (showLog ? '&log=true' : ''))
    const data = await resp.json()
    document.getElementById('loading').style.display = 'none'
    document.getElementById('resultLayout').classList.add('visible')

    // PDF Vorschau laden
    try {
      pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js'
      const pdfJsDoc = await pdfjsLib.getDocument('/verify/pdf/' + autoId).promise
      const pg = await pdfJsDoc.getPage(1)
      const vp = pg.getViewport({ scale: 2 })
      const cv = document.getElementById('previewCanvas')
      cv.height = vp.height; cv.width = vp.width
      await pg.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise
      document.getElementById('previewLink').href = '/verify/pdf/' + autoId
      document.getElementById('previewLink').target = '_blank'
      document.getElementById('previewCol').style.display = 'block'
      document.getElementById('previewHint').textContent = isDE ? 'Klicken zum Öffnen' : 'Click to open'
    } catch(e) {}

    console.log('autoLoad data:', JSON.stringify(data))
    console.log('header el:', document.getElementById('resultHeader'))
    showReport(data)
    if (showLog && data.access_log) renderAccessLog(data.access_log)
  } catch(e) {
    console.log('autoLoad error:', e)
    document.getElementById('loading').style.display = 'none'
  }
}

async function handleFile(file) {
  if (!file || file.type !== 'application/pdf') return
  currentFile = file
  loading.style.display = 'block'
  document.getElementById('resultLayout').classList.remove('visible')
  document.getElementById('previewCol').style.display = 'none'

  // PDF Vorschau rendern
  try {
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js'
    const objectUrl = URL.createObjectURL(file)
    document.getElementById('previewLink').href = objectUrl
    document.getElementById('previewLink').target = '_blank'
    const pdfJsDoc = await pdfjsLib.getDocument(objectUrl).promise
    const pg = await pdfJsDoc.getPage(1)
    const vp = pg.getViewport({ scale: 2 })
    const cv = document.getElementById('previewCanvas')
    cv.height = vp.height; cv.width = vp.width
    await pg.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise
    document.getElementById('previewCol').style.display = 'block'
    document.getElementById('previewHint').textContent = isDE ? 'Klicken zum Öffnen' : 'Click to open'
  } catch(e) {}

  const buffer = await file.arrayBuffer()
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer)
  const hash = Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2,'0')).join('')

  const resp = await fetch('/verify/check?hash=' + hash)
  const data = await resp.json()

  loading.style.display = 'none'
  document.getElementById('resultLayout').classList.add('visible')
  showReport(data)
}

function showReport(data) {
  console.log('showReport called, valid:', data.valid, 'multi:', data.multi)
  const header = document.getElementById('resultHeader')
  console.log('header element:', header)
  const icon   = document.getElementById('resultIcon')
  const title  = document.getElementById('resultTitle')
  const sub    = document.getElementById('resultSubtitle')
  const body   = document.getElementById('resultBody')

  function certSection(m, label) {
    return \`
      <div class="section">
        <div class="section-title">\${label}</div>
        <div class="row"><span class="label">Name</span><span class="value">\${esc(m.signer)}</span></div>
        <div class="row"><span class="label">Aussteller</span><span class="value">\${esc(m.issuer)}</span></div>
        <div class="row"><span class="label">Seriennummer</span><span class="value">\${esc(m.serial)}</span></div>
        <div class="row"><span class="label">Gültig von</span><span class="value">\${new Date(m.cert_from).toLocaleDateString('de-DE')}</span></div>
        <div class="row"><span class="label">Gültig bis</span><span class="value">\${new Date(m.cert_to).toLocaleDateString('de-DE')}</span></div>
        <div class="row"><span class="label">Fingerprint</span><span class="value" style="font-size:11px">\${esc(m.fingerprint)}</span></div>
      </div>\`
  }

  if (data.valid) {
    header.className = 'result-header valid'
    icon.textContent = '✅'
    title.textContent = 'Signatur gültig'
    sub.textContent = 'Das Dokument wurde nicht verändert.'

    let signersHtml = ''
    if (data.multi && data.signers) {
      data.signers.forEach((s, i) => { signersHtml += certSection(s, \`Unterzeichner \${i + 1}\`) })
    } else {
      signersHtml = certSection(data, 'Unterzeichner')
    }

    body.innerHTML = \`
      <div class="section">
        <div class="section-title">Dokument</div>
        <div class="row"><span class="label">Datei</span><span class="value">\${esc(data.filename)}</span></div>
        <div class="row"><span class="label">Signiert am</span><span class="value">\${new Date(data.signed_at).toLocaleString('de-DE')}</span></div>
      </div>
      \${signersHtml}
      <div class="section">
        <div class="section-title">Vertrauensniveau</div>
        <div class="row"><span class="label">Signaturtyp</span><span class="value">PKCS#7 detached</span></div>
        <div class="row"><span class="label">Trust Level</span><span class="value"><span class="badge ses">SES</span></span></div>
        <div class="row"><span class="label">Algorithmus</span><span class="value">SHA-256 / RSA</span></div>
      </div>\`
  } else {
    header.className = 'result-header warning'
    icon.innerHTML = '<span style="font-size:28px;color:#e65100">?</span>'
    title.textContent = 'Signatur nicht in Datenbank gefunden'
    sub.textContent = 'Der Hash dieses Dokuments wurde nicht gefunden.'
    body.innerHTML = \`
      <div class="section">
        <div class="section-title">Erweiterte Prüfung</div>
        <p style="font-size:14px;color:#555;margin-top:12px;line-height:1.5">
          Für eine kryptografische Prüfung muss das PDF-Dokument hochgeladen werden.
          Das Dokument wird nur zur Prüfung verwendet und nicht gespeichert.
        </p>
        <button id="uploadBtn" onclick="uploadVerify(currentFile)" style="
          margin-top:16px; padding:10px 20px; background:#0071e3; color:#fff;
          border:none; border-radius:8px; font-size:14px; cursor:pointer; width:100%">
          PDF hochladen und kryptografisch prüfen
        </button>
      </div>\`
  }
}

async function uploadVerify(file) {
  if (!file) return
  const btn = document.getElementById('uploadBtn')
  btn.textContent = 'Prüfe…'
  btn.disabled = true

  const formData = new FormData()
  formData.append('pdf', file)

  try {
    const resp = await fetch('/verify/upload', { method: 'POST', body: formData })
    const data = await resp.json()

    const header = document.getElementById('resultHeader')
    const icon   = document.getElementById('resultIcon')
    const title  = document.getElementById('resultTitle')
    const sub    = document.getElementById('resultSubtitle')
    const body   = document.getElementById('resultBody')

    if (data.verified) {
      header.className = 'result-header valid'
      icon.textContent = '✅'
      title.textContent = 'Signatur kryptografisch gültig'
      sub.textContent = 'Das Dokument wurde nicht verändert.'
    } else {
      header.className = 'result-header invalid'
      icon.textContent = '❌'
      title.textContent = 'Signatur ungültig'
      sub.textContent = 'Das Dokument wurde möglicherweise verändert.'
    }

    // Deduplizieren: Signaturen mit demselben Namen zusammenfassen
    const uniqueSigs = []
    const seen = new Set()
    if (data.signatures) {
      data.signatures.forEach(sig => {
        const name = sig.meta?.signatureMeta?.name || '–'
        if (!seen.has(name)) {
          seen.add(name)
          uniqueSigs.push(sig)
        }
      })
    }

    let sigsHtml = ''
    uniqueSigs.forEach((sig, i) => {
      const meta = sig.meta?.signatureMeta || {}
      const cert = sig.meta?.certs?.[0] || {}
      sigsHtml += \`
        <div class="section">
          <div class="section-title">Unterzeichner\${uniqueSigs.length > 1 ? ' ' + (i + 1) : ''}</div>
          <div class="row"><span class="label">Name</span><span class="value">\${esc(meta.name || '–')}</span></div>
          <div class="row"><span class="label">Grund</span><span class="value">\${esc(meta.reason || '–')}</span></div>
          <div class="row"><span class="label">Ort</span><span class="value">\${esc(meta.location || '–')}</span></div>
          <div class="row"><span class="label">Aussteller</span><span class="value">\${esc(cert.issuedBy?.commonName || '–')}</span></div>
          <div class="row"><span class="label">Ausgestellt an</span><span class="value">\${esc(cert.issuedTo?.commonName || '–')}</span></div>
          <div class="row"><span class="label">Gültig bis</span><span class="value">\${cert.validityPeriod?.notAfter ? new Date(cert.validityPeriod.notAfter).toLocaleDateString('de-DE') : '–'}</span></div>
        </div>\`
    })

    body.innerHTML = \`
      <div class="section">
        <div class="section-title">Prüfergebnis</div>
        <div class="row"><span class="label">Integrität</span><span class="value">\${data.integrity ? '✅ Unverändert' : '❌ Verändert'}</span></div>
        <div class="row"><span class="label">Authentizität</span><span class="value">\${data.authenticity ? '✅ Gültig' : '⚠️ Nicht verifizierbar'}</span></div>
        <div class="row"><span class="label">Zertifikat abgelaufen</span><span class="value">\${data.expired ? '⚠️ Ja' : '✅ Nein'}</span></div>
      </div>
      \${sigsHtml}
      <div class="section" style="margin-top:16px">
        <p style="font-size:11px;color:#aaa">
          Kryptografische Prüfung – Zertifikat nicht gegen öffentliche Trustliste geprüft.
        </p>
      </div>\`
  } catch (err) {
    document.getElementById('resultBody').innerHTML = \`<p style="color:red;padding:16px">\${esc(err.message)}</p>\`
  }
}

document.addEventListener('DOMContentLoaded', autoLoadFromId)
</script>

</body>
</html>`)
})

// Hash-Prüfung API
app.get('/verify/check', (req, res) => {
  const lookup = String(req.query.hash || req.query.id || '')
  // Prüft das Format und verhindert Path-Traversal (lookup wird als Dateiname verwendet)
  if (!/^[a-f0-9-]{8,64}$/i.test(lookup)) return res.status(400).json({ error: 'Hash oder ID fehlt' })
  const showLog = req.query.log === 'true'

  // Mit log=true: Protokoll mitliefern, der Aufruf selbst wird nicht protokolliert
  const respond = (docId, data, via) => {
    if (showLog) return res.json({ valid: true, ...data, access_log: readAccessLog(docId) })
    logAccess(docId, req, via)
    res.json({ valid: true, ...data })
  }

  const data = loadSignature(lookup)
  if (data) return respond(lookup, data, 'link')

  // Fallback: search by full hash in all JSON files
  if (lookup.length === 64) {
    const files = fs.readdirSync(SIGNATURES_DIR).filter(f => f.endsWith('.json'))
    for (const file of files) {
      const entry = JSON.parse(fs.readFileSync(`${SIGNATURES_DIR}/${file}`))
      if (entry.hash === lookup) {
        if (entry.filename) entry.filename = fixFilename(entry.filename)
        return respond(file.replace(/\.json$/, ''), entry, 'file-hash')
      }
    }
  }
  res.json({ valid: false })
})

// Upload-basierte Verifikation
app.post('/verify/upload', upload.single('pdf'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Keine PDF-Datei empfangen' })
    const result = verifyPDF(req.file.buffer)
    res.json(result)
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message })
  }
})

// Signiertes PDF abrufen
app.get('/verify/pdf/:id', (req, res) => {
  const id = req.params.id.replace(/[^a-f0-9\-]/g, '')
  const pdfPath = `${SIGNATURES_DIR}/${id}.pdf`
  if (!fs.existsSync(pdfPath)) return res.status(404).json({ error: 'PDF nicht gefunden' })
  res.set('Content-Type', 'application/pdf')
  res.sendFile(pdfPath)
})

function getCNFromP12(p12Buffer, passphrase) {
  const p12Asn1 = forge.asn1.fromDer(p12Buffer.toString('binary'))
  const p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, passphrase)
  const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })
  const cert = certBags[forge.pki.oids.certBag][0].cert
  const cn = cert.subject.getField('CN')
  return cn ? cn.value : 'Unbekannt'
}

function getCertMetadata(p12Buffer, passphrase) {
  const p12Asn1 = forge.asn1.fromDer(p12Buffer.toString('binary'))
  const p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, passphrase)
  const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })
  const cert = certBags[forge.pki.oids.certBag][0].cert
  const cn       = cert.subject.getField('CN')
  const issuerCN = cert.issuer.getField('CN')
  const der      = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes()
  const fingerprint = crypto.createHash('sha256').update(Buffer.from(der, 'binary')).digest('hex')
    .match(/.{2}/g).join(':')
  return {
    signer:      cn ? cn.value : 'Unbekannt',
    issuer:      issuerCN ? issuerCN.value : 'Unbekannt',
    serial:      cert.serialNumber,
    cert_from:   cert.validity.notBefore.toISOString(),
    cert_to:     cert.validity.notAfter.toISOString(),
    fingerprint,
  }
}

async function addSignatureFooter(pdfBuffer, signerNames, lang, pos, hash = '') {
  const pdfDoc = await PDFDocument.load(pdfBuffer)
  pdfDoc.registerFontkit(fontkit)
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica)
  const pages = pdfDoc.getPages()
  const signedAt = new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin' })
  let signedAt2 = signedAt
  const signedAtEN = new Date().toLocaleString('en-EN', { timeZone: 'Europe/Berlin' })
  let signedAtEN2 = signedAtEN

  let signerName = signerNames[0]
  let signerName2 = ""
  let signedMessage2 = "" 

  var signedMessage = `PDF digital signiert von ${signerName} am ${signedAt}`
  if (lang == "en") {
    signedMessage = `PDF digitally signed by ${signerName} on ${signedAtEN}`
  }

  if (signerNames.length > 1) {
    await new Promise(resolve => setTimeout(resolve, 1000))
    signedAt2 = new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' })
    signedAtEN2 = new Date().toLocaleString('en-GB', { timeZone: 'Europe/Berlin', dateStyle: 'short', timeStyle: 'short' })
    signerName2 = signerNames[1]
    signedMessage2 = `PDF digital signiert von ${signerName2} am ${signedAt2}`
    if (lang == "en") {
      signedMessage2 = `PDF digitally signed by ${signerName2} on ${signedAtEN2}`
    }
  }

  // QR Code generieren – URL enthält hash falls vorhanden
  const verifyUrl = hash ? `${BASE_URL}/verify?id=${hash}` : `${BASE_URL}/verify`
  const qrBuffer = await QRCode.toBuffer(verifyUrl, { width: 100, margin: 1, errorCorrectionLevel: 'L' })
  const qrImage  = await pdfDoc.embedPng(qrBuffer)
  const qrSize   = 24

    var checkMessage = '    Signatur prüfbar in Adobe Acrobat'
    var linkPrefix = '      oder '
    var linkWord = verifyUrl
    if (lang == "en") {
      checkMessage = 'Signature verifiable in Adobe Acrobat'
      linkPrefix = '      or '
      //linkWord = 'link'
    }

    
  let pageCounter = 0
  for (const page of pages) {
    const { width, height } = page.getSize()

    let hXstart = width * 0.0675
    let hYstart = width * 0.035
    let offsetXsignedMessage = qrSize + 6
    //let offsetXcheckMessage = 400
    
    let offsetXline = offsetXsignedMessage
    let offsetYsignedMessage = 1
    let offsetYcheckMessage = 1
    let offsetYline = 8
    let rotationDegrees = 0
    let lineXend = width - hXstart
    let lineYend = hYstart + offsetYline
    let checkMessageOpacity = 1
    let hXstart2 = hXstart
    let hYstart2 = hYstart - 9.6
    let offsetXsignedMessage2 = offsetXsignedMessage
    let offsetYsignedMessage2 = offsetYsignedMessage
    let qrCodeXOffset = 0
    let qrCodeYOffset = 12
    let prefixWidth = font.widthOfTextAtSize(linkPrefix, 5)
    let linkWordWidth = font.widthOfTextAtSize(linkWord, 5)
    let offsetXcheckMessage = width-100-linkWordWidth
    let linkX = hXstart + offsetXcheckMessage 
    let linkY = hYstart + offsetYcheckMessage - 8
    let linkLineX = hXstart + offsetXcheckMessage + prefixWidth
    let linkLineY = hYstart + offsetYcheckMessage - 8
    let linkLineXStart = linkLineX
    let linkLineYStart = linkLineY - 1
    let linkLineXEnd = linkLineX + linkWordWidth
    let linkLineYEnd = linkLineY - 1


    if (pos == "left") {
      hXstart = width * 0.038
      hYstart = height * 0.15
      offsetYsignedMessage = qrSize + 6
      offsetYcheckMessage = 405
      offsetYline = offsetYsignedMessage
      offsetXsignedMessage = -3
      offsetXcheckMessage = -3
      //offsetXline = -8
        offsetXline = +10
      lineXend = hXstart + offsetXline
      lineYend = height - hYstart + 50
      rotationDegrees = 90
      hXstart2 = hXstart + 9.6
      hYstart2 = hYstart
      offsetXsignedMessage2 = offsetXsignedMessage
      offsetYsignedMessage2 = offsetYsignedMessage
      qrCodeXOffset = 12
      qrCodeYOffset = 0
      linkX = hXstart + offsetXcheckMessage + 8
      linkY = hYstart + offsetYcheckMessage 
      linkLineX = hXstart + offsetXcheckMessage + 8
      linkLineY = hYstart + offsetYcheckMessage + prefixWidth
      linkLineXStart = linkLineX +1
      linkLineYStart = linkLineY
      linkLineXEnd = linkLineX + 1 
      linkLineYEnd = linkLineY + linkWordWidth
    }

    if (pos == "no") checkMessageOpacity = 0

    if (pos != "no") {
      // QR Code
      page.drawImage(qrImage, {
        x: hXstart + qrCodeXOffset,
        //y: hYstart - 2,
        y: hYstart - qrCodeYOffset,
        width: qrSize,
        height: qrSize,
        rotate: degrees(rotationDegrees),
      })

      // Klickbarer Link über dem QR Code
      const linkAnnotation = pdfDoc.context.obj({
        Type: PDFName.of('Annot'),
        Subtype: PDFName.of('Link'),
        Rect: [hXstart, hYstart - 2, hXstart + qrSize, hYstart - 2 + qrSize],
        Border: [0, 0, 0],
        A: {
          Type: PDFName.of('Action'),
          S: PDFName.of('URI'),
          //URI: PDFName.of(`${BASE_URL}/verify`),
          URI: PDFString.of(verifyUrl),
        },
      })
      const linkRef = pdfDoc.context.register(linkAnnotation)
      const annots = page.node.get(PDFName.of('Annots'))
      if (annots) {
        annots.push(linkRef)
      } else {
        page.node.set(PDFName.of('Annots'), pdfDoc.context.obj([linkRef]))
      }

      page.drawLine({
        start: { x: hXstart + offsetXline, y: hYstart + offsetYline },
        end: { x: lineXend, y: lineYend },
        thickness: 0.5,
        color: rgb(0.6, 0.6, 0.6),
      })

      page.drawText(signedMessage, {
        x: hXstart + offsetXsignedMessage,
        y: hYstart + offsetYsignedMessage,
        size: 7,
        font,
        color: rgb(0.2, 0.2, 0.2),
        rotate: degrees(rotationDegrees),
      })

      if (signerName2.length > 0) {
        page.drawText(signedMessage2, {
          x: hXstart2 + offsetXsignedMessage2,
          y: hYstart2 + offsetYsignedMessage2,
          size: 7,
          font,
          color: rgb(0.2, 0.2, 0.2),
          rotate: degrees(rotationDegrees),
        })
      }
    }

    page.drawText(checkMessage, {
      x: hXstart + offsetXcheckMessage,
      y: hYstart + offsetYcheckMessage,
      size: 7,
      font,
      color: rgb(0.5, 0.5, 0.5),
      rotate: degrees(rotationDegrees),
      opacity: checkMessageOpacity,
    })

    // "oder über diesen Link" – eine Zeile tiefer
    page.drawText(linkPrefix, {
      x: linkX,
      y: linkY,
      size: 5,
      font,
      color: rgb(0.5, 0.5, 0.5),
      rotate: degrees(rotationDegrees),
      opacity: checkMessageOpacity,
    })

    // "Link" als unterstrichener Text
    page.drawText(linkWord, {
      x: linkLineX,
      y: linkLineY,
      size: 5,
      font,
      color: rgb(0.1, 0.4, 0.9),
      rotate: degrees(rotationDegrees),
      opacity: checkMessageOpacity,
    })

    // Unterstrich unter "Link"
    page.drawLine({
      start: { x: linkLineXStart, y: linkLineYStart },
      end:   { x: linkLineXEnd, y: linkLineYEnd },
      thickness: 0.5,
      color: rgb(0.1, 0.4, 0.9),
      opacity: checkMessageOpacity,
    })

    // Klickbare Link-Annotation
    const linkAnnotation2 = pdfDoc.context.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Link'),
      Rect: [linkX, linkLineY - 2, linkX + linkWordWidth, linkLineY + 7],
      Border: [0, 0, 0],
      A: {
        Type: PDFName.of('Action'),
        S: PDFName.of('URI'),
        URI: PDFString.of(verifyUrl),
      },
    })
    const linkRef2 = pdfDoc.context.register(linkAnnotation2)
    const annots2 = page.node.get(PDFName.of('Annots'))
    if (annots2) {
      annots2.push(linkRef2)
    } else {
      page.node.set(PDFName.of('Annots'), pdfDoc.context.obj([linkRef2]))
    }

    pageCounter = pageCounter + 1
  }

  pdfDoc.setProducer('https://github.com/emsi76/node-js_pdf-signer ' + version)
  return Buffer.from(await pdfDoc.save({ useObjectStreams: false }))
}

app.post('/sign', upload.single('pdf'), async (req, res) => {
  try {
    const p12Url = req.body.p12_url
    const p12Passphrase = req.body.p12_passphrase
    const token = req.body.token
    let lang = req.body.lang
    let pos = req.body.pos

    if (!p12Url || !p12Passphrase || !token) {
      return res.status(400).json({ error: 'p12_url, p12_passphrase und token erforderlich' })
    }
    if (!lang) lang = "de"
    if (!pos) pos = "no"
    if (!req.file) {
      return res.status(400).json({ error: 'Keine PDF-Datei empfangen' })
    }

    const response = await fetch(p12Url, {
      method: "GET",
      headers: { "Authorization": token, "Accept": "application/vnd.github.raw" },
    })
    if (!response.ok) throw new Error(`P12 laden fehlgeschlagen: ${response.status}`)
    const p12Buffer = Buffer.from(await response.arrayBuffer())

    const meta = getCertMetadata(p12Buffer, p12Passphrase)
    const signerNames = [meta.signer]

    const docId = randomUUID()
    const pdfWithFooter = await addSignatureFooter(req.file.buffer, signerNames, lang, pos, docId)
    const pdfWithPlaceholder = plainAddPlaceholder({
      pdfBuffer: pdfWithFooter,
      reason: 'Digitale Signatur',
      name: meta.signer,
      location: 'Deutschland',
    })

    const signer = new P12Signer(p12Buffer, { passphrase: p12Passphrase })
    const signedPdf = await signpdf.sign(pdfWithPlaceholder, signer)

    // Hash + Metadaten speichern
    const hash = crypto.createHash('sha256').update(signedPdf).digest('hex')
    saveSignature(docId, { ...meta, hash }, fixFilename(req.file.originalname))
    fs.writeFileSync(`${SIGNATURES_DIR}/${docId}.pdf`, signedPdf)

    res.set('Content-Type', 'application/pdf')
    res.set('Content-Disposition', 'attachment; filename="signiert.pdf"')
    res.send(signedPdf)
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message })
  }
})

app.post('/multisign', upload.single('pdf'), async (req, res) => {
  try {
    const p12Url = req.body.p12_url
    const p12Passphrase = req.body.p12_passphrase
    const p12Url2 = req.body.p12_url2
    const p12Passphrase2 = req.body.p12_passphrase2
    const token = req.body.token
    let lang = req.body.lang
    let pos = req.body.pos

    if (!p12Url || !p12Passphrase || !token) {
      return res.status(400).json({ error: 'p12_url, p12_passphrase und token erforderlich' })
    }
    if (!p12Url2 || !p12Passphrase2) {
      return res.status(400).json({ error: 'p12_url2, p12_passphrase2 erforderlich' })
    }
    if (!lang) lang = "de"
    if (!pos) pos = "no"
    if (!req.file) {
      return res.status(400).json({ error: 'Keine PDF-Datei empfangen' })
    }

    const response = await fetch(p12Url, {
      method: "GET",
      headers: { "Authorization": token, "Accept": "application/vnd.github.raw" },
    })
    if (!response.ok) throw new Error(`P12 laden fehlgeschlagen: ${response.status}`)
    const p12Buffer = Buffer.from(await response.arrayBuffer())

    const response2 = await fetch(p12Url2, {
      method: "GET",
      headers: { "Authorization": token, "Accept": "application/vnd.github.raw" },
    })
    if (!response2.ok) throw new Error(`P12 2 laden fehlgeschlagen: ${response2.status}`)
    const p12Buffer2 = Buffer.from(await response2.arrayBuffer())

    const meta1 = getCertMetadata(p12Buffer, p12Passphrase)
    const meta2 = getCertMetadata(p12Buffer2, p12Passphrase2)
    const signerNames = [meta1.signer, meta2.signer]

    const docId2 = randomUUID()
    const pdfWithFooter = await addSignatureFooter(req.file.buffer, signerNames, lang, pos, docId2)

    const pdfWithPlaceholder = plainAddPlaceholder({
      pdfBuffer: pdfWithFooter,
      reason: 'Digitale Signatur',
      name: meta1.signer,
      location: 'Deutschland',
    })
    const signer = new P12Signer(p12Buffer, { passphrase: p12Passphrase })
    const signedPdf1 = await signpdf.sign(pdfWithPlaceholder, signer)

    const pdfWithPlaceholder2 = plainAddPlaceholder({
      pdfBuffer: signedPdf1,
      reason: 'Digitale Signatur',
      name: meta2.signer,
      location: 'Deutschland',
    })
    const signer2 = new P12Signer(p12Buffer2, { passphrase: p12Passphrase2 })
    const signedPdf2 = await signpdf.sign(pdfWithPlaceholder2, signer2)

    // Hash + Metadaten beider Unterzeichner speichern
    const hash = crypto.createHash('sha256').update(signedPdf2).digest('hex')
    saveSignature(docId2, { signer: `${meta1.signer} & ${meta2.signer}`, hash }, fixFilename(req.file.originalname), [meta1, meta2])
    fs.writeFileSync(`${SIGNATURES_DIR}/${docId2}.pdf`, signedPdf2)

    res.set('Content-Type', 'application/pdf')
    res.set('Content-Disposition', 'attachment; filename="signiert.pdf"')
    res.send(signedPdf2)
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: err.message })
  }
})

app.listen(3000, () => console.log(`PDF Signer ${version} läuft auf Port 3000`))