/**
 * CTP-500 Thermal Printer - Node.js BLE HTTP API
 * 
 * Talks directly to the Core Innovations CTP-500 over BLE using @stoprocent/noble.
 * Exposes a simple HTTP API to print images from any service on the network.
 * 
 * POST /print          - print an image (multipart/form-data with 'image' field)
 * GET  /status         - check printer connection status
 * POST /connect        - manually trigger BLE connect
 * POST /disconnect     - disconnect from printer
 */

 const http           = require('http');
 const noble          = require('@stoprocent/noble');
 const Jimp           = require('jimp');
 const { formidable } = require('formidable');
 const fs             = require('fs');
 
 // ── CONFIG ────────────────────────────────────────────────────────────────────
 const PORT          = 3000;
 const PRINTER_NAME  = 'Black Printer';
 const PRINTER_MAC   = '51:ac:9c:04:84:ee'; // Used on Linux/Pi; ignored on macOS
 
 const WRITE_UUID    = '49535343884143f4a8d4ecbe34729bb3';
 const NOTIFY_UUID   = '495353431e4d4bd9ba6123c647249616';
 
 const PRINTER_WIDTH = 384;   // CTP-500 print width in pixels
 const PADDING_PX    = 60;    // white padding top and bottom
 const CHUNK_SIZE    = 100;   // BLE chunk size in bytes
 const CHUNK_DELAY   = 100;   // ms between every chunk
 const CHUNK_BURST   = 10;    // chunks before a longer pause
 const BURST_DELAY   = 200;   // ms for longer pause every CHUNK_BURST chunks
 const BAND_HEIGHT   = 64;    // image rows per ESC/POS band
 const BAND_DELAY    = 200;   // ms between bands
 // ──────────────────────────────────────────────────────────────────────────────
 
 // ── STATE ─────────────────────────────────────────────────────────────────────
 let peripheral = null;
 let writeChar  = null;
 let connected  = false;
 let connecting = false;
 // ──────────────────────────────────────────────────────────────────────────────
 
 // ── HELPERS ───────────────────────────────────────────────────────────────────
 const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
 
 function log(msg) {
     console.log(`[${new Date().toISOString()}] ${msg}`);
 }
 
 /**
  * Send a buffer to the printer in safe BLE chunks with delays.
  */
 let DRY_RUN = false; // set to true to count chunks without sending to printer
 let dryRunChunkCount = 0;
 let dryRunByteCount  = 0;
 
 async function sendBuffer(buf) {
     const total = Math.ceil(buf.length / CHUNK_SIZE);
     if (DRY_RUN) {
         dryRunChunkCount += total;
         dryRunByteCount  += buf.length;
         log(`[DRY RUN] Would send ${total} chunks (${buf.length} bytes) — running total: ${dryRunChunkCount} chunks, ${dryRunByteCount} bytes`);
         return;
     }
     if (!writeChar) throw new Error('No write characteristic — not connected');
     for (let i = 0; i < total; i++) {
         const chunk = buf.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
         await new Promise((res, rej) => {
             writeChar.write(chunk, true, err => err ? rej(err) : res());
         });
         if (i > 0 && i % CHUNK_BURST === 0) {
             await sleep(BURST_DELAY);
         } else {
             await sleep(CHUNK_DELAY);
         }
     }
 }
 
 /** ESC/POS initialize */
 async function initPrinter() {
     log('Initializing printer...');
     await sendBuffer(Buffer.from([0x1b, 0x40]));
     await sleep(1000);
 }
 
 /** Start print sequence */
 async function startPrint() {
     log('Starting print sequence...');
     await sendBuffer(Buffer.from([0x1d, 0x49, 0xf0, 0x19]));
     await sleep(1000);
 }
 
 /** End print sequence — advance paper */
 async function endPrint() {
     log('Ending print sequence...');
     await sendBuffer(Buffer.from([0x0a, 0x0a, 0x0a, 0x9a]));
 }
 
 /**
  * Convert a Jimp image to ESC/POS raster bands and send each band separately.
  * Uses image.bitmap.width as row stride to avoid misalignment after resize/composite.
  */
 async function printJimpImage(image) {
     // 1. Resize to printer width preserving aspect ratio
     const ratio  = PRINTER_WIDTH / image.getWidth();
     const height = Math.round(image.getHeight() * ratio);
     image.resize(PRINTER_WIDTH, height);
 
     // 2. Add white padding top and bottom
     const padded = new Jimp(PRINTER_WIDTH, image.getHeight() + PADDING_PX * 2, 0xFFFFFFFF);
     padded.composite(image, 0, PADDING_PX);
     image = padded;
 
     // 3. Convert to greyscale
     image.greyscale().contrast(0.1);
 
     const w          = image.getWidth();
     const h          = image.getHeight();
     const stride     = image.bitmap.width; // actual row stride in pixels (may differ from w)
     const bytesPerRow = Math.ceil(w / 8);  // 384 / 8 = 48
     const data       = image.bitmap.data;  // raw RGBA buffer
 
     log(`Print job: w=${w} h=${h} stride=${stride} bytesPerRow=${bytesPerRow} bands=${Math.ceil(h / BAND_HEIGHT)}`);
 
     // 4. Send image in bands
     for (let yStart = 0; yStart < h; yStart += BAND_HEIGHT) {
         const sliceHeight = Math.min(BAND_HEIGHT, h - yStart);
         const pixels      = Buffer.alloc(bytesPerRow * sliceHeight, 0);
 
         for (let y = 0; y < sliceHeight; y++) {
             for (let x = 0; x < w; x++) {
                 const srcY = yStart + y;
                 const idx  = (srcY * stride + x) * 4; // RGBA: 4 bytes per pixel, stride for row width
                 const r    = data[idx];
                 const g    = data[idx + 1];
                 const b    = data[idx + 2];
                 const grey = 0.299 * r + 0.587 * g + 0.114 * b; // luminance
                 if (grey < 128) { // dark pixel = printed dot
                     const byteIndex = y * bytesPerRow + Math.floor(x / 8);
                     const bitIndex  = 7 - (x % 8);
                     pixels[byteIndex] |= (1 << bitIndex);
                 }
             }
         }
 
         // ESC/POS GS v 0 band header
         const header = Buffer.from([
             0x1d, 0x76, 0x30, 0x00,
             bytesPerRow & 0xff,
             (bytesPerRow >> 8) & 0xff,
             sliceHeight & 0xff,
             (sliceHeight >> 8) & 0xff
         ]);
 
         await sendBuffer(Buffer.concat([header, pixels]));
         log(`  band y=${yStart}-${yStart + sliceHeight - 1} sent`);
         await sleep(BAND_DELAY);
     }
 }
 // ──────────────────────────────────────────────────────────────────────────────
 
 // ── BLE CONNECTION ────────────────────────────────────────────────────────────
 function connectPrinter() {
     return new Promise((resolve, reject) => {
         if (connected) return resolve();
         if (connecting) return reject(new Error('Already connecting'));
         connecting = true;
         log('Starting BLE scan...');
 
         const timeout = setTimeout(() => {
             noble.stopScanning();
             connecting = false;
             reject(new Error('Scan timeout — printer not found'));
         }, 15000);
 
         noble.on('stateChange', state => {
             if (state === 'poweredOn') {
                 noble.startScanning([], false);
             } else {
                 noble.stopScanning();
                 clearTimeout(timeout);
                 connecting = false;
                 reject(new Error(`BLE state: ${state}`));
             }
         });
 
         let found = false;
         noble.on('discover', async (p) => {
             if (found) return;
             const name = p.advertisement.localName || '';
             const addr = p.address || '';
             log(`Found: "${name}" (${addr})`);
 
             const nameMatch = name === PRINTER_NAME;
             const macMatch  = addr.toLowerCase() === PRINTER_MAC.toLowerCase();
 
             if (nameMatch || macMatch) {
                 found = true;
                 clearTimeout(timeout);
                 noble.stopScanning();
                 noble.removeAllListeners('discover');
                 peripheral = p;
 
                 log(`Connecting to "${name}"...`);
                 p.connect(async err => {
                     if (err) {
                         connecting = false;
                         return reject(new Error(`Connect failed: ${err}`));
                     }
 
                     log('Discovering services...');
                     p.discoverAllServicesAndCharacteristics(async (err, services, chars) => {
                         if (err) {
                             connecting = false;
                             return reject(new Error(`Service discovery failed: ${err}`));
                         }
 
                         writeChar = chars.find(c => c.uuid === WRITE_UUID);
                         if (!writeChar) {
                             connecting = false;
                             log('Available characteristic UUIDs:');
                             chars.forEach(c => log(`  ${c.uuid}`));
                             return reject(new Error('Write characteristic not found'));
                         }
 
                         connected  = true;
                         connecting = false;
                         log('Printer connected and ready!');
 
                         p.once('disconnect', () => {
                             log('Printer disconnected');
                             connected  = false;
                             writeChar  = null;
                             peripheral = null;
                         });
 
                         resolve();
                     });
                 });
             }
         });
 
         if (noble.state === 'poweredOn') {
             noble.startScanning([], false);
         }
     });
 }
 
 function disconnectPrinter() {
     return new Promise((resolve) => {
         if (!peripheral) return resolve();
         peripheral.disconnect(() => {
             connected  = false;
             writeChar  = null;
             peripheral = null;
             log('Disconnected');
             resolve();
         });
     });
 }
 // ──────────────────────────────────────────────────────────────────────────────
 
 // ── HTTP SERVER ───────────────────────────────────────────────────────────────
 const server = http.createServer(async (req, res) => {
     const respond = (status, body) => {
         res.writeHead(status, { 'Content-Type': 'application/json' });
         res.end(JSON.stringify(body));
     };
 
     // GET /status
     if (req.method === 'GET' && req.url === '/status') {
         return respond(200, { connected, printer: PRINTER_NAME, mac: PRINTER_MAC });
     }
 
     // POST /connect
     if (req.method === 'POST' && req.url === '/connect') {
         try {
             await connectPrinter();
             return respond(200, { ok: true, message: 'Connected' });
         } catch (e) {
             return respond(500, { ok: false, error: e.message });
         }
     }
 
     // POST /disconnect
     if (req.method === 'POST' && req.url === '/disconnect') {
         await disconnectPrinter();
         return respond(200, { ok: true, message: 'Disconnected' });
     }
 
     // POST /print
     if (req.method === 'POST' && req.url === '/print') {
         if (!connected) {
             log('Not connected — attempting auto-connect...');
             try {
                 await connectPrinter();
             } catch (e) {
                 return respond(503, { ok: false, error: `Auto-connect failed: ${e.message}` });
             }
         }
 
         const form = formidable({ multiples: false, uploadDir: '/tmp', keepExtensions: true });
         form.parse(req, async (err, fields, files) => {
             if (err) return respond(400, { ok: false, error: `Form parse error: ${err.message}` });
 
             const file = files.image;
             if (!file) return respond(400, { ok: false, error: 'Missing "image" field in form data' });
 
             const filePath = Array.isArray(file) ? file[0].filepath : file.filepath;
             log(`Received image: ${filePath}`);
 
             try {
                 const image = await Jimp.read(filePath);
                 log('Starting print job...');
                 dryRunChunkCount = 0; // reset counters
                 dryRunByteCount  = 0;
                 await initPrinter();
                 await startPrint();
                 await printJimpImage(image);
                 await endPrint();
                 if (DRY_RUN) {
                     log(`[DRY RUN] Total: ${dryRunChunkCount} chunks, ${dryRunByteCount} bytes — nothing sent to printer`);
                 }
                 log('Print job complete');
                 fs.unlink(filePath, () => {});
                 return respond(200, { ok: true, message: 'Printed successfully' });
             } catch (e) {
                 log(`Print error: ${e.message}`);
                 return respond(500, { ok: false, error: e.message });
             }
         });
         return;
     }
 
     // POST /dryrun
     if (req.method === 'POST' && req.url === '/dryrun') {
         const form = formidable({ multiples: false, uploadDir: '/tmp', keepExtensions: true });
         form.parse(req, async (err, fields, files) => {
             if (err) return respond(400, { ok: false, error: `Form parse error: ${err.message}` });
 
             const file = files.image;
             if (!file) return respond(400, { ok: false, error: 'Missing "image" field in form data' });
 
             const filePath = Array.isArray(file) ? file[0].filepath : file.filepath;
             log(`[DRY RUN] Received image: ${filePath}`);
 
             try {
                 const image = await Jimp.read(filePath);
 
                 // Process image exactly as printJimpImage does, just count instead of send
                 const ratio  = PRINTER_WIDTH / image.getWidth();
                 const height = Math.round(image.getHeight() * ratio);
                 image.resize(PRINTER_WIDTH, height);
 
                 const padded = new Jimp(PRINTER_WIDTH, image.getHeight() + PADDING_PX * 2, 0xFFFFFFFF);
                 padded.composite(image, 0, PADDING_PX);
                 const img = padded;
                 img.greyscale().contrast(0.1);
 
                 const w           = img.getWidth();
                 const h           = img.getHeight();
                 const stride      = img.bitmap.width;
                 const bytesPerRow = Math.ceil(w / 8);
                 const totalBands  = Math.ceil(h / BAND_HEIGHT);
 
                 let totalChunks = 0;
                 let totalBytes  = 0;
 
                 for (let yStart = 0; yStart < h; yStart += BAND_HEIGHT) {
                     const sliceHeight = Math.min(BAND_HEIGHT, h - yStart);
                     const bandBytes   = 8 + bytesPerRow * sliceHeight; // header + pixels
                     const bandChunks  = Math.ceil(bandBytes / CHUNK_SIZE);
                     totalChunks += bandChunks;
                     totalBytes  += bandBytes;
                 }
 
                 // Also count init/start/end command bytes
                 const commandBytes  = 2 + 4 + 4; // initPrinter + startPrint + endPrint
                 const commandChunks = Math.ceil(commandBytes / CHUNK_SIZE);
                 totalChunks += commandChunks;
                 totalBytes  += commandBytes;
 
                 const result = {
                     ok: true,
                     image: { width: w, height: h, stride, bytesPerRow },
                     bands: { count: totalBands, heightEach: BAND_HEIGHT },
                     chunks: { total: totalChunks, size: CHUNK_SIZE },
                     bytes: { total: totalBytes },
                     estimatedPrintTimeMs: totalChunks * CHUNK_DELAY + Math.floor(totalChunks / CHUNK_BURST) * BURST_DELAY + totalBands * BAND_DELAY
                 };
 
                 log(`[DRY RUN] ${JSON.stringify(result)}`);
                 fs.unlink(filePath, () => {});
                 return respond(200, result);
             } catch (e) {
                 log(`[DRY RUN] Error: ${e.message}`);
                 return respond(500, { ok: false, error: e.message });
             }
         });
         return;
     }
 
     respond(404, { ok: false, error: 'Not found' });
 });
 
 server.listen(PORT, () => {
     log(`Printer server running on http://localhost:${PORT}`);
     log(`POST /print with multipart form field "image" to print`);
 });
 
 // ── AUTO-CONNECT ON STARTUP ───────────────────────────────────────────────────
 noble.once('stateChange', state => {
     if (state === 'poweredOn' && !connected && !connecting) {
         log('BLE powered on — connecting to printer on startup...');
         connectPrinter()
             .then(() => log('Startup connection successful — ready to print'))
             .catch(err => log(`Startup connection failed: ${err.message} — will retry on first /print`));
     }
 });