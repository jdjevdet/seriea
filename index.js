const express = require('express');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || '779830';
const OUTPUT_FILE = path.join(__dirname, 'seriea-epg.xml');
const LEAGUE_ID = '4332'; // Serie A on TheSportsDB

// --- 1. FETCH FIXTURES FROM THESPORTSDB ---
async function fetchFixtures() {
  const url = `https://www.thesportsdb.com/api/v1/json/${API_KEY}/eventsnextleague.php?id=${LEAGUE_ID}`;
  const res = await fetch(url);
  const data = await res.json();
  return data.events || [];
}

// --- 2. CONVERT A DATE + TIME TO XMLTV FORMAT ---
function toXMLTVDate(dateStr, timeStr) {
  const dt = new Date(`${dateStr}T${timeStr}Z`);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${dt.getUTCFullYear()}` +
    `${pad(dt.getUTCMonth() + 1)}` +
    `${pad(dt.getUTCDate())}` +
    `${pad(dt.getUTCHours())}` +
    `${pad(dt.getUTCMinutes())}` +
    `${pad(dt.getUTCSeconds())}` +
    ` +0000`
  );
}

// --- 3. ADD OR SUBTRACT MINUTES FROM AN XMLTV TIMESTAMP ---
function shiftMinutes(xmltvDate, mins) {
  const base = xmltvDate.replace(' +0000', '');
  const y  = base.slice(0, 4),  mo = base.slice(4, 6),  d  = base.slice(6, 8);
  const h  = base.slice(8, 10), mi = base.slice(10, 12), s  = base.slice(12, 14);
  const dt = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`);
  dt.setMinutes(dt.getMinutes() + mins);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${dt.getUTCFullYear()}` +
    `${pad(dt.getUTCMonth() + 1)}` +
    `${pad(dt.getUTCDate())}` +
    `${pad(dt.getUTCHours())}` +
    `${pad(dt.getUTCMinutes())}` +
    `${pad(dt.getUTCSeconds())}` +
    ` +0000`
  );
}

// --- 4. SANITIZE TEXT FOR XML ---
function escapeXML(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// --- 5. BUILD THE XML FILE ---
async function generateEPG() {
  console.log(`[${new Date().toISOString()}] Fetching Serie A fixtures...`);

  const events = await fetchFixtures();

  if (events.length === 0) {
    console.log('No fixtures returned from TheSportsDB.');
    return;
  }

  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
  xml += `<!DOCTYPE tv SYSTEM "xmltv.dtd">\n`;
  xml += `<tv generator-info-name="SerieAEPG">\n\n`;

  // One <channel> block per match
  for (const event of events) {
    const channelId = `seriea-match-${event.idEvent}`;
    const matchTitle = escapeXML(`${event.strHomeTeam} vs ${event.strAwayTeam}`);
    xml += `  <channel id="${channelId}">\n`;
    xml += `    <display-name lang="it">${matchTitle}</display-name>\n`;
    xml += `  </channel>\n`;
  }

  xml += `\n`;

  // Three <programme> blocks per match
  for (const event of events) {
    if (!event.dateEvent || !event.strTime) {
      console.log(`Skipping ${event.strEvent} - missing date/time`);
      continue;
    }

    const channelId  = `seriea-match-${event.idEvent}`;
    const matchStart = toXMLTVDate(event.dateEvent, event.strTime);
    const matchEnd   = shiftMinutes(matchStart, 120);   // match lasts 2 hours
    const preStart   = shiftMinutes(matchStart, -720);  // 12 hours before kickoff
    const postEnd    = shiftMinutes(matchEnd, 720);     // 12 hours after match ends
    const title      = escapeXML(`${event.strHomeTeam} vs ${event.strAwayTeam}`);
    const thumb      = event.strThumb || '';

    // --- Block 1: Next Match (12 hours before kickoff) ---
    xml += `  <programme start="${preStart}" stop="${matchStart}" channel="${channelId}">\n`;
    xml += `    <title lang="it">Next Match: ${title}</title>\n`;
    xml += `    <desc lang="it">Up next: Serie A - ${title} | ${event.dateEvent}</desc>\n`;
    xml += `    <category lang="en">Football</category>\n`;
    if (thumb) xml += `    <icon src="${thumb}" />\n`;
    xml += `  </programme>\n\n`;

    // --- Block 2: The Match ---
    xml += `  <programme start="${matchStart}" stop="${matchEnd}" channel="${channelId}">\n`;
    xml += `    <title lang="it">${title}</title>\n`;
    xml += `    <desc lang="it">Serie A - ${title} | ${event.dateEvent}</desc>\n`;
    xml += `    <category lang="en">Football</category>\n`;
    if (thumb) xml += `    <icon src="${thumb}" />\n`;
    xml += `  </programme>\n\n`;

    // --- Block 3: Match Ended (12 hours after match ends) ---
    xml += `  <programme start="${matchEnd}" stop="${postEnd}" channel="${channelId}">\n`;
    xml += `    <title lang="it">Match Ended: ${title}</title>\n`;
    xml += `    <desc lang="it">The match has ended. Serie A - ${title} | ${event.dateEvent}</desc>\n`;
    xml += `    <category lang="en">Football</category>\n`;
    if (thumb) xml += `    <icon src="${thumb}" />\n`;
    xml += `  </programme>\n\n`;
  }

  xml += `</tv>`;

  fs.writeFileSync(OUTPUT_FILE, xml, 'utf8');
  console.log(`[${new Date().toISOString()}] EPG generated — ${events.length} matches written to seriea-epg.xml`);
}

// --- 6. SERVE THE XML FILE ---
app.get('/epg.xml', (req, res) => {
  if (fs.existsSync(OUTPUT_FILE)) {
    res.setHeader('Content-Type', 'application/xml');
    res.sendFile(OUTPUT_FILE);
  } else {
    res.status(503).send('EPG not yet generated. Please try again in a moment.');
  }
});

// Health check endpoint (Render uses this)
app.get('/', (req, res) => {
  res.send('Serie A EPG server is running. Access your EPG at /epg.xml');
});

// --- 7. SCHEDULE DAILY AUTO-REFRESH ---
// Runs every day at 3:00 AM UTC
cron.schedule('0 3 * * *', () => {
  console.log('Running scheduled EPG refresh...');
  generateEPG();
});

// --- 8. START SERVER + GENERATE ON BOOT ---
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  generateEPG();
});