/**
 * Flight Schedule Proxy Server
 * Usage:  node server.js
 *
 * Endpoints:
 *   GET /schedule?code=DPS&type=both&page=1&limit=10
 *   GET /schedule?code=DPS&type=arrivals
 *   GET /schedule?code=DPS&type=departures
 *   GET /schedule?code=DPS&filterCancelled=true&hoursWindow=6
 *   GET /schedule?code=DPS&mode=puppeteer   ← browser headless
 *   GET /schedule?code=DPS&raw=true         ← data mentah
 *   GET /health
 */

const http = require("http");
const https = require("https");
const url = require("url");
const { parseSchedule } = require("./filter");

const PORT = 3000;

// ─── Fetch dengan browser-like headers ───────────────────────────────────────
function fetchWithHeaders(targetUrl) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(targetUrl);
    const options = {
      hostname: parsedUrl.hostname,
      path: parsedUrl.pathname + parsedUrl.search,
      method: "GET",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Accept: "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9,id;q=0.8",
        "Accept-Encoding": "gzip, deflate, br",
        Referer: "https://www.flightradar24.com/",
        Origin: "https://www.flightradar24.com",
        "Cache-Control": "no-cache",
        "sec-ch-ua":
          '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "same-site",
        Connection: "keep-alive",
      },
    };

    const req = https.request(options, (res) => {
      let rawData = [];
      let stream = res;
      const zlib = require("zlib");
      const enc = res.headers["content-encoding"];
      if (enc === "gzip") stream = res.pipe(zlib.createGunzip());
      else if (enc === "br") stream = res.pipe(zlib.createBrotliDecompress());
      else if (enc === "deflate") stream = res.pipe(zlib.createInflate());

      stream.on("data", (chunk) => rawData.push(chunk));
      stream.on("end", () => {
        const body = Buffer.concat(rawData).toString("utf-8");
        if (res.statusCode === 200) {
          try {
            resolve({ success: true, data: JSON.parse(body), statusCode: 200 });
          } catch {
            resolve({
              success: false,
              error: "Failed to parse JSON",
              body,
              statusCode: res.statusCode,
            });
          }
        } else {
          resolve({
            success: false,
            statusCode: res.statusCode,
            error: `HTTP ${res.statusCode}`,
            body,
          });
        }
      });
      stream.on("error", reject);
    });

    req.on("error", reject);
    req.setTimeout(15000, () => {
      req.destroy();
      reject(new Error("Request timeout"));
    });
    req.end();
  });
}

// ─── Fetch pakai Puppeteer (fallback) ────────────────────────────────────────
async function fetchWithPuppeteer(targetUrl) {
  let puppeteer;
  try {
    puppeteer = require("puppeteer");
  } catch {
    throw new Error(
      "Puppeteer tidak terinstall. Jalankan: npm install puppeteer",
    );
  }

  const browser = await puppeteer.launch({
    headless: "new",
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
    ],
  });
  try {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    );
    await page.goto("https://www.flightradar24.com/data/airports/dps", {
      waitUntil: "networkidle2",
      timeout: 30000,
    });

    const result = await page.evaluate(async (apiUrl) => {
      try {
        const res = await fetch(apiUrl, {
          headers: {
            Accept: "application/json",
            "Accept-Language": "en-US,en;q=0.9",
            Referer: "https://www.flightradar24.com/",
          },
        });
        const data = await res.json();
        return { success: true, data, statusCode: res.status };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }, targetUrl);

    return result;
  } finally {
    await browser.close();
  }
}

// ─── Cache in-memory (TTL 60 detik) ──────────────────────────────────────────
const cache = new Map();
const CACHE_TTL = 60 * 1000;

function getCache(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > CACHE_TTL) {
    cache.delete(key);
    return null;
  }
  return entry.data;
}
function setCache(key, data) {
  cache.set(key, { data, timestamp: Date.now() });
}

