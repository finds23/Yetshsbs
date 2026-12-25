/**
 * YetiPelis (yetipelis.com) - plugin para Nuvio
 * Series y peliculas.
 *
 * Flujo (sacado de la captura del marcador):
 *  1. TMDB -> titulo -> slug -> pagina /series/<slug>/season/S/episode/E
 *  2. En el HTML: /api/player-pass?t=tv:<tmdb>:<token>
 *  3. GET /api/player-pass?t=...  -> {"ok":true,"pass":"v1....","ttl":600}
 *  4. GET api-encrypted.moviemaster.lat/servers?tmdb&type=tv&season&episode&pass=  -> lista de servidores
 *     Peliculas: pagina /movie/<slug>-<anio>, token movie:<tmdb>:<token> y type=movie (sin temporada)
 *  5. GET <servidor.video> -> {"type":"hls","url":"https://px1.moviemaster.lat/n/....m3u8"}
 *
 * MODO DIAGNOSTICO: con DEBUG = true se agrega una tarjeta "DIAGNOSTICO" con cada paso.
 * Con DEBUG = false nunca sale, ni cuando no hay enlaces. Para revisar un fallo, ponerlo en true.
 */

var VERSION = "1.3.2";
var DEBUG = false;

var BASE_URL = "https://yetipelis.com";
var API_URL = "https://api-encrypted.moviemaster.lat";
var TMDB_API_KEY = "1c29a5198ee1854bd5eb45dbe8d17d92";
var TMDB_BASE_URL = "https://api.themoviedb.org/3";
var UA = "Mozilla/5.0 (Linux; Android 13; moto g82 5G) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36";

// Switches
var SOLO_LATINO = false;        // true = ignora castellano y subtitulado
var INCLUIR_DIRECTO = true;     // servidores con mode "directo" (el de la captura dio "Failed to fetch" en el navegador)
var LEER_LISTA_M3U8 = true;     // pide la lista maestra para saber la calidad real (y comprobar que los encabezados sirven)

var LANG_LABELS = {
  LAT: "\uD83C\uDDF2\uD83C\uDDFD LATINO",
  ESP: "\uD83C\uDDEA\uD83C\uDDF8 CASTELLANO",
  SUB: "\uD83C\uDF10 SUBTITULADO"
};

// ---------- diagnostico ----------
var TRACE = [];
var FAIL = null;
function addTrace(prefix, stage, msg) {
  TRACE.push((prefix + "[" + stage + "] " + msg).replace(/\s+/g, " ").slice(0, 170));
}
function trace(stage, msg) { addTrace("", stage, msg); }
function ok(stage, msg) { addTrace("\u2714 ", stage, msg); }
function fail(stage, msg) { if (!FAIL) FAIL = stage; addTrace("\u2716 ", stage, msg); }
function shortErr(e) { return String((e && e.message) || e).replace(/ en https?:\/\/\S+/, ""); }
function diagnostic(count) {
  if (!DEBUG) return [];
  var lines = ["v" + VERSION].concat(TRACE);
  lines.push(count > 0
    ? "\u2192 " + count + " stream(s)"
    : "\u2192 SIN STREAMS. Fallo en: " + (FAIL || "desconocido"));
  return [{
    name: "YetiPelis",
    title: "",
    url: BASE_URL + "/",
    quality: "\uD83D\uDEE0 DIAGNOSTICO (no reproducir)\n" + lines.join("\n"),
    headers: {}
  }];
}

