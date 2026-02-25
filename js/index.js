'use strict';

let orders = [];
let workerPromise = null;

// DOM
let elInput, elBar, elProgressText, elHint, elList, elLog, elRouteBox;
let btnOcr, btnRoute, btnReset, btnCopyLog, btnClearLog, chkTime;
let elOrsKey, elStartAddress;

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
function setHint(msg){
  if(elHint) elHint.textContent = msg || '';
}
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

    // ✅ Wir sind in /js, daher tessdata 1 Ebene hoch: ../tessdata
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

async function preprocessImage(file, scale=2){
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

  const contrast = 1.25;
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

/* ---------------- PARSER ---------------- */
function normalizeSpaces(s){
  return String(s||'')
    .replace(/\u00A0/g,' ')
    .replace(/\u202F/g,' ')
    .replace(/[ \t]+/g,' ')
    .trim();
}
function extractGermanAddressCandidates(text){
  const lines = String(text||'').split('\n').map(normalizeSpaces).filter(Boolean);

  const candidates = [];
  for (const line of lines) {
    const cleaned = extractCleanAddress(line);
    if (cleaned) candidates.push(cleaned);
  }

  // Duplikate raus
  return [...new Set(candidates)];
}

/**
 * Extrahiert: "Straße Hausnr PLZ Ort"
 * Beispiel aus deinem Screenshot:
 * "Arne Eichstaedt Im Heegholz 13 38176 Wendeburg B 54 CR..."
 * -> "Im Heegholz 13 38176 Wendeburg"
 */
function extractCleanAddress(line){
  const s = normalizeSpaces(line);

  const zipMatch = s.match(/\b\d{5}\b/);
  if (!zipMatch) return null;

  const zip = zipMatch[0];
  const zipIdx = s.indexOf(zip);

  const after = s.slice(zipIdx + zip.length).trim();
  const cityMatch = after.match(/^([A-Za-zÄÖÜäöüß\- ]{2,})/);
  if (!cityMatch) return null;

  let city = normalizeSpaces(cityMatch[1]);
  city = city.split(/\s\(|\sAEG|\sBOSCH|\sSIEMENS|\sHISENSE|\sLG|\sOLED|\sWQ|\sSN|\sKI|\sTR|\sF\d|\sRL|\sKG|\sB\b/i)[0].trim();
  if (city.length < 2) return null;

  const before = s.slice(0, zipIdx).trim();

  const houseRe = /\b\d{1,4}[a-zA-Z]?\b(?!.*\b\d{1,4}[a-zA-Z]?\b)/;
  const houseMatch = before.match(houseRe);
  if (!houseMatch) return null;

  const house = houseMatch[0];
  const houseIdx = before.lastIndexOf(house);

  let streetRaw = before.slice(0, houseIdx).trim();
  streetRaw = streetRaw.replace(/[|[\]©]+/g, " ").replace(/\s+/g, " ").trim();

  const tokens = streetRaw.split(" ").filter(Boolean);

  const hasPrefix =
    streetRaw.toLowerCase().startsWith("im ") ||
    streetRaw.toLowerCase().startsWith("am ") ||
    streetRaw.toLowerCase().startsWith("an der ") ||
    streetRaw.toLowerCase().startsWith("an den ") ||
    streetRaw.toLowerCase().startsWith("auf dem ") ||
    streetRaw.toLowerCase().startsWith("unter den ") ||
    streetRaw.toLowerCase().startsWith("vor den ");

  const keep = hasPrefix ? Math.min(tokens.length, 9) : Math.min(tokens.length, 6);
  const street = tokens.slice(-keep).join(" ").trim();

  if (street.length < 3) return null;

  return `${street} ${house} ${zip} ${city}`.trim();
}

// Extrahiert nur: "Straße Hausnr PLZ Ort"
function extractCleanAddress(line){
  const s = normalizeSpaces(line);

  // 1) Standard-Muster: "... Straße 12 30165 Hannover"
  // Straße kann auch "Weg", "Platz", "Allee", "Ring", "Gasse", "Damm", "Chaussee", "Ufer", "Promenade" usw. sein.
  const re = /([A-Za-zÄÖÜäöüß.\- ]+?\s+\d+[a-zA-Z]?)\s+(\d{5})\s+([A-Za-zÄÖÜäöüß.\- ]+)/;
  const m = s.match(re);
  if (m) {
    const street = normalizeSpaces(m[1]);
    const zip = m[2];
    const city = normalizeSpaces(m[3]).split(/\s{2,}|\s\(/)[0]; // schneidet evtl. "(WW Komfort)" ab
    return `${street} ${zip} ${city}`.trim();
  }

  // 2) Fallback: wenn PLZ da ist, nimm Bereich um PLZ herum und versuch erneut
  const zipMatch = s.match(/\b\d{5}\b/);
  if (!zipMatch) return null;

  const zipIdx = s.indexOf(zipMatch[0]);
  const window = s.slice(Math.max(0, zipIdx - 80), Math.min(s.length, zipIdx + 80));
  const m2 = window.match(re);
  if (m2) {
    const street = normalizeSpaces(m2[1]);
    const zip = m2[2];
    const city = normalizeSpaces(m2[3]).split(/\s{2,}|\s\(/)[0];
    return `${street} ${zip} ${city}`.trim();
  }

  return null;
}
function detectSlot(timeRaw){
  if(!timeRaw) return 'none';
  if(timeRaw.startsWith('08')) return 'morning';
  if(timeRaw.startsWith('14')) return 'afternoon';
  return 'none';
}
function parseTextToStops(text){
  const raw = String(text||'').replace(/\r/g,'');
  const timeRe = /\b\d{2}:\d{2}\s*-\s*\d{2}:\d{2}\b/g;

  const times = [];
  let m;
  while((m = timeRe.exec(raw)) !== null){
    times.push({ idx: m.index, raw: normalizeSpaces(m[0]) });
  }

  if(times.length === 0){
    return extractGermanAddressCandidates(raw).map(a => ({ address:a, timeRaw:'', slot:'none' }));
  }

  const stops = [];
  for(let i=0;i<times.length;i++){
    const start = Math.max(0, times[i].idx - 650);
    const end = (i < times.length-1) ? times[i+1].idx : Math.min(raw.length, times[i].idx + 750);
    const block = raw.slice(start, end);

    const addrLines = extractGermanAddressCandidates(block);
    if(!addrLines.length) continue;

    addrLines.sort((a,b)=>a.length - b.length);
    const bestAddr = addrLines[0];

    const timeRaw = times[i].raw;
    stops.push({ address: bestAddr, timeRaw, slot: detectSlot(timeRaw) });
  }

  const seen = new Set();
  return stops.filter(s=>{
    const k = `${s.address}|${s.timeRaw}`;
    if(seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/* ---------------- UI ---------------- */
function renderStops(){
  elList.innerHTML = "";
  const useTime = !!chkTime.checked;

  let show = [...orders];
  if(useTime){
    const m = show.filter(x=>x.slot==='morning');
    const a = show.filter(x=>x.slot==='afternoon');
    const n = show.filter(x=>x.slot==='none');
    show = [...m, ...a, ...n];
  }

  for(const o of show){
    const li = document.createElement('li');
    li.classList.add(o.slot || 'none');
    li.textContent =
      (o.slot==='morning' ? "🌅 " : o.slot==='afternoon' ? "🌇 " : "• ")
      + o.address
      + (o.timeRaw ? `  (${o.timeRaw})` : '');
    elList.appendChild(li);
  }
}
function resetAll(){
  orders = [];
  setBar(0);
  setStatus("Bereit.");
  setHint("");
  elList.innerHTML = "";
  if(elRouteBox) elRouteBox.innerHTML = "";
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
  renderStops();

  try{
    const worker = await getWorker();

    let done = 0;
    for(const file of files){
      done++;
      setStatus(`Vorbereitung ${done}/${files.length}: ${file.name || 'Bild'}`);
      setBar(Math.max(0.05, (done-1)/files.length * 0.2));

      const pre = await preprocessImage(file, 2);

      setStatus(`OCR läuft ${done}/${files.length}: ${file.name || 'Bild'}`);
      setHint("Bitte warten…");

      const r = await worker.recognize(pre);
      const text = (r && r.data && r.data.text) ? r.data.text : "";

      logLine(`--- OCR TEXT (gekürzt) ${done}/${files.length} ---`);
      logLine(text.slice(0, 800) + (text.length > 800 ? "\n...[gekürzt]...\n" : ""));

      const stops = parseTextToStops(text);
      logLine(`Gefundene Stopps in Bild ${done}: ${stops.length}`);
      orders.push(...stops);

      setBar(0.2 + (done/files.length) * 0.78);
      renderStops();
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

/* ---------------- ROUTE OPTIMIZATION (ORS) ---------------- */
// Geocoding (DE)
async function orsGeocode(apiKey, address){
  const url = `https://api.openrouteservice.org/geocode/search?api_key=${encodeURIComponent(apiKey)}&text=${encodeURIComponent(address)}&boundary.country=DE`;
  const r = await fetch(url);
  const j = await r.json();
  if(!j?.features?.length) return null;
  return j.features[0].geometry.coordinates; // [lon,lat]
}

// ORS optimization (TSP/VRP)
async function orsOptimize(apiKey, stops, startCoord /* optional */){
  // jobs: 1..n
  const jobs = stops.map((s, idx) => ({
    id: idx + 1,
    location: s.coord, // [lon,lat]
  }));

  const vehicle = {
    id: 1,
    profile: "driving-car",
    start: startCoord || stops[0].coord, // falls kein Depot: Start=1. Stopp
    end: startCoord || stops[0].coord,
  };

  const body = { jobs, vehicles: [vehicle] };

  const res = await fetch("https://api.openrouteservice.org/optimization", {
    method: "POST",
    headers: {
      "Authorization": apiKey,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });

  if(!res.ok){
    const t = await res.text();
    throw new Error(`ORS optimization error: ${res.status} ${t}`);
  }
  return await res.json();
}

function formatDuration(seconds){
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  if(h <= 0) return `${m} min`;
  return `${h} h ${m} min`;
}

async function calculateRoute(){
  const apiKey = (elOrsKey.value || "").trim();
  if(!apiKey){
    alert("Bitte ORS API Key eintragen.");
    return;
  }
  if(!orders.length){
    alert("Keine Stopps vorhanden. Erst OCR machen.");
    return;
  }

  setBar(0.01);
  setStatus("Geocoding startet…");
  setHint("Adresse → Koordinaten");
  if(elRouteBox) elRouteBox.innerHTML = "";

  // 1) Geocode alle Stopps (immer mit sauberer Adresse!)
const stopsWithCoord = [];
let i = 0;

for (const o of orders) {
  i++;
  setStatus(`Geocoding ${i}/${orders.length}`);
  setBar(0.01 + (i/orders.length) * 0.35);

  // ✅ ZWINGEND sauber machen
  const clean = extractCleanAddress(o.address) || o.address;

  logLine(`Geocode: "${clean}"`);

  const coord = await orsGeocode(apiKey, clean);
  if (!coord) {
    logLine(`❗ Geocode nicht gefunden: ${clean}`);
    continue;
  }

  // ✅ wir speichern jetzt die saubere Adresse weiter
  stopsWithCoord.push({ ...o, address: clean, coord });
}

  if(stopsWithCoord.length < 2){
    alert("Zu wenig geocodete Stopps (mind. 2).");
    return;
  }

  // optional Depot
  let startCoord = null;
  const startAddr = (elStartAddress.value || "").trim();
  if(startAddr){
    setStatus("Geocoding Startadresse…");
    setBar(0.40);
    startCoord = await orsGeocode(apiKey, startAddr);
    if(!startCoord){
      alert("Startadresse nicht gefunden. Bitte prüfen.");
      return;
    }
    logLine(`Depot gesetzt: ${startAddr}`);
  } else {
    logLine("Keine Startadresse gesetzt → Start = erster Stopp (für Optimierung).");
  }

  const useTime = !!chkTime.checked;

  // 2) Optimieren
  setStatus(useTime ? "Optimierung: Vormittag & Nachmittag…" : "Optimierung: Gesamtroute…");
  setHint("");

  const groups = useTime
    ? [
        { name: "Vormittag", icon:"🌅", list: stopsWithCoord.filter(s=>s.slot==='morning') },
        { name: "Nachmittag", icon:"🌇", list: stopsWithCoord.filter(s=>s.slot==='afternoon') },
        { name: "Ohne Slot", icon:"•", list: stopsWithCoord.filter(s=>s.slot==='none') }
      ]
    : [
        { name: "Gesamt", icon:"🧭", list: stopsWithCoord }
      ];

  const finalOrdered = [];
  let totalSeconds = 0;
  let totalDistanceKm = 0;

  for(let gi=0; gi<groups.length; gi++){
    const g = groups[gi];
    if(g.list.length === 0) continue;
    if(g.list.length === 1){
      finalOrdered.push(...g.list);
      continue;
    }

    setStatus(`ORS Optimierung: ${g.name} (${g.list.length})`);
    setBar(0.45 + (gi/groups.length)*0.25);

    const opt = await orsOptimize(apiKey, g.list, startCoord);

    // ORS liefert steps mit job ids in Reihenfolge
    const route = opt?.routes?.[0];
    const steps = route?.steps || [];

    // Reihenfolge aus job ids
    const byId = new Map(g.list.map((s, idx)=>[idx+1, s]));
    const ordered = [];
    for(const st of steps){
      if(st.type === "job"){
        const stop = byId.get(st.id);
        if(stop) ordered.push(stop);
      }
    }

    // falls irgendwas nicht drin war
    const seen = new Set(ordered.map(x=>x.address+"|"+x.timeRaw));
    for(const s of g.list){
      const k = s.address+"|"+s.timeRaw;
      if(!seen.has(k)) ordered.push(s);
    }

    // Summen (ORS optimization hat distance/duration in route)
    if(typeof route?.duration === "number") totalSeconds += route.duration;
    if(typeof route?.distance === "number") totalDistanceKm += route.distance / 1000;

    finalOrdered.push(...ordered);
  }

  // 3) UI updaten
  orders = finalOrdered.map(s => ({ address:s.address, timeRaw:s.timeRaw, slot:s.slot }));
  renderStops();
  setBar(1);
  setStatus("Route fertig ✅");

  const summary = `
    <b>Stopps:</b> ${orders.length}<br>
    <b>Geschätzte Fahrzeit:</b> ${formatDuration(totalSeconds)}<br>
    <b>Geschätzte Distanz:</b> ${totalDistanceKm.toFixed(1)} km<br>
    <b>Modus:</b> ${useTime ? "Zeitfenster berücksichtigt (🌅 dann 🌇)" : "Gesamtoptimierung (alle zusammen)"}<br>
  `;

  // Google Maps Link (kann bei sehr vielen Adressen zu lang werden, aber oft ok)
  const gm = buildGoogleMapsLink(startAddr, orders.map(o=>o.address));
  const linkHtml = gm ? `<a href="${gm}" target="_blank" rel="noopener">Route in Google Maps öffnen</a>` : `<span class="muted">Google-Link zu lang → nutze die Reihenfolge hier in der Liste.</span>`;

  elRouteBox.innerHTML = summary + "<br>" + linkHtml;
  logLine("Optimierte Reihenfolge gesetzt ✅");
}

function buildGoogleMapsLink(startAddr, addresses){
  // Google URL Limit kann greifen. Wir schützen: wenn zu lang -> null
  // Format: https://www.google.com/maps/dir/?api=1&origin=...&destination=...&waypoints=...
  if(addresses.length < 2) return null;

  const origin = encodeURIComponent(startAddr || addresses[0]);
  const destination = encodeURIComponent(addresses[addresses.length-1]);
  const waypointsArr = addresses.slice(startAddr ? 0 : 1, addresses.length-1);
  const waypoints = encodeURIComponent(waypointsArr.join("|"));

  const url = `https://www.google.com/maps/dir/?api=1&origin=${origin}&destination=${destination}&travelmode=driving` + (waypointsArr.length ? `&waypoints=${waypoints}` : "");
  if(url.length > 1800) return null;
  return url;
}

/* ---------------- LOG BUTTONS ---------------- */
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
  elList = document.getElementById('addressList');
  elLog = document.getElementById('logBox');
  elRouteBox = document.getElementById('routeBox');

  btnOcr = document.getElementById('btnOcr');
  btnRoute = document.getElementById('btnRoute');
  btnReset = document.getElementById('btnReset');
  btnCopyLog = document.getElementById('btnCopyLog');
  btnClearLog = document.getElementById('btnClearLog');
  chkTime = document.getElementById('timeFilter');

  elOrsKey = document.getElementById('orsKey');
  elStartAddress = document.getElementById('startAddress');
  // ✅ Merken / Laden (localStorage)
const LS_ORS_KEY = "tourplanner_ors_key";
const LS_START_ADDR = "tourplanner_start_address";

// Laden
elOrsKey.value = localStorage.getItem(LS_ORS_KEY) || "";
elStartAddress.value = localStorage.getItem(LS_START_ADDR) || "";

// Speichern beim Tippen
elOrsKey.addEventListener("input", () => {
  localStorage.setItem(LS_ORS_KEY, elOrsKey.value.trim());
});
elStartAddress.addEventListener("input", () => {
  localStorage.setItem(LS_START_ADDR, elStartAddress.value.trim());
});

  btnOcr.addEventListener('click', runOcr);
  btnRoute.addEventListener('click', calculateRoute);
  btnReset.addEventListener('click', resetAll);
  btnCopyLog.addEventListener('click', copyLog);
  btnClearLog.addEventListener('click', clearLog);

  if(window.Sortable){
    new Sortable(elList, { animation: 150 });
  }

  logLine("App geladen ✅");
  logLine("Für Route: ORS API Key eintragen.");
});