// ─── HTTP Server ──────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const parsedReq = url.parse(req.url, true);
  const pathname = parsedReq.pathname;

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // ── GET /schedule ─────────────────────────────────────────────────────────
  if (pathname === "/schedule" && req.method === "GET") {
    const {
      code = "DPS",
      page = 1,
      limit = 10,
      mode, // "puppeteer" → browser headless
      type = "both", // "arrivals" | "departures" | "both"
      raw, // "true" → data mentah FR24
      filterCancelled = "false", // "true" → sembunyikan cancelled
      hoursWindow, // "6" → hanya 6 jam ke depan/belakang
    } = parsedReq.query;

    const targetUrl =
      `https://api.flightradar24.com/common/v1/airport.json` +
      `?code=${code}&plugin[]=schedule` +
      `&plugin-setting[schedule][mode]=${type === "departures" ? "departures" : "arrivals"}` +
      `&page=${page}&limit=${limit}`;

    const cacheKey = `${code}|${type}|${page}|${limit}`;
    const cached = getCache(cacheKey);
    if (cached) {
      console.log(`[CACHE HIT] ${code} type=${type}`);
      res.writeHead(200);
      res.end(JSON.stringify({ source: "cache", ...cached }));
      return;
    }

    console.log(`[FETCH] ${code} type=${type}`);

    try {
      let result = await fetchWithHeaders(targetUrl);

      if (!result.success && mode === "puppeteer") {
        console.log(
          `[PUPPETEER] Headers gagal (${result.statusCode}), mencoba browser headless...`,
        );
        result = await fetchWithPuppeteer(targetUrl);
      }

      if (result.success) {
        if (raw === "true") {
          const payload = { source: "live", raw: true, data: result.data };
          setCache(cacheKey, payload);
          res.writeHead(200);
          res.end(JSON.stringify(payload));
          return;
        }

        const schedule = parseSchedule(result.data, {
          airportIata: code.toUpperCase(),
          mode: type,
          filterCancelled: filterCancelled === "true",
          hoursWindow: hoursWindow ? parseInt(hoursWindow) : null,
        });

        const payload = { source: "live", ...schedule };
        setCache(cacheKey, payload);
        res.writeHead(200);
        res.end(JSON.stringify(payload));
      } else {
        res.writeHead(result.statusCode || 502);
        res.end(
          JSON.stringify({
            error: result.error,
            statusCode: result.statusCode,
            hint:
              result.statusCode === 403
                ? "Cloudflare memblokir request. Tambahkan &mode=puppeteer untuk pakai browser headless."
                : undefined,
          }),
        );
      }
    } catch (err) {
      console.error("[ERROR]", err.message);
      res.writeHead(500);
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ── GET /health ───────────────────────────────────────────────────────────
  if (pathname === "/health") {
    res.writeHead(200);
    res.end(
      JSON.stringify({ status: "ok", timestamp: new Date().toISOString() }),
    );
    return;
  }

  // ── 404 ───────────────────────────────────────────────────────────────────
  res.writeHead(404);
  res.end(
    JSON.stringify({
      error: "Not found",
      routes: [
        "GET /schedule?code=DPS&type=both&page=1&limit=10",
        "GET /schedule?code=DPS&type=arrivals",
        "GET /schedule?code=DPS&type=departures",
        "GET /schedule?code=DPS&filterCancelled=true&hoursWindow=6",
        "GET /schedule?code=DPS&mode=puppeteer",
        "GET /schedule?code=DPS&raw=true",
        "GET /health",
      ],
    }),
  );
});

server.listen(PORT, () => {
  console.log(`✈️  Flight Proxy Server berjalan di http://localhost:${PORT}`);
  console.log(`\nContoh:`);
  console.log(
    `  curl "http://localhost:${PORT}/schedule?code=DPS&type=arrivals&limit=20"`,
  );
  console.log(
    `  curl "http://localhost:${PORT}/schedule?code=DPS&type=departures&filterCancelled=true"`,
  );
  console.log(
    `  curl "http://localhost:${PORT}/schedule?code=DPS&hoursWindow=6"`,
  );
  console.log(
    `  curl "http://localhost:${PORT}/schedule?code=DPS&mode=puppeteer"`,
  );
});