// ---------- utilidades puras ----------
function slugify(text) {
  return String(text || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " y ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function decodeEntities(s) {
  return String(s).replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

// Devuelve el valor de t ("tv:80968:AVJ0..." o "movie:12620:77YI...") del tmdbId pedido
function extractPassToken(html, tmdbId, kind) {
  var re = /player-pass\?t=([^&"'\s<>\\]+)/g;
  var m, first = null;
  while ((m = re.exec(String(html || ""))) !== null) {
    var t;
    try { t = decodeURIComponent(m[1]); } catch (e) { t = m[1]; }
    if (!first) first = t;
    if (t.indexOf((kind || "tv") + ":" + tmdbId + ":") === 0) return t;
  }
  return null; // si ninguno coincide con el tmdbId, mejor no arriesgar otro titulo
}

// Enlaces /series/<slug> encontrados en una pagina de busqueda
function extractSeriesSlugs(html) {
  var re = /href=["']?(?:https?:\/\/yetipelis\.com)?\/series\/([a-z0-9-]+)(?=["'\/?#\s>])/gi;
  var out = [], m;
  while ((m = re.exec(String(html || ""))) !== null) {
    if (out.indexOf(m[1]) === -1) out.push(m[1]);
  }
  return out;
}

// Lista de servidores de /servers -> arreglo limpio
function parseServers(json) {
  var list = (json && json.servers) || [];
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var s = list[i];
    if (!s || !s.video) continue;
    out.push({
      n: i + 1,
      name: s.name || ("Servidor " + (i + 1)),
      lang: String(s.lang || "LAT").toUpperCase(),
      mode: s.mode || "",
      type: s.type || "hls",
      q: s.q && s.q.length ? s.q[0] : null,
      video: decodeEntities(s.video)
    });
  }
  return out;
}

// Enlaces /movie/<slug> encontrados en una pagina de busqueda
function extractMovieSlugs(html) {
  var re = /href=["']?(?:https?:\/\/yetipelis\.com)?\/movie\/([a-z0-9-]+)(?=["'\/?#\s>])/gi;
  var out = [], m;
  while ((m = re.exec(String(html || ""))) !== null) {
    if (out.indexOf(m[1]) === -1) out.push(m[1]);
  }
  return out;
}

// De la lista maestra HLS: la mayor altura (RESOLUTION=1280x720 -> 720)
function maxHeight(m3u8Text) {
  var re = /RESOLUTION=\d+x(\d+)/g, m, best = 0;
  while ((m = re.exec(String(m3u8Text || ""))) !== null) {
    var h = parseInt(m[1], 10);
    if (h > best) best = h;
  }
  return best || null;
}

function qualityLabel(h) {
  if (!h) return "HD";
  if (h >= 2000) return "4K";
  return h + "p";
}

function buildQuality(server, height) {
  var h = height || server.q || null;
  var lang = LANG_LABELS[server.lang] || ("\uD83C\uDF10 " + server.lang);
  var tipo = server.type === "hls" ? "HLS" : "MP4";
  var modo = server.mode ? " \u00B7 " + server.mode : "";
  // El numero de idioma va primero para que un orden alfabetico deje latino arriba
  var rank = server.lang === "LAT" ? 1 : server.lang === "ESP" ? 2 : server.lang === "SUB" ? 3 : 4;
  return rank + " " + lang + " \u00B7 " + server.name + "\n" + qualityLabel(h) + " | WEB-DL\n\uD83D\uDCFA " + tipo + modo;
}

// ---------- red ----------
async function fetchRaw(url, headers) {
  var response = await fetch(url, { headers: headers || {}, redirect: "follow" });
  if (!response.ok) throw new Error("HTTP " + response.status + " en " + url);
  return await response.text();
}

var PAGE_HEADERS = {
  "User-Agent": UA,
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7"
};
var API_HEADERS = {
  "User-Agent": UA,
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "es-MX,es;q=0.9",
  "Referer": BASE_URL + "/",
  "Origin": BASE_URL
};
var STREAM_HEADERS = {
  "User-Agent": UA,
  "Referer": BASE_URL + "/",
  "Origin": BASE_URL
};

async function getTitles(tmdbId) {
  var names = [];
  var langs = ["es-MX", "en-US"];
  for (var i = 0; i < langs.length; i++) {
    try {
      var txt = await fetchRaw(TMDB_BASE_URL + "/tv/" + tmdbId + "?api_key=" + TMDB_API_KEY + "&language=" + langs[i], { "User-Agent": UA, "Accept": "application/json" });
      var j = JSON.parse(txt);
      if (j.name && names.indexOf(j.name) === -1) names.push(j.name);
      if (j.original_name && names.indexOf(j.original_name) === -1) names.push(j.original_name);
    } catch (e) {
      trace("TMDB", langs[i] + ": " + shortErr(e));
    }
  }
  return names;
}

// Busca la pagina del episodio y saca el token t. Devuelve { t, pageUrl } o null
async function findEpisodePage(tmdbId, season, episode, names) {
  var slugs = [];
  names.forEach(function (n) {
    var s = slugify(n);
    if (s && slugs.indexOf(s) === -1) slugs.push(s);
  });
  slugs = slugs.slice(0, 4);
  trace("BUSQUEDA", "slugs: " + (slugs.join(", ") || "(ninguno)"));

  async function probe(slug) {
    var pageUrl = BASE_URL + "/series/" + slug + "/season/" + season + "/episode/" + episode;
    try {
      var html = await fetchRaw(pageUrl, Object.assign({ "Referer": BASE_URL + "/" }, PAGE_HEADERS));
      var t = extractPassToken(html, tmdbId);
      if (t) return { t: t, pageUrl: pageUrl };
      trace("BUSQUEDA", slug + ": pagina ok pero sin token de tmdb " + tmdbId);
    } catch (e) {
      trace("BUSQUEDA", slug + ": " + shortErr(e));
    }
    return null;
  }

  var results = await Promise.all(slugs.map(probe));
  for (var i = 0; i < results.length; i++) if (results[i]) { ok("BUSQUEDA", "slug " + slugs[i]); return results[i]; }

  // Respaldo (formato de la busqueda sin comprobar): /search?q=
  for (var k = 0; k < Math.min(names.length, 2); k++) {
    try {
      var sh = await fetchRaw(BASE_URL + "/search?q=" + encodeURIComponent(names[k]), Object.assign({ "Referer": BASE_URL + "/" }, PAGE_HEADERS));
      var found = extractSeriesSlugs(sh).filter(function (s) { return slugs.indexOf(s) === -1; }).slice(0, 3);
      trace("BUSQUEDA", "buscador '" + names[k] + "': " + (found.join(", ") || "sin enlaces /series/"));
      var res = await Promise.all(found.map(probe));
      for (var r = 0; r < res.length; r++) if (res[r]) { ok("BUSQUEDA", "slug " + found[r] + " (buscador)"); return res[r]; }
    } catch (e2) {
      trace("BUSQUEDA", "buscador: " + shortErr(e2));
    }
  }
  return null;
}

// Titulos (es-MX, en-US, original) y anios de una pelicula
async function getMovieInfo(tmdbId) {
  var names = [], years = [];
  var langs = ["es-MX", "en-US"];
  for (var i = 0; i < langs.length; i++) {
    try {
      var txt = await fetchRaw(TMDB_BASE_URL + "/movie/" + tmdbId + "?api_key=" + TMDB_API_KEY + "&language=" + langs[i], { "User-Agent": UA, "Accept": "application/json" });
      var j = JSON.parse(txt);
      if (j.title && names.indexOf(j.title) === -1) names.push(j.title);
      if (j.original_title && names.indexOf(j.original_title) === -1) names.push(j.original_title);
      var y = String(j.release_date || "").slice(0, 4);
      if (y && years.indexOf(y) === -1) years.push(y);
    } catch (e) {
      trace("TMDB", langs[i] + ": " + shortErr(e));
    }
  }
  return { names: names, years: years };
}

// Busca la pagina de la pelicula y saca el token t. Devuelve { t, pageUrl } o null
async function findMoviePage(tmdbId, info) {
  var slugs = [];
  function addSlug(s) { if (s && slugs.indexOf(s) === -1) slugs.push(s); }
  info.names.forEach(function (n) {
    var base = slugify(n);
    if (!base) return;
    info.years.forEach(function (y) { addSlug(base + "-" + y); });
  });
  info.names.forEach(function (n) { addSlug(slugify(n)); }); // respaldo sin anio
  slugs = slugs.slice(0, 6);
  trace("BUSQUEDA", "slugs: " + (slugs.join(", ") || "(ninguno)"));

  async function probe(slug) {
    var pageUrl = BASE_URL + "/movie/" + slug;
    try {
      var html = await fetchRaw(pageUrl, Object.assign({ "Referer": BASE_URL + "/" }, PAGE_HEADERS));
      var t = extractPassToken(html, tmdbId, "movie");
      if (t) return { t: t, pageUrl: pageUrl };
      trace("BUSQUEDA", slug + ": pagina ok pero sin token de tmdb " + tmdbId);
    } catch (e) {
      trace("BUSQUEDA", slug + ": " + shortErr(e));
    }
    return null;
  }

  var results = await Promise.all(slugs.map(probe));
  for (var i = 0; i < results.length; i++) if (results[i]) { ok("BUSQUEDA", "slug " + slugs[i]); return results[i]; }

  // Respaldo: buscador del sitio, primero los enlaces que terminan en el anio
  for (var k = 0; k < Math.min(info.names.length, 3); k++) {
    try {
      var sh = await fetchRaw(BASE_URL + "/search?q=" + encodeURIComponent(info.names[k]), Object.assign({ "Referer": BASE_URL + "/" }, PAGE_HEADERS));
      var all = extractMovieSlugs(sh).filter(function (s) { return slugs.indexOf(s) === -1; });
      var sameYear = all.filter(function (s) { return info.years.indexOf(s.slice(-4)) !== -1; });
      var found = sameYear.concat(all.filter(function (s) { return sameYear.indexOf(s) === -1; })).slice(0, 4);
      trace("BUSQUEDA", "buscador '" + info.names[k] + "': " + (found.join(", ") || "sin enlaces /movie/"));
      var res = await Promise.all(found.map(probe));
      for (var r = 0; r < res.length; r++) if (res[r]) { ok("BUSQUEDA", "slug " + found[r] + " (buscador)"); return res[r]; }
    } catch (e2) {
      trace("BUSQUEDA", "buscador: " + shortErr(e2));
    }
  }
  return null;
}

async function getPass(t, pageUrl) {
  var txt = await fetchRaw(BASE_URL + "/api/player-pass?t=" + t, Object.assign({}, API_HEADERS, { "Referer": pageUrl }));
  var j = JSON.parse(txt);
  if (!j || !j.ok || !j.pass) throw new Error("respuesta sin pass: " + txt.slice(0, 80));
  return j.pass;
}

// La pagina pide /video con estos parametros extra; /servers no los incluye.
// Intentos: A = con extras, B = sin extras, C = con extras y solo User-Agent (sin Referer/Origin)
var EXTRA_PARAMS = "&r=1&gap=1&nr=1&nv=1";
var MIN_HEADERS = { "User-Agent": UA, "Accept": "*/*" };
async function fetchVideo(server, tag) {
  var withExtra = server.video.indexOf("&r=1") === -1 ? server.video + EXTRA_PARAMS : server.video;
  var intentos = [
    { n: "A", url: withExtra, h: API_HEADERS },
    { n: "B", url: server.video, h: API_HEADERS },
    { n: "C", url: withExtra, h: MIN_HEADERS }
  ];
  if (withExtra === server.video) intentos = [intentos[0], intentos[2]];
  for (var i = 0; i < intentos.length; i++) {
    var it = intentos[i];
    try {
      var r = await fetch(it.url, { headers: it.h, redirect: "follow" });
      var body = await r.text();
      if (r.ok) { ok("SERVIDOR", tag + " intento " + it.n + " ok"); return body; }
      trace("SERVIDOR", tag + " " + it.n + ": HTTP " + r.status + " " + String(body).slice(0, 70));
    } catch (e) {
      trace("SERVIDOR", tag + " " + it.n + ": " + shortErr(e));
    }
  }
  fail("SERVIDOR", tag + " (" + server.mode + "): fallaron todos los intentos (A=con extras, B=sin extras, C=encabezados minimos)");
  return null;
}

async function resolveServer(server) {
  var tag = "S" + server.n;
  try {
    var txt = await fetchVideo(server, tag);
    if (txt === null) return null;
    var url = null, tipo = server.type;
    try {
      var j = JSON.parse(txt);
      if (j && j.url) { url = j.url; if (j.type) tipo = j.type; }
    } catch (e0) { /* no era JSON */ }
    if (!url) {
      var mm = /https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/.exec(txt);
      if (mm) url = mm[0];
    }
    if (!url) { fail("SERVIDOR", tag + " (" + server.mode + "): sin url en " + txt.slice(0, 60)); return null; }
    server.type = tipo === "hls" || /\.m3u8/.test(url) ? "hls" : "mp4";
    var height = null;
    if (LEER_LISTA_M3U8 && server.type === "hls") {
      try {
        var master = await fetchRaw(url, STREAM_HEADERS);
        height = maxHeight(master);
        ok("SERVIDOR", tag + " (" + server.mode + "): lista m3u8 ok, " + qualityLabel(height));
      } catch (e1) {
        trace("SERVIDOR", tag + " (" + server.mode + "): lista m3u8 no se pudo leer (" + shortErr(e1) + "), se entrega igual");
      }
    } else {
      ok("SERVIDOR", tag + " (" + server.mode + "): url ok");
    }
    var stream = {
      name: "YetiPelis",
      title: "",
      url: url,
      quality: buildQuality(server, height),
      headers: Object.assign({}, STREAM_HEADERS)
    };
    if (server.type === "hls") stream.type = "hls";
    if (DEBUG) stream.quality += "\n\uD83D\uDD17 " + url.slice(0, 70);
    return stream;
  } catch (e) {
    fail("SERVIDOR", tag + " (" + server.mode + "): " + shortErr(e));
    return null;
  }
}

// Orden: latino, castellano, subtitulado y al final otros; dentro de cada idioma, mayor calidad primero
var LANG_ORDER = { LAT: 0, ESP: 1, SUB: 2 };

function sortStreams(streams) {
  function langRank(st) {
    for (var code in LANG_ORDER) if (st.quality.indexOf(LANG_LABELS[code]) !== -1) return LANG_ORDER[code];
    return 3;
  }
  function height(st) {
    var line = st.quality.split("\n")[1] || "";
    if (line.indexOf("4K") === 0) return 2160;
    return parseInt(line, 10) || 0;
  }
  // con empate se respeta el orden del sitio (indice original)
  return streams.map(function (st, i) { return { st: st, i: i }; })
    .sort(function (a, b) { return langRank(a.st) - langRank(b.st) || height(b.st) - height(a.st) || a.i - b.i; })
    .map(function (x) { return x.st; });
}

function finish(streams) {
  if (streams.length === 0) return DEBUG ? [].concat(diagnostic(0)) : [];
  if (DEBUG) return streams.concat(diagnostic(streams.length));
  return streams;
}

// ---------- principal ----------
async function getStreamsAsync(tmdbId, type, season, episode) {
  TRACE = [];
  FAIL = null;
  try {
    var isMovie = type === "movie";
    if (!isMovie && type !== "tv") {
      trace("INICIO", "tipo '" + type + "' sin soporte");
      return finish([]);
    }
    var s = parseInt(season, 10) || 1;
    var e = parseInt(episode, 10) || 1;
    trace("INICIO", "tmdb " + tmdbId + (isMovie ? " pelicula" : " T" + s + "E" + e));

    var page;
    if (isMovie) {
      var info = await getMovieInfo(tmdbId);
      if (!info.names.length) { fail("TMDB", "sin titulos"); return finish([]); }
      trace("TMDB", info.names.join(" | ") + " (" + info.years.join("/") + ")");
      page = await findMoviePage(tmdbId, info);
      if (!page) { fail("PELICULA", "no se encontro la pagina de la pelicula con su token"); return finish([]); }
      ok("PELICULA", "token " + page.t.slice(0, 30));
    } else {
      var names = await getTitles(tmdbId);
      if (!names.length) { fail("TMDB", "sin titulos"); return finish([]); }
      trace("TMDB", names.join(" | "));
      page = await findEpisodePage(tmdbId, s, e, names);
      if (!page) { fail("EPISODIO", "no se encontro la pagina del episodio con su token"); return finish([]); }
      ok("EPISODIO", "token " + page.t.slice(0, 30));
    }

    var pass;
    try {
      pass = await getPass(page.t, page.pageUrl);
      ok("PASE", "player-pass ok");
    } catch (ep) {
      fail("PASE", shortErr(ep));
      return finish([]);
    }

    var serversUrl = API_URL + "/servers?tmdb=" + tmdbId + (isMovie ? "&type=movie" : "&type=tv&season=" + s + "&episode=" + e) + "&pass=" + encodeURIComponent(pass);
    var servers;
    try {
      var stxt = await fetchRaw(serversUrl, API_HEADERS);
      var sj = JSON.parse(stxt);
      servers = parseServers(sj);
      if (sj && sj.pendiente) trace("SERVIDORES", "el sitio marca pendiente=true");
    } catch (es) {
      fail("SERVIDORES", shortErr(es));
      return finish([]);
    }
    ok("SERVIDORES", servers.length + " servidor(es): " + servers.map(function (x) { return x.name + "/" + x.lang + "/" + x.mode; }).join(", "));

    servers = servers.filter(function (x) {
      if (SOLO_LATINO && x.lang !== "LAT") return false;
      if (!INCLUIR_DIRECTO && x.mode === "directo") return false;
      return true;
    });
    if (!servers.length) { fail("SERVIDORES", "ninguno pasa los filtros"); return finish([]); }

    var res = await Promise.all(servers.map(resolveServer));
    var streams = sortStreams(res.filter(function (x) { return !!x; }));
    return finish(streams);
  } catch (err) {
    fail("GENERAL", shortErr(err));
    return finish([]);
  }
}

exports.getStreams = function (tmdbId, type, season, episode) {
  return getStreamsAsync(tmdbId, type, season, episode).catch(function () { return []; });
};

exports._test = {
  slugify: slugify,
  extractPassToken: extractPassToken,
  extractSeriesSlugs: extractSeriesSlugs,
  extractMovieSlugs: extractMovieSlugs,
  parseServers: parseServers,
  maxHeight: maxHeight,
  buildQuality: buildQuality
};
