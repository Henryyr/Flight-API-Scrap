/**
 * filter.js
 * Transformasi raw response Flightradar24 airport.json
 * menjadi data schedule penerbangan yang bersih & siap pakai.
 *
 * Struktur raw FR24:
 * result.response.airport.pluginData.schedule.arrivals.data[]
 * result.response.airport.pluginData.schedule.departures.data[]
 *
 * Setiap item:
 *   flight.identification.number.default   → nomor penerbangan (GA-405)
 *   flight.identification.callsign         → callsign (GIA405)
 *   flight.airline.name                    → nama maskapai
 *   flight.airline.code.iata              → kode maskapai IATA
 *   flight.aircraft.model.text            → tipe pesawat
 *   flight.aircraft.registration          → registrasi pesawat
 *   flight.airport.origin / destination   → info bandara
 *   flight.time.scheduled.departure/arrival → jadwal (unix timestamp)
 *   flight.time.real.departure/arrival     → aktual (unix timestamp)
 *   flight.time.estimated.departure/arrival → estimasi (unix timestamp)
 *   flight.status.text                     → status teks
 *   flight.status.live                     → apakah live
 */

// ─── Utility ─────────────────────────────────────────────────────────────────

/**
 * Konversi unix timestamp ke format ISO string (atau null jika tidak ada)
 */
function toISO(ts) {
  if (!ts) return null;
  return new Date(ts * 1000).toISOString();
}

/**
 * Konversi unix timestamp ke format waktu lokal (HH:MM) berdasarkan timezone
 */
