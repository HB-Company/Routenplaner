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
  tessedit_pageseg_mode: 6,         // Tabellen/Blocks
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
async function recognizeSmart(worker, imageBlob){
  // 1) Versuch PSM 6
  await worker.setParameters({ tessedit_pageseg_mode: 6, preserve_interword_spaces: '1' });
  const r1 = await worker.recognize(imageBlob);
  const t1 = (r1?.data?.text || '');

  // Score: wie viele "x/yy" und wie viele PLZ?
  const score1 = (t1.match(/\b\d{1,2}\s*\/\s*\d{1,2}\b/g) || []).length
               + (t1.match(/\b\d{5}\b/g) || []).length;

  // 2) Versuch PSM 4 (oft besser für Tabellenzeilen)
  await worker.setParameters({ tessedit_pageseg_mode: 4, preserve_interword_spaces: '1' });
  const r2 = await worker.recognize(imageBlob);
  const t2 = (r2?.data?.text || '');

  const score2 = (t2.match(/\b\d{1,2}\s*\/\s*\d{1,2}\b/g) || []).length
               + (t2.match(/\b\d{5}\b/g) || []).length;

  logLine(`OCR Score PSM6=${score1} | PSM4=${score2}`);

  // Nimm das bessere Ergebnis
  return score2 > score1 ? t2 : t1;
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
function extractAddressFromLine(line){
  const s0 = normalizeSpaces(line);

  const core = s0.match(/\b(\d{1,4}[a-zA-Z]?)\s+(\d{5})\s+([A-Za-zÄÖÜäöüß\- ]{2,})/);
  if(!core) return null;

  const house = core[1];
  const zip   = core[2];

  let city = normalizeSpaces(core[3]);
  city = city.split(/\s\(|\sAEG|\sBOSCH|\sSIEMENS|\sHISENSE|\sLG|\sOLED|\sWQ|\sSN|\sKI|\sTR|\sRL|\sKG|\sWM|\sGQ|\sF\d|\sWW\b|\sFixiert\b/i)[0].trim();
  city = city.replace(/[^A-Za-zÄÖÜäöüß\- ]/g,' ').replace(/\s+/g,' ').trim();
  if(city.length < 2) return null;

  const coreStr = core[0];
  const corePos = s0.indexOf(coreStr);
  if(corePos < 0) return null;

  let before = normalizeSpaces(s0.slice(0, corePos))
    .replace(/\bFixiert\b/gi,' ')
    .replace(/\b\d{6,}\b/g,' ')
    .replace(/[|[\]©$]+/g,' ')
    .replace(/\s+/g,' ')
    .trim();

  const tokens = before.split(' ').filter(Boolean);

  const streetTypeRe = /(straße|str\.|strasse|weg|ring|allee|platz|damm|gasse|chaussee|ufer|steig|kamp|brink|pfad|berg|höhe|wall|plan|bogen|hof|hain|anger)\b/i;
  const prefixRe = /^(im|am)$/i;

  // 1) "Im/Am" + X (z.B. "Im Heegholz") -> ab "Im/Am" starten
  let start = -1;
  for(let i=tokens.length-1;i>=0;i--){
    if(prefixRe.test(tokens[i])) { start = i; break; }
  }

  // 2) sonst: letzte Straßentyp-Stelle als Start
  if(start === -1){
    for(let i=tokens.length-1;i>=0;i--){
      if(streetTypeRe.test(tokens[i]) || streetTypeRe.test(tokens[i].toLowerCase())){
        start = Math.max(0, i-2);
        break;
      }
    }
  }

  // 3) fallback: nimm NUR die letzten 3 Tokens vor Hausnr (damit Name rausfliegt)
  if(start === -1) start = Math.max(0, tokens.length - 3);

  let street = tokens.slice(start).join(' ').trim();

  // OCR Sonderfälle
  street = street.replace(/\bM([A-ZÄÖÜ][a-zäöüß])/g, '$1');       // MNordkamp -> Nordkamp
  street = street.replace(/^[^A-Za-zÄÖÜäöüß]+/,'').trim();        // © etc.

  if(street.length < 3) return null;

  const address = `${street} ${house} ${zip} ${city}`.trim();
  const startPos = s0.indexOf(street);
  const endPos   = corePos + coreStr.length;

  return { address, startPos: startPos >= 0 ? startPos : 0, endPos };
}
// Hilfsfunktion: finde Startposition der Straße in der Originalzeile
function findStreetStartIndexInLine(fullLine, street){
  const idx = fullLine.indexOf(street);
  return idx >= 0 ? idx : 0;
}

function extractStreetFromBefore(before){
  let s = normalizeSpaces(before)
    .replace(/^\[?\|?\s*/,'')
    .replace(/\b\d{1,2}\/\d{1,2}\b/g,'')
    .replace(/\bFixiert\b/gi,'')
    .replace(/\b\d{6,}\b/g,'')
    .replace(/[|[\]©]+/g,' ')
    .replace(/\s+/g,' ')
    .trim();

  if(!s) return null;

  const tokens = s.split(' ').filter(Boolean);

  // Straßentypen (häufig bei dir)
  const streetTypes = new Set([
    "straße","str.","strasse","weg","ring","allee","platz","damm","gasse","chaussee","ufer",
    "promenade","steig","kamp","brink","pfad","berg","höhe","wall","plan","bogen","garten",
    "kirchhof","mühlenstraße","muehlenstraße","mühlenstr.","muehlenstr.","markt","hof","hain","anger"
  ]);

  // Präfixe wie "Im Heegholz", "Am ...", "An der ..."
  const prefixes = [
    ["im"], ["am"], ["an","der"], ["an","den"], ["auf","dem"], ["unter","den"], ["vor","dem"], ["vor","den"]
  ];

  // Wenn irgendwo ein Präfix vorkommt, nimm ab dort bis Ende (letztes Auftreten gewinnt)
  let bestStart = -1;
  const lower = tokens.map(t => t.toLowerCase());

  for(const p of prefixes){
    for(let i=0;i<=lower.length-p.length;i++){
      let ok = true;
      for(let k=0;k<p.length;k++){
        if(lower[i+k] !== p[k]) { ok=false; break; }
      }
      if(ok) bestStart = Math.max(bestStart, i);
    }
  }

  // Zusätzlich: letzter Straßentyp als Anker
  let typeIdx = -1;
  for(let i=0;i<lower.length;i++){
    if(streetTypes.has(lower[i])) typeIdx = i;
  }

  // Wenn wir einen Straßentyp haben, dann Start so wählen,
  // dass mindestens 1 Wort vor dem Typ mitgenommen wird (z.B. "Arno-Schmidt-Weg")
  if(typeIdx !== -1){
    bestStart = Math.max(bestStart, Math.max(0, typeIdx - 2));
  }

  // Falls gar nichts gefunden: nimm die letzten 4 Wörter (besser als Name drin lassen)
  if(bestStart === -1){
    const take = Math.min(4, tokens.length);
    return tokens.slice(tokens.length - take).join(' ');
  }

  // Street darf nicht mit offensichtlichem Namen starten (z.B. Stefan, SAGE, ANNALENA)
  // Wir nehmen ab bestStart, aber falls das erste Token ALLCAPS ist und das zweite auch,
  // dann schneide weiter nach rechts (typischer Name/Unternehmen).
  let start = bestStart;
  while(start < tokens.length-1){
    const a = tokens[start], b = tokens[start+1];
    const allCapsA = /^[A-ZÄÖÜ0-9\-]+$/.test(a);
    const allCapsB = /^[A-ZÄÖÜ0-9\-]+$/.test(b);
    // Wenn beides allcaps und danach noch was kommt -> eher Name
    if(allCapsA && allCapsB) start++;
    else break;
  }

  return tokens.slice(start).join(' ');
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

  // Treffer für "x/yy"
  const idxRe = /\b(\d{1,2})\s*\/\s*(\d{1,2})\b/g;
  const hits = [];
  let m;
  while((m = idxRe.exec(raw)) !== null){
    hits.push({ pos: m.index, tourIdx: parseInt(m[1],10), tourTotal: parseInt(m[2],10) });
  }

  // Wenn OCR kaum x/yy liefert -> fallback über PLZ-Linien
  if(hits.length < 3){
    const lines = raw.split('\n').map(normalizeSpaces).filter(Boolean);
    const rows = [];
    for(const line of lines){
      const addrObj = extractAddressFromLine(line);
      if(!addrObj) continue;
      const timeRaw = extractTimeWindow(line);
      const before = line.slice(0, addrObj.startPos);
      const after = line.slice(addrObj.endPos);

      rows.push({
        name: cleanName(before),
        address: addrObj.address,
        timeRaw,
        slot: detectSlot(timeRaw),
        rest: cleanRest(after)
      });
    }
    return dedupRows(rows);
  }

  // ✅ WICHTIG: exakt zwischen den hits schneiden (kein +/- 250 mehr!)
  const rows = [];
  for(let i=0;i<hits.length;i++){
    const start = hits[i].pos;
    const end = (i < hits.length-1) ? hits[i+1].pos : raw.length;

    // Eintragstext = nur dieser Kunde
    const entry = normalizeSpaces(raw.slice(start, end));

    // Zeitfenster aus entry
    const timeRaw = extractTimeWindow(entry);

    // Adresse aus entry
    const addrObj = extractAddressFromLine(entry);
    if(!addrObj) continue;

    const before = entry.slice(0, addrObj.startPos);
const name = cleanName(before);

// falls name leer ist, versuche Namen aus entry zu holen (zwischen Fixiert und Straße)
const fallbackName = name || guessNameFromEntry(entry, addrObj.address);
    const after  = entry.slice(addrObj.endPos);
	let addr = addrObj.address;
addr = stripNameFromAddress(name, addr);

    rows.push({
      name: fallbackName,
      address: addr,
      timeRaw,
      slot: detectSlot(timeRaw),
      rest: cleanRest(after)
    });
  }

  // optional Debug: erwartete Anzahl aus erstem hit
  const expected = hits[0]?.tourTotal || null;
  if(expected) logLine(`Parser: erwartet ~${expected}, gefunden ${rows.length}`);

  return dedupRows(rows);
}
function stripNameFromAddress(name, address){
  const n = normalizeSpaces(name).toLowerCase();
  let a = normalizeSpaces(address);

  if(!n || !a) return a;

  // Wenn Adresse mit dem Namen startet, abschneiden
  const aLower = a.toLowerCase();
  if(aLower.startsWith(n + " ")){
    a = a.slice(n.length).trim();
  }

  // Zusätzlich: wenn Name aus 2 Wörtern besteht und beide am Anfang vorkommen
  const parts = n.split(' ').filter(Boolean);
  if(parts.length >= 2){
    const first2 = parts.slice(0,2).join(' ');
    if(aLower.startsWith(first2 + " ")){
      a = a.slice(first2.length).trim();
    }
  }

  // führende Sonderzeichen weg
  a = a.replace(/^[^A-Za-zÄÖÜäöüß]+/,'').trim();
  return a;
}

function guessNameFromEntry(entry, address){
  // Versuch: nimm Text vor Adresse, nach "Fixiert/ID"
  const idx = entry.indexOf(address.split(' ')[0]);
  const head = idx > 0 ? entry.slice(0, idx) : entry;

  let s = normalizeSpaces(head)
    .replace(/\b\d{1,2}\s*\/\s*\d{1,2}\b/g,'')
    .replace(/\bFixiert\b/gi,'')
    .replace(/\b\d{6,}\b/g,'')
    .replace(/[|[\]©$]+/g,' ')
    .replace(/\s+/g,' ')
    .trim();

  const parts = s.split(' ').filter(Boolean);
  if(parts.length === 0) return '';

  // nimm die letzten 2-3 Tokens
  const take = parts.length >= 3 ? 3 : 2;
  return parts.slice(Math.max(0, parts.length - take)).join(' ');
}
function extractTimeWindow(s){
  const m = String(s).match(/\b(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})\b/);
  return m ? `${m[1]} - ${m[2]}` : '';
}

function cleanRest(after){
  let s = normalizeSpaces(after);

  // alle Zeitfenster raus
  s = s.replace(/\b\d{2}:\d{2}\s*-\s*\d{2}:\d{2}\b/g, '');

  // ✅ HARTER STOP: wenn OCR nächste Zeile anhängt
  const cutPatterns = [
    s.indexOf('[|'),
    s.indexOf('||'),
    s.search(/\b\d{1,2}\s*\/\s*\d{1,2}\b/), // nächster "12/15"
  ].filter(x => x >= 0);

  if(cutPatterns.length){
    const cutAt = Math.min(...cutPatterns);
    s = s.slice(0, cutAt);
  }

  return normalizeSpaces(s);
}
// Name bereinigen: wir nutzen das, was in deiner Tabelle zuverlässig ist
function cleanName(before){
  let s = normalizeSpaces(before);

  s = s
    .replace(/\b\d{1,2}\s*\/\s*\d{1,2}\b/g,'')
    .replace(/\bFixiert\b/gi,'')
    .replace(/\b\d{6,}\b/g,'')
    .replace(/[|[\]©$]+/g,' ')
    .replace(/\s+/g,' ')
    .trim();

  if(!s) return '';

  // nimm die letzten 2-3 Wörter als Name
  const parts = s.split(' ').filter(Boolean);
  const take = parts.length >= 3 ? 3 : 2;
  return parts.slice(Math.max(0, parts.length - take)).join(' ');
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

      const text = await recognizeSmart(worker, pre);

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