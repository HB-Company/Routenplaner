'use strict';

let orders = [];
let workerPromise = null;

// DOM
let elInput, elBar, elProgressText, elHint, elLog, elRouteBox, elStopsBody;
let btnOcr, btnRoute, btnReset, btnCopyLog, btnClearLog, chkTime;
let elOrsKey, elStartAddress;

const LS_ORS_KEY = "tourplanner_ors_key";
const LS_START_ADDR = "tourplanner_start_address";

function logLine(msg){
  const t = new Date().toLocaleTimeString();
  const line = `[${t}] ${msg}\n`;
  if(elLog){
    elLog.textContent += line;
    elLog.scrollTop = elLog.scrollHeight;
  }
  console.log(msg);
}
function setStatus(msg){
  if(elProgressText) elProgressText.textContent = msg;
  logLine(msg);
}
function setHint(msg){ if(elHint) elHint.textContent = msg || ''; }
function setBar(frac){
  if(!elBar) return;
  const p = Math.max(0, Math.min(1, frac));
  elBar.style.width = (p * 100).toFixed(1) + '%';
}
function withTimeout(promise, ms, label){
  return Promise.race([
    promise,
    new Promise((_, rej)=>setTimeout(()=>rej(new Error(`Timeout: ${label}`)), ms))
  ]);
}

/* ---------------- OCR WORKER ---------------- */
async function getWorker(){
  if(workerPromise) return workerPromise;

  workerPromise = (async () => {
    if(!window.Tesseract) throw new Error("Tesseract.js nicht geladen.");

    // ✅ wir sind in /js → tessdata eine Ebene hoch
    const langBases = [
      '../tessdata',
      'https://cdn.jsdelivr.net/npm/@tesseract.js-data/deu@1.0.0/4.0.0_best_int',
      'https://cdn.jsdelivr.net/npm/@tesseract.js-data/deu@1.0.0/4.0.0'
    ];

    let lastErr = null;

    for(const base of langBases){
      try{
        setStatus(`OCR init… (langPath: ${base})`);
        setBar(0.05);

        const w = await withTimeout(
          Tesseract.createWorker('deu', 1, {
            workerPath: 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/worker.min.js',
            corePath: 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5/',
            langPath: base,
            logger: (m) => {
              const p = (typeof m.progress === 'number') ? m.progress : 0;
              if(m.status) setHint(p ? `${m.status} (${Math.round(p*100)}%)` : m.status);
              if(p > 0) setBar(Math.max(0.05, p * 0.85));
            }
          }),
          45000,
          `createWorker ${base}`
        );

        // Tabellen
        await w.setParameters({
          tessedit_pageseg_mode: 6,
          preserve_interword_spaces: '1'
        });

        setStatus("OCR Worker bereit ✅");
        setBar(0.1);
        setHint("");
        return w;

      }catch(e){
        lastErr = e;
        logLine(`Worker fehlgeschlagen (${base}): ${e.message}`);
        workerPromise = null;
      }
    }

    throw lastErr || new Error("OCR Worker konnte nicht initialisiert werden.");
  })();

  return workerPromise;
}

/* ---------------- IMAGE PREPROCESS ---------------- */
async function preprocessImage(file, scale=3){ // ✅ scale 3 hilft bei Tabellen deutlich
  const url = URL.createObjectURL(file);
  const img = await new Promise((resolve, reject)=>{
    const im = new Image();
    im.onload = ()=>resolve(im);
    im.onerror = reject;
    im.src = url;
  });

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  const imgData = ctx.getImageData(0,0,canvas.width,canvas.height);
  const d = imgData.data;

  // Graustufen + Kontrast
  const contrast = 1.35;
  const intercept = 128 * (1 - contrast);

  for(let i=0;i<d.length;i+=4){
    const r=d[i], g=d[i+1], b=d[i+2];
    let y = 0.299*r + 0.587*g + 0.114*b;
    y = y * contrast + intercept;
    y = Math.max(0, Math.min(255, y));
    d[i]=d[i+1]=d[i+2]=y;
  }

  ctx.putImageData(imgData, 0, 0);
  URL.revokeObjectURL(url);

  return await new Promise(res => canvas.toBlob(res, 'image/png', 1.0));
}

