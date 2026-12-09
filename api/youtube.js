const CHUNK_SIZE = 2 * 1024 * 1024;

const PIPED_INSTANCES = [
  'https://api.piped.private.coffee',
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de'
];

const INVIDIOUS_INSTANCES = [
  'https://invidious.nerdvpn.de',
  'https://yt.chocolatemoo53.com',
  'https://invidious.tiekoetter.com',
  'https://yewtu.be'
];

function encodeToken(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function decodeToken(token) {
  try {
    if (!token) return null;
    const raw = Buffer.from(String(token), 'base64url').toString('utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj.u === 'string' && obj.u.startsWith('https://')) return obj;
  } catch {}
  return null;
}

async function fetchTimeout(url, options = {}, ms = 6500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readRawBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
    return Buffer.from(JSON.stringify(req.body), 'utf8');
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function toProxyUrl(rawUrl, baseUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (
    !trimmed ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('javascript:') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('/api/youtube')
  ) {
    return rawUrl;
  }
  try {
    const abs = new URL(trimmed, baseUrl).href;
    if (!abs.startsWith('http://') && !abs.startsWith('https://')) return rawUrl;
    return `/api/youtube?action=px&u=${encodeURIComponent(abs)}`;
  } catch {
    return rawUrl;
  }
}

// Rewrites HTML attributes & injects runtime fetch/XHR/DOM interceptor for YouTube Embed
function rewriteEmbedHtml(html, baseUrl) {
  const shimScript = `<script>
(function() {
  var BASE = 'https://www.youtube.com';
  function px(u) {
    if (!u || typeof u !== 'string') return u;
    if (
      u.indexOf('/api/youtube') === 0 ||
      u.indexOf('data:') === 0 ||
      u.indexOf('blob:') === 0 ||
      u.indexOf('javascript:') === 0 ||
      u.charAt(0) === '#'
    ) {
      return u;
    }
    try {
      var abs = new URL(u, BASE).href;
      if (abs.indexOf('http://') !== 0 && abs.indexOf('https://') !== 0) return u;
      if (abs.indexOf(window.location.origin + '/api/youtube') === 0) return u;
      return '/api/youtube?action=px&u=' + encodeURIComponent(abs);
    } catch (e) {
      return u;
    }
  }

  try {
    Object.defineProperty(navigator, 'serviceWorker', { get: function() { return undefined; } });
  } catch (e) {}

  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function(input, init) {
      if (typeof input === 'string') {
        input = px(input);
      } else if (input && typeof input === 'object' && input.url) {
        var nextUrl = px(input.url);
        if (nextUrl !== input.url) {
          input = new Request(nextUrl, input);
        }
      }
      return origFetch.call(this, input, init);
    };
  }

  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    var args = Array.prototype.slice.call(arguments);
    if (typeof url === 'string') {
      args[1] = px(url);
    }
    return origOpen.apply(this, args);
  };

  if (navigator.sendBeacon) {
    navigator.sendBeacon = function() { return true; };
  }

  var origSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(name, value) {
    var low = String(name).toLowerCase();
    if ((low === 'src' || low === 'href') && typeof value === 'string') {
      value = px(value);
    }
    return origSetAttr.call(this, name, value);
  };

  function hookProp(Proto, prop) {
    if (!Proto) return;
    var desc = Object.getOwnPropertyDescriptor(Proto, prop);
    if (desc && desc.set) {
      Object.defineProperty(Proto, prop, {
        get: desc.get,
        set: function(v) { return desc.set.call(this, typeof v === 'string' ? px(v) : v); },
        configurable: true
      });
    }
  }
  hookProp(HTMLScriptElement.prototype, 'src');
  hookProp(HTMLImageElement.prototype, 'src');
  hookProp(HTMLMediaElement.prototype, 'src');
  hookProp(HTMLSourceElement.prototype, 'src');
  hookProp(HTMLLinkElement.prototype, 'href');
})();
</script>`;

  // Split around <script>...</script> so inline JS bodies are never corrupted
  const parts = html.split(/(<script\b[^>]*>[\s\S]*?<\/script>)/gi);
  const rewrittenParts = parts.map(part => {
    if (/^<script\b/i.test(part)) {
      return part.replace(/^(<script\b[^>]*>)/i, openTag =>
        openTag.replace(/\bsrc=(["'])([^"']+)\1/i, (_, q, val) => `src=${q}${toProxyUrl(val, baseUrl)}${q}`)
      );
    }
    return part
      .replace(/\b(src|href)=(["'])([^"']+)\2/gi, (_, attr, q, val) => `${attr}=${q}${toProxyUrl(val, baseUrl)}${q}`)
      .replace(/url\((["']?)([^"')]+)\1\)/gi, (_, q, val) => `url(${q}${toProxyUrl(val, baseUrl)}${q})`);
  });

  let out = rewrittenParts.join('');
  if (/<head\b[^>]*>/i.test(out)) {
    out = out.replace(/<head\b[^>]*>/i, match => `${match}\n${shimScript}`);
  } else {
    out = `${shimScript}\n${out}`;
  }
  return out;
}

async function scrapeYouTubeSearch(query) {
  const res = await fetchTimeout(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=ar`,
    {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        'Accept-Language': 'ar,en;q=0.9'
      }
    },
    6500
  );
  const html = await res.text();
  const match = html.match(/var ytInitialData = (\{.*?\});<\/script>/);
  if (!match || !match[1]) return [];
  const parsed = JSON.parse(match[1]);
  const contents =
    parsed?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents || [];
  const items = [];
  for (const entry of contents) {
    const vr = entry.videoRenderer;
    if (!vr || !vr.videoId) continue;

    const descRuns = vr.detailedMetadataSnippets?.[0]?.snippetText?.runs || vr.descriptionSnippet?.runs || [];
    const description = descRuns.map(r => r.text).join('') || '';
    const views = vr.viewCountText?.simpleText || vr.shortViewCountText?.simpleText || '';

    items.push({
      videoId: vr.videoId,
      title: vr.title?.runs?.[0]?.text || 'فيديو يوتيوب',
      channelName: vr.ownerText?.runs?.[0]?.text || 'قناة يوتيوب',
      channelId: vr.ownerText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId || vr.ownerText?.runs?.[0]?.text || vr.videoId,
      duration: vr.lengthText?.simpleText || '',
      views,
      description
    });
    if (items.length >= 24) break;
  }
  return items;
}

// Direct MP4 Fallback & Download Resolver
async function verifyMp4(url, userAgent = 'Mozilla/5.0') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': userAgent, 'Range': 'bytes=0-2047' },
      signal: controller.signal
    });
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if ((r.status === 200 || r.status === 206) && !ct.includes('text/html') && !ct.includes('application/json')) {
      if (r.body && typeof r.body.cancel === 'function') r.body.cancel().catch(() => {});
      return { url, userAgent };
    }
    throw new Error('Not playable MP4');
  } finally {
    clearTimeout(timer);
  }
}

async function resolveDownloadMp4(videoId) {
  const ytWatchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const tasks = [];

  for (const apiBase of ['https://p.savenow.to', 'https://ab.cococococ.com']) {
    tasks.push((async () => {
      const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
      const initUrl = `${apiBase}/ajax/download.php?copyright=0&format=360&url=${encodeURIComponent(ytWatchUrl)}`;
      const r = await fetchTimeout(initUrl, { headers: { 'User-Agent': ua } }, 4500);
      if (!r.ok) throw new Error('Init error');
      const data = await r.json();
      if (data && data.download_url) return await verifyMp4(data.download_url, ua);
      if (data && data.progress_url) {
        for (let i = 0; i < 7; i++) {
          await new Promise(res => setTimeout(res, 750));
          const pr = await fetchTimeout(data.progress_url, { headers: { 'User-Agent': ua } }, 3000);
          if (!pr.ok) continue;
          const pdata = await pr.json();
          if (pdata && pdata.download_url) return await verifyMp4(pdata.download_url, ua);
        }
      }
      throw new Error('Timeout');
    })());
  }

  for (const host of INVIDIOUS_INSTANCES) {
    tasks.push((async () => {
      return await verifyMp4(`${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=18&local=true`);
    })());
  }

  for (const host of PIPED_INSTANCES) {
    tasks.push((async () => {
      const r = await fetchTimeout(`${host}/streams/${encodeURIComponent(videoId)}`, {}, 4500);
      if (!r.ok) throw new Error('Piped error');
      const info = await r.json();
      const streams = (info.videoStreams || []).filter(s => !s.videoOnly && (s.format === 'MPEG_4' || (s.mimeType || '').includes('mp4')));
      const chosen = streams.find(s => s.quality === '360p') || streams[0];
      if (!chosen || !chosen.url) throw new Error('No stream');
      return await verifyMp4(chosen.url);
    })());
  }

  try {
    return await Promise.any(tasks);
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  const {
    action = 'search',
    q = '',
    id = '',
    name = '',
    type = 'video',
    download = '0',
    fname = '',
    token = '',
    u = ''
  } = req.query;

  res.setHeader('Access-Control-Allow-Origin', '*');

  // 1. Reverse Proxy for YouTube Embed Player, Scripts, APIs & googlevideo.com Streams
  if (action === 'px') {
    if (!u || (!u.startsWith('http://') && !u.startsWith('https://'))) {
      return res.status(400).send('Invalid proxy target');
    }

    try {
      const targetUrl = new URL(u);
      const forwardHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        'Accept-Language': 'ar,en;q=0.9'
      };

      if (targetUrl.hostname.includes('youtube.com') || targetUrl.hostname.includes('googlevideo.com')) {
        forwardHeaders['Origin'] = 'https://www.youtube.com';
        forwardHeaders['Referer'] = 'https://www.youtube.com/';
      }

      const passthroughHeaders = [
        'range',
        'content-type',
        'accept',
        'x-youtube-client-name',
        'x-youtube-client-version',
        'x-goog-visitor-id',
        'x-goog-api-format-version'
      ];
      for (const h of passthroughHeaders) {
        if (req.headers[h]) forwardHeaders[h] = req.headers[h];
      }

      const fetchOpts = {
        method: req.method || 'GET',
        headers: forwardHeaders
      };

      if (req.method === 'POST' || req.method === 'PUT') {
        fetchOpts.body = await readRawBody(req);
      }

      const upstream = await fetchTimeout(targetUrl.href, fetchOpts, 9000);
      const contentType = upstream.headers.get('content-type') || 'application/octet-stream';

      res.setHeader('Content-Type', contentType);
      if (upstream.headers.get('accept-ranges')) {
        res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges'));
      }
      if (upstream.headers.get('content-range')) {
        res.setHeader('Content-Range', upstream.headers.get('content-range'));
      }

      // If HTML (YouTube embed page), rewrite assets & inject runtime proxy interceptor
      if (contentType.toLowerCase().includes('text/html')) {
        const rawHtml = await upstream.text();
        const rewrittenHtml = rewriteEmbedHtml(rawHtml, targetUrl.href);
        return res.status(upstream.status).send(rewrittenHtml);
      }

      if (upstream.headers.get('content-length')) {
        res.setHeader('Content-Length', upstream.headers.get('content-length'));
      }
      if (
        targetUrl.hostname.includes('ytimg.com') ||
        targetUrl.hostname.includes('gstatic.com') ||
        targetUrl.pathname.includes('/s/player/')
      ) {
        res.setHeader('Cache-Control', 'public, max-age=86400');
      }

      res.status(upstream.status);

      if (upstream.body) {
        const reader = upstream.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
        return res.end();
      }
      return res.send(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      return res.status(502).send('Proxy upstream error');
    }
  }

  // 2. Thumbnail Proxy
  if (action === 'thumb') {
    if (!id) return res.status(400).send('Missing id');
    try {
      let thumbRes = await fetchTimeout(`https://i.ytimg.com/vi/${encodeURIComponent(id)}/hqdefault.jpg`, {}, 4000);
      if (!thumbRes.ok) {
        thumbRes = await fetchTimeout(`https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`, {}, 4000);
      }
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      const buf = Buffer.from(await thumbRes.arrayBuffer());
      return res.status(200).send(buf);
    } catch {
      return res.status(502).send('Thumb error');
    }
  }

  // 3. Channel Videos
  if (action === 'channel') {
    const channelQuery = name ? `${name}` : `${id}`;
    try {
      const items = await scrapeYouTubeSearch(channelQuery);
      return res.status(200).json({ items });
    } catch {
      return res.status(200).json({ items: [] });
    }
  }

  // 4. Search Videos & Shorts
  if (action === 'search') {
    if (!q.trim()) return res.status(200).json({ items: [] });
    const searchQuery = type === 'shorts' ? `${q} #shorts` : q;
    try {
      const items = await scrapeYouTubeSearch(searchQuery);
      return res.status(200).json({ items });
    } catch {
      return res.status(200).json({ items: [] });
    }
  }

  // 5. Prepare MP4 Download / Alt Stream
  if (action === 'prepare') {
    if (!id) return res.status(400).json({ ok: false });
    const resolved = await resolveDownloadMp4(id);
    if (!resolved || !resolved.url) {
      return res.status(200).json({ ok: false });
    }
    const streamToken = encodeToken({ u: resolved.url, a: resolved.userAgent || 'Mozilla/5.0' });
    return res.status(200).json({ ok: true, token: streamToken });
  }

  // 6. Direct MP4 Download & Fallback Stream
  if (action === 'play' || action === 'download360') {
    let target = decodeToken(token);
    if (!target && id) {
      const resolved = await resolveDownloadMp4(id);
      if (resolved && resolved.url) {
        target = { u: resolved.url, a: resolved.userAgent || 'Mozilla/5.0' };
      }
    }
    if (!target) return res.status(502).send('Stream unavailable');

    try {
      const isDownload = download === '1' || action === 'download360';
      const headers = { 'User-Agent': target.a };

      if (!isDownload) {
        const rangeHeader = req.headers.range || 'bytes=0-';
        const rangeMatch = rangeHeader.match(/bytes=(\d+)-(\d*)/);
        const start = rangeMatch ? parseInt(rangeMatch[1], 10) : 0;
        const requestedEnd = rangeMatch && rangeMatch[2] ? parseInt(rangeMatch[2], 10) : start + CHUNK_SIZE - 1;
        const cappedEnd = Math.min(requestedEnd, start + CHUNK_SIZE - 1);
        headers['Range'] = `bytes=${start}-${cappedEnd}`;
      }

      const upstream = await fetch(target.u, { headers });
      if (!upstream.ok && upstream.status !== 206) {
        return res.status(502).send('Upstream rejected');
      }

      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      if (upstream.headers.get('content-length')) {
        res.setHeader('Content-Length', upstream.headers.get('content-length'));
      }
      if (upstream.headers.get('content-range')) {
        res.setHeader('Content-Range', upstream.headers.get('content-range'));
      }
      if (isDownload) {
        const safeAscii = String(fname || `saad-yt-${id || 'video'}-${Date.now()}.mp4`).replace(/[^a-zA-Z0-9._-]/g, '_');
        res.setHeader('Content-Disposition', `attachment; filename="${safeAscii}"`);
      }

      res.status(isDownload ? 200 : upstream.status);

      if (upstream.body) {
        const reader = upstream.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
        return res.end();
      }
      return res.send(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      return res.status(502).send('Stream pipe error');
    }
  }

  return res.status(400).json({ error: 'Invalid action' });
}