function toLocalTime(ts, timezone = "Asia/Makassar") {
  if (!ts) return null;
  return new Date(ts * 1000).toLocaleTimeString("id-ID", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/**
 * Hitung delay dalam menit antara scheduled vs actual/estimated
 */
function calcDelay(scheduled, actual) {
  if (!scheduled || !actual) return null;
  const diff = Math.round((actual - scheduled) / 60);
  return diff; // positif = terlambat, negatif = lebih awal
}

/**
 * Normalisasi status menjadi enum yang konsisten
 */
function normalizeStatus(statusText, live) {
  if (!statusText) return "UNKNOWN";
  const s = statusText.toLowerCase();
  if (s.includes("landed") || s.includes("arrived")) return "ARRIVED";
  if (s.includes("airborne") || s.includes("en route") || live)
    return "EN_ROUTE";
  if (s.includes("boarding")) return "BOARDING";
  if (s.includes("departed") || s.includes("took off")) return "DEPARTED";
  if (s.includes("cancelled") || s.includes("canceled")) return "CANCELLED";
  if (s.includes("delayed")) return "DELAYED";
  if (s.includes("scheduled")) return "SCHEDULED";
  if (s.includes("diverted")) return "DIVERTED";
  return statusText.toUpperCase().replace(/\s+/g, "_");
}

// ─── Transformer utama ────────────────────────────────────────────────────────

/**
 * Transform satu item flight dari raw FR24 ke format bersih
 * @param {Object} item - item dari data[] FR24
 * @param {"arrival"|"departure"} type
 * @param {string} airportIata - kode bandara utama (misal "DPS")
 */
function transformFlight(item, type, airportIata = "DPS") {
  const f = item.flight;
  if (!f) return null;

  const id = f.identification || {};
  const airline = f.airline || {};
  const aircraft = f.aircraft || {};
  const time = f.time || {};
  const status = f.status || {};
  const origin = f.airport?.origin || {};
  const destination = f.airport?.destination || {};

  // Tentukan bandara "lawan" (bukan DPS)
  const otherAirport = type === "arrival" ? origin : destination;
  const otherCode =
    otherAirport?.code?.iata || otherAirport?.code?.icao || null;
  const otherName = otherAirport?.name || null;
  const otherCity = otherAirport?.position?.region?.city || null;
  const otherCountry = otherAirport?.position?.country?.name || null;
  const otherTimezone = otherAirport?.timezone?.name || null;

  // Waktu jadwal
  const scheduledTs =
    type === "arrival" ? time.scheduled?.arrival : time.scheduled?.departure;
  const actualTs =
    type === "arrival" ? time.real?.arrival : time.real?.departure;
  const estimatedTs =
    type === "arrival" ? time.estimated?.arrival : time.estimated?.departure;

  // Gunakan estimasi kalau aktual belum ada
  const effectiveTs = actualTs || estimatedTs;
  const delay = calcDelay(scheduledTs, effectiveTs);

  const flightNumber = id.number?.default || id.number?.alternative || null;
  const callsign = id.callsign || null;

  // Terminal & gate (jika tersedia)
  const terminal =
    type === "arrival" ? destination?.info?.terminal : origin?.info?.terminal;
  const gate =
    type === "arrival" ? destination?.info?.gate : origin?.info?.gate;
  const baggage = type === "arrival" ? destination?.info?.baggage : null;

  return {
    // Identitas penerbangan
    flightNumber,
    callsign,
    type, // "arrival" | "departure"

    // Maskapai
    airline: {
      name: airline.name || null,
      iata: airline.code?.iata || null,
      icao: airline.code?.icao || null,
    },

    // Pesawat
    aircraft: {
      model: aircraft.model?.text || null,
      registration: aircraft.registration || null,
    },

    // Rute
    route: {
      airportCode: otherCode,
      airportName: otherName,
      city: otherCity,
      country: otherCountry,
    },

    // Waktu (semua dalam ISO string & local time WITA)
    time: {
      scheduled: toISO(scheduledTs),
      scheduledLocal: toLocalTime(scheduledTs, "Asia/Makassar"),
      actual: toISO(actualTs),
      actualLocal: toLocalTime(actualTs, "Asia/Makassar"),
      estimated: toISO(estimatedTs),
      estimatedLocal: toLocalTime(estimatedTs, "Asia/Makassar"),
      delayMinutes: delay,
    },

    // Status
    status: normalizeStatus(status.text, status.live),
    statusText: status.text || null,
    isLive: !!status.live,

    // Info gate/terminal (jika tersedia)
    terminal: terminal || null,
    gate: gate || null,
    baggage: baggage || null,
  };
}

// ─── Filter & sort ────────────────────────────────────────────────────────────

/**
 * Filter flight yang tidak valid / data kosong
 */
function isValidFlight(flight) {
  if (!flight) return false;
  if (!flight.flightNumber && !flight.callsign) return false;
  if (!flight.time.scheduled) return false;
  return true;
}

/**
 * Transformasi full response FR24 → schedule bersih
 * @param {Object} rawResponse - raw JSON dari FR24
 * @param {Object} options
 * @param {string} [options.airportIata="DPS"]
 * @param {"arrivals"|"departures"|"both"} [options.mode="both"]
 * @param {boolean} [options.filterCancelled=false] - true = hapus cancelled
 * @param {number} [options.hoursWindow] - tampilkan hanya N jam ke depan/belakang
 */
function parseSchedule(rawResponse, options = {}) {
  const {
    airportIata = "DPS",
    mode = "both",
    filterCancelled = false,
    hoursWindow = null,
  } = options;

  // Navigasi ke data schedule
  const pluginData = rawResponse?.result?.response?.airport?.pluginData;

  if (!pluginData?.schedule) {
    return {
      error: "Data schedule tidak ditemukan dalam response",
      raw: rawResponse,
    };
  }

  const schedule = pluginData.schedule;

  // Info bandara
  const airportInfo = rawResponse?.result?.response?.airport?.info;
  const airport = {
    iata: airportIata,
    name: airportInfo?.name || null,
    city: airportInfo?.position?.region?.city || null,
    country: airportInfo?.position?.country?.name || null,
    timezone: airportInfo?.timezone?.name || "Asia/Makassar",
  };

  // Pagination
  const arrivalsMeta = schedule.arrivals;
  const departuresMeta = schedule.departures;

  let arrivals = [];
  let departures = [];

  // Proses arrivals
  if (mode !== "departures" && arrivalsMeta?.data) {
    arrivals = arrivalsMeta.data
      .map((item) => transformFlight(item, "arrival", airportIata))
      .filter(isValidFlight);
  }

  // Proses departures
  if (mode !== "arrivals" && departuresMeta?.data) {
    departures = departuresMeta.data
      .map((item) => transformFlight(item, "departure", airportIata))
      .filter(isValidFlight);
  }

  // Filter cancelled (opsional)
  if (filterCancelled) {
    arrivals = arrivals.filter((f) => f.status !== "CANCELLED");
    departures = departures.filter((f) => f.status !== "CANCELLED");
  }

  // Filter window waktu (opsional)
  if (hoursWindow) {
    const now = Date.now();
    const windowMs = hoursWindow * 60 * 60 * 1000;
    const inWindow = (flight) => {
      const ts = flight.time.scheduled;
      if (!ts) return false;
      const diff = Math.abs(new Date(ts).getTime() - now);
      return diff <= windowMs;
    };
    arrivals = arrivals.filter(inWindow);
    departures = departures.filter(inWindow);
  }

  // Sort by scheduled time
  const byScheduled = (a, b) => {
    const ta = a.time.scheduled || "";
    const tb = b.time.scheduled || "";
    return ta.localeCompare(tb);
  };
  arrivals.sort(byScheduled);
  departures.sort(byScheduled);

  return {
    airport,
    fetchedAt: new Date().toISOString(),
    pagination: {
      arrivals: {
        page: arrivalsMeta?.page || 1,
        total: arrivalsMeta?.totalCount || arrivals.length,
      },
      departures: {
        page: departuresMeta?.page || 1,
        total: departuresMeta?.totalCount || departures.length,
      },
    },
    arrivals,
    departures,
    // Combined & sorted (untuk tampilan papan tunggal)
    combined: [...arrivals, ...departures].sort(byScheduled),
  };
}

module.exports = {
  parseSchedule,
  transformFlight,
  normalizeStatus,
  toISO,
  toLocalTime,
};