/* ---------------- PARSER: Name | Adresse | Zeitfenster | Rest ---------------- */
function normalizeSpaces(s){
  return String(s||'')
    .replace(/\u00A0/g,' ')
    .replace(/\u202F/g,' ')
    .replace(/[ \t]+/g,' ')
    .trim();
}

function detectSlot(timeRaw){
  if(!timeRaw) return 'none';
  if(timeRaw.startsWith('08')) return 'morning';
  if(timeRaw.startsWith('14')) return 'afternoon';
  return 'none';
}

// Kern: extrahiert aus "… Name … Straße 12 30165 Hannover …" genau die Adresse
function extractAddressAndCity(line){
  const s = normalizeSpaces(line);

  // Adresse: (Straßenname + Hausnr) (PLZ) (Ort…)
  // Ort kann 1–3 Wörter sein, wir schneiden an typischen Stoppwörtern ab
  const re = /([A-Za-zÄÖÜäöüß.\- ]+?\s+\d{1,4}[a-zA-Z]?)\s+(\d{5})\s+([A-Za-zÄÖÜäöüß.\- ]{2,})/;
  const m = s.match(re);
  if(!m) return null;

  const street = normalizeSpaces(m[1]);
  const zip = m[2];

  let city = normalizeSpaces(m[3]);
  // stoppe an Klammern/Produkten/Status/Komfort usw.
  city = city.split(/\s\(|\sAEG|\sBOSCH|\sSIEMENS|\sHISENSE|\sLG|\sOLED|\sWQ|\sSN|\sKI|\sTR|\sRL|\sKG|\sWM|\sGQ|\sF\d|\sWW\b/i)[0].trim();

  // Ort nur Buchstaben/Bindestrich/Leerzeichen am Ende behalten
  city = city.replace(/[^A-Za-zÄÖÜäöüß\- ]/g, ' ').replace(/\s+/g,' ').trim();

  if(street.length < 4 || city.length < 2) return null;

  return { address: `${street} ${zip} ${city}`.trim(), match: m };
}

// Name aus dem Teil VOR der Adresse schätzen (sehr stabil in deinen Tabellen)
function extractName(beforeAddress){
  let s = normalizeSpaces(beforeAddress);

  // Müll am Anfang weg (Tour-Reihe, Fixiert, Nummern etc.)
  s = s.replace(/^\[?\|?\s*/,'');
  s = s.replace(/\b\d{1,2}\/\d{1,2}\b/g,'');       // 1/15
  s = s.replace(/\bFixiert\b/gi,'');
  s = s.replace(/\bFiniert\b/gi,'');
  s = s.replace(/\b\d{6,}\b/g,'');                 // lange Bestellnummern
  s = s.replace(/[^\wÄÖÜäöüß .\-]/g,' ');
  s = s.replace(/\s+/g,' ').trim();

  // Oft steht links noch der Name doppelt → nimm die letzten 2–4 Wörter als Name,
  // ABER wenn es eine Firma ist (GmbH, Post etc.) lassen wir mehr stehen.
  if(!s) return '';

  const firmish = /(gmbh|post|service|shop|markt|studio)/i.test(s);
  const parts = s.split(' ').filter(Boolean);

  if(firmish) return s;

  // Person: letzte 2-4 Tokens
  const take = Math.min(Math.max(2, parts.length >= 4 ? 3 : 2), 4);
  return parts.slice(-take).join(' ');
}

function extractTimeWindow(text){
  const m = String(text).match(/\b(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})\b/);
  if(!m) return '';
  return `${m[1]} - ${m[2]}`;
}

// Wir splitten nicht mehr “irgendwie”, sondern bilden **Blöcke pro Zeitfenster**
function parseTextToRows(text){
  const raw = String(text || '').replace(/\r/g,'');
  const timeRe = /\b\d{2}:\d{2}\s*-\s*\d{2}:\d{2}\b/g;

  const hits = [];
  let mm;
  while((mm = timeRe.exec(raw)) !== null){
    hits.push({ idx:mm.index, time: normalizeSpaces(mm[0]) });
  }

  // fallback: wenn OCR keine Zeiten sieht, dann über PLZ-Zeilen
  if(hits.length === 0){
    const lines = raw.split('\n').map(normalizeSpaces).filter(Boolean);
    const rows = [];
    for(const line of lines){
      const addr = extractAddressAndCity(line);
      if(!addr) continue;
      const before = line.slice(0, line.indexOf(addr.match[0]));
      const after = line.slice(line.indexOf(addr.match[0]) + addr.match[0].length);
      rows.push({
        name: extractName(before),
        address: addr.address,
        timeRaw: '',
        slot: 'none',
        rest: normalizeSpaces(after)
      });
    }
    return dedupRows(rows);
  }

  const rows = [];

  for(let i=0;i<hits.length;i++){
    const start = Math.max(0, hits[i].idx - 900);
    const end = (i < hits.length-1) ? hits[i+1].idx : Math.min(raw.length, hits[i].idx + 900);
    const block = raw.slice(start, end);
    const timeRaw = hits[i].time;

    // suche im Block die beste Zeile mit PLZ (meist die Adresse-Spalte)
    const lines = block.split('\n').map(normalizeSpaces).filter(Boolean);

    let bestLine = null;
    let bestAddr = null;

    for(const line of lines){
      const addr = extractAddressAndCity(line);
      if(addr){
        // wähle die Zeile mit der "cleansten" Adresse (nicht zu lang)
        if(!bestLine || addr.address.length < bestAddr.address.length){
          bestLine = line;
          bestAddr = addr;
        }
      }
    }

    if(!bestLine || !bestAddr) continue;

    // Name & Rest aus der Zeile extrahieren
    const addrChunk = bestAddr.match[0]; // der gefundene Teil
    const addrPos = bestLine.indexOf(addrChunk);

    const before = bestLine.slice(0, addrPos);
    const after = bestLine.slice(addrPos + addrChunk.length);

    const name = extractName(before);
    const rest = normalizeSpaces(after)
      .replace(timeRaw, '') // falls OCR das Zeitfenster doppelt dranhängt
      .trim();

    rows.push({
      name,
      address: bestAddr.address,
      timeRaw,
      slot: detectSlot(timeRaw),
      rest
    });
  }

  return dedupRows(rows);
}

function dedupRows(rows){
  const seen = new Set();
  return rows.filter(r=>{
    const k = `${r.address}|${r.timeRaw}`;
    if(seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/* ---------------- UI TABLE ---------------- */
function slotIcon(slot){
  if(slot === 'morning') return '🌅';
  if(slot === 'afternoon') return '🌇';
  return '•';
}
function slotRowClass(slot){
  if(slot === 'morning') return 'slotMorning';
  if(slot === 'afternoon') return 'slotAfternoon';
  return 'slotNone';
}

function renderTable(){
  elStopsBody.innerHTML = '';

  const useTime = !!chkTime.checked;
  let show = [...orders];

  if(useTime){
    const m = show.filter(x=>x.slot==='morning');
    const a = show.filter(x=>x.slot==='afternoon');
    const n = show.filter(x=>x.slot==='none');
    show = [...m, ...a, ...n];
  }

  for(const r of show){
    const tr = document.createElement('tr');
    tr.classList.add(slotRowClass(r.slot));

    tr.innerHTML = `
      <td><span class="slotBadge">${slotIcon(r.slot)}</span></td>
      <td>${escapeHtml(r.name || '')}</td>
      <td><b>${escapeHtml(r.address || '')}</b></td>
      <td>${escapeHtml(r.timeRaw || '')}</td>
      <td class="muted">${escapeHtml(r.rest || '')}</td>
    `;

    elStopsBody.appendChild(tr);
  }
}

function escapeHtml(s){
  return String(s||'')
    .replaceAll('&','&amp;')
    .replaceAll('<','&lt;')
    .replaceAll('>','&gt;')
    .replaceAll('"','&quot;')
    .replaceAll("'","&#039;");
}

/* ---------------- OCR RUN ---------------- */
async function runOcr(){
  const files = elInput.files;
  if(!files || files.length === 0){
    alert("Bitte Screenshots auswählen.");
    return;
  }

  setBar(0.01);
  setStatus(`Starte OCR für ${files.length} Bild(er)…`);
  setHint("");

  orders = [];
  renderTable();

  try{
    const worker = await getWorker();

    let done = 0;
    for(const file of files){
      done++;
      setStatus(`Vorbereitung ${done}/${files.length}: ${file.name || 'Bild'}`);
      setBar(Math.max(0.05, (done-1)/files.length * 0.2));

      const pre = await preprocessImage(file, 3);

      setStatus(`OCR läuft ${done}/${files.length}: ${file.name || 'Bild'}`);
      setHint("Bitte warten…");

      const r = await worker.recognize(pre);
      const text = (r && r.data && r.data.text) ? r.data.text : "";

      logLine(`--- OCR TEXT (gekürzt) ${done}/${files.length} ---`);
      logLine(text.slice(0, 1000) + (text.length > 1000 ? "\n...[gekürzt]...\n" : ""));

      const rows = parseTextToRows(text);
      logLine(`Gefundene Zeilen in Bild ${done}: ${rows.length}`);

      orders.push(...rows);

      setBar(0.2 + (done/files.length) * 0.78);
      renderTable();
    }

    setBar(1);
    setStatus(`OCR fertig ✅ Stopps gesamt: ${orders.length}`);
    setHint("");

  }catch(e){
    logLine(`❌ ERROR: ${e.message}`);
    setStatus("Fehler ❌ (siehe Logfenster)");
    setHint(e.message);
    alert("Fehler: " + e.message);
  }
}

/* ---------------- ROUTE (ORS) ---------------- */
async function orsGeocode(apiKey, address){
  const url = `https://api.openrouteservice.org/geocode/search?api_key=${encodeURIComponent(apiKey)}&text=${encodeURIComponent(address)}&boundary.country=DE`;
  const r = await fetch(url);
  const j = await r.json();
  if(!j?.features?.length) return null;
  return j.features[0].geometry.coordinates; // [lon,lat]
}

async function orsOptimize(apiKey, stops, startCoord){
  const jobs = stops.map((s, idx) => ({ id: idx + 1, location: s.coord }));
  const vehicle = {
    id: 1,
    profile: "driving-car",
    start: startCoord || stops[0].coord,
    end: startCoord || stops[0].coord,
  };

  const res = await fetch("https://api.openrouteservice.org/optimization", {
    method: "POST",
    headers: { "Authorization": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ jobs, vehicles: [vehicle] })
  });

  if(!res.ok){
    const t = await res.text();
    throw new Error(`ORS optimization error: ${res.status} ${t}`);
  }
  return await res.json();
}

function formatDuration(seconds){
  const s = Math.round(seconds || 0);
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  if(h <= 0) return `${m} min`;
  return `${h} h ${m} min`;
}

function buildGoogleMapsLink(startAddr, addresses){
  if(addresses.length < 2) return null;
  const origin = encodeURIComponent(startAddr || addresses[0]);
  const destination = encodeURIComponent(addresses[addresses.length-1]);
  const waypointsArr = addresses.slice(startAddr ? 0 : 1, addresses.length-1);
  const waypoints = encodeURIComponent(waypointsArr.join("|"));
  const url = `https://www.google.com/maps/dir/?api=1&origin=${origin}&destination=${destination}&travelmode=driving` + (waypointsArr.length ? `&waypoints=${waypoints}` : "");
  if(url.length > 1800) return null;
  return url;
}

async function calculateRoute(){
  const apiKey = (elOrsKey.value || "").trim();
  if(!apiKey) return alert("Bitte ORS API Key eintragen.");
  if(!orders.length) return alert("Keine Stopps vorhanden. Erst OCR machen.");

  setBar(0.01);
  setStatus("Geocoding startet…");
  setHint("Nur Adresse wird verwendet ✅");
  elRouteBox.innerHTML = "";

  // Geocode
  const stopsWithCoord = [];
  let i = 0;

  for(const o of orders){
    i++;
    setStatus(`Geocoding ${i}/${orders.length}`);
    setBar(0.01 + (i/orders.length) * 0.35);

    const addr = o.address; // ✅ schon sauber
    logLine(`Geocode: "${addr}"`);

    const coord = await orsGeocode(apiKey, addr);
    if(!coord){
      logLine(`❗ Geocode nicht gefunden: ${addr}`);
      continue;
    }
    stopsWithCoord.push({ ...o, coord });
  }

  if(stopsWithCoord.length < 2){
    return alert("Zu wenig geocodete Stopps (mind. 2).");
  }

  // Depot optional
  let startCoord = null;
  const startAddr = (elStartAddress.value || "").trim();
  if(startAddr){
    setStatus("Geocoding Startadresse…");
    setBar(0.40);
    startCoord = await orsGeocode(apiKey, startAddr);
    if(!startCoord) return alert("Startadresse nicht gefunden. Bitte prüfen.");
    logLine(`Depot gesetzt: ${startAddr}`);
  } else {
    logLine("Keine Startadresse gesetzt → Start = erster Stopp.");
  }

  const useTime = !!chkTime.checked;

  const groups = useTime
    ? [
        { name: "Vormittag", list: stopsWithCoord.filter(s=>s.slot==='morning') },
        { name: "Nachmittag", list: stopsWithCoord.filter(s=>s.slot==='afternoon') },
        { name: "Ohne Slot", list: stopsWithCoord.filter(s=>s.slot==='none') }
      ]
    : [
        { name: "Gesamt", list: stopsWithCoord }
      ];

  let finalOrdered = [];
  let totalSeconds = 0;
  let totalDistanceKm = 0;

  for(let gi=0; gi<groups.length; gi++){
    const g = groups[gi];
    if(!g.list.length) continue;

    if(g.list.length === 1){
      finalOrdered.push(g.list[0]);
      continue;
    }

    setStatus(`ORS Optimierung: ${g.name} (${g.list.length})`);
    setBar(0.45 + (gi/groups.length)*0.25);

    const opt = await orsOptimize(apiKey, g.list, startCoord);
    const route = opt?.routes?.[0];
    const steps = route?.steps || [];

    const byId = new Map(g.list.map((s, idx)=>[idx+1, s]));
    const ordered = [];
    for(const st of steps){
      if(st.type === "job"){
        const stop = byId.get(st.id);
        if(stop) ordered.push(stop);
      }
    }

    // fehlende anhängen
    const seen = new Set(ordered.map(x=>x.address+"|"+x.timeRaw));
    for(const s of g.list){
      const k = s.address+"|"+s.timeRaw;
      if(!seen.has(k)) ordered.push(s);
    }

    if(typeof route?.duration === "number") totalSeconds += route.duration;
    if(typeof route?.distance === "number") totalDistanceKm += route.distance / 1000;

    finalOrdered.push(...ordered);
  }

  // Setze Reihenfolge in orders (nur Anzeige + später)
  orders = finalOrdered.map(s => ({
    name: s.name,
    address: s.address,
    timeRaw: s.timeRaw,
    slot: s.slot,
    rest: s.rest
  }));

  renderTable();

  setBar(1);
  setStatus("Route fertig ✅");
  setHint("");

  const summary = `
    <b>Stopps:</b> ${orders.length}<br>
    <b>Geschätzte Fahrzeit:</b> ${formatDuration(totalSeconds)}<br>
    <b>Geschätzte Distanz:</b> ${totalDistanceKm.toFixed(1)} km<br>
    <b>Modus:</b> ${useTime ? "Zeitfenster berücksichtigt (🌅 dann 🌇)" : "Gesamtoptimierung"}<br>
  `;

  const gm = buildGoogleMapsLink(startAddr, orders.map(o=>o.address));
  const linkHtml = gm
    ? `<a href="${gm}" target="_blank" rel="noopener">Route in Google Maps öffnen</a>`
    : `<span class="muted">Google-Link zu lang → nutze die Reihenfolge in der Tabelle.</span>`;

  elRouteBox.innerHTML = summary + "<br>" + linkHtml;
  logLine("Optimierte Reihenfolge gesetzt ✅");
}

/* ---------------- LOG + RESET ---------------- */
function resetAll(){
  orders = [];
  setBar(0);
  setStatus("Bereit.");
  setHint("");
  elStopsBody.innerHTML = "";
  elRouteBox.innerHTML = "";
}
async function copyLog(){
  try{
    await navigator.clipboard.writeText(elLog.textContent || "");
    alert("Log kopiert ✅");
  }catch{
    alert("Kopieren nicht erlaubt. Markier den Text im Logfenster manuell und kopiere.");
  }
}
function clearLog(){
  elLog.textContent = "";
  logLine("Log geleert.");
}

/* ---------------- BOOT ---------------- */
document.addEventListener('DOMContentLoaded', () => {
  elInput = document.getElementById('imageInput');
  elBar = document.getElementById('bar');
  elProgressText = document.getElementById('progressText');
  elHint = document.getElementById('smallHint');
  elLog = document.getElementById('logBox');
  elRouteBox = document.getElementById('routeBox');
  elStopsBody = document.getElementById('stopsBody');

  btnOcr = document.getElementById('btnOcr');
  btnRoute = document.getElementById('btnRoute');
  btnReset = document.getElementById('btnReset');
  btnCopyLog = document.getElementById('btnCopyLog');
  btnClearLog = document.getElementById('btnClearLog');
  chkTime = document.getElementById('timeFilter');

  elOrsKey = document.getElementById('orsKey');
  elStartAddress = document.getElementById('startAddress');

  // ✅ Merken
  elOrsKey.value = localStorage.getItem(LS_ORS_KEY) || "";
  elStartAddress.value = localStorage.getItem(LS_START_ADDR) || "";
  elOrsKey.addEventListener("input", () => localStorage.setItem(LS_ORS_KEY, elOrsKey.value.trim()));
  elStartAddress.addEventListener("input", () => localStorage.setItem(LS_START_ADDR, elStartAddress.value.trim()));

  btnOcr.addEventListener('click', runOcr);
  btnRoute.addEventListener('click', calculateRoute);
  btnReset.addEventListener('click', resetAll);
  btnCopyLog.addEventListener('click', copyLog);
  btnClearLog.addEventListener('click', clearLog);

  // Drag & Drop für Table Rows
  if(window.Sortable){
    new Sortable(elStopsBody, {
      animation: 150,
      onEnd: () => {
        // orders neu sortieren nach DOM-Reihenfolge
        const trs = Array.from(elStopsBody.querySelectorAll('tr'));
        const newOrders = [];
        for(const tr of trs){
          const tds = tr.querySelectorAll('td');
          const name = tds[1]?.innerText?.trim() || '';
          const address = tds[2]?.innerText?.trim() || '';
          const timeRaw = tds[3]?.innerText?.trim() || '';
          const rest = tds[4]?.innerText?.trim() || '';
          const slot = timeRaw.startsWith('08') ? 'morning' : timeRaw.startsWith('14') ? 'afternoon' : 'none';
          newOrders.push({ name, address, timeRaw, rest, slot });
        }
        orders = newOrders;
        logLine("Reihenfolge manuell geändert (Drag&Drop).");
      }
    });
  }

  logLine("App geladen ✅");
  logLine("Bismillah – Ramadan Parser aktiv ✅ (Name | Adresse | Zeitfenster | Rest)");
});