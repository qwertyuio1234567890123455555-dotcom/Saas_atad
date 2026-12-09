const CHUNK_SIZE = 2 * 1024 * 1024; // 2MB chunks for smooth Vercel streaming
let cachedHlsJs = null;

const PIPED_INSTANCES = [
  'https://api.piped.private.coffee',
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.smnz.de'
];

const INVIDIOUS_INSTANCES = [
  'https://invidious.nerdvpn.de',
  'https://yt.chocolatemoo53.com',
  'https://invidious.tiekoetter.com',
  'https://yewtu.be',
  'https://inv.nadeko.net'
];

const COBALT_INSTANCES = [
  'https://api.cobalt.best',
  'https://cobalt-api.kwiatekmiki.com',
  'https://cobalt.canine.tools',
  'https://cobalt.api.timelessnesses.me'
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

async function fetchTimeout(url, options = {}, ms = 5500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Helper to recursively find the first direct video URL in third-party JSON APIs
function extractMediaUrlFromJson(obj, depth = 0) {
  if (!obj || depth > 5) return '';
  if (typeof obj === 'string') {
    if (
      obj.startsWith('https://') &&
      !obj.includes('youtube.com/watch') &&
      !obj.includes('youtu.be/') &&
      !obj.includes('i.ytimg.com') &&
      (obj.includes('googlevideo.com') ||
        obj.includes('.mp4') ||
        obj.includes('dl=') ||
        obj.includes('download') ||
        obj.includes('cdn') ||
        obj.includes('media'))
    ) {
      return obj;
    }
    return '';
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = extractMediaUrlFromJson(item, depth + 1);
      if (found) return found;
    }
    return '';
  }
  if (typeof obj === 'object') {
    const priorityKeys = ['url', 'download_url', 'downloadUrl', 'dl', 'video', 'mp4', 'link', 'result', 'data'];
    for (const key of priorityKeys) {
      if (obj[key] !== undefined) {
        const found = extractMediaUrlFromJson(obj[key], depth + 1);
        if (found) return found;
      }
    }
    for (const val of Object.values(obj)) {
      const found = extractMediaUrlFromJson(val, depth + 1);
      if (found) return found;
    }
  }
  return '';
}

// Verify candidate URL returns playable video bytes or valid m3u8 manifest
async function verifyStreamUrl(url, userAgent = 'Mozilla/5.0', referer = '', expectedKind = 'mp4') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const headers = { 'User-Agent': userAgent };
    if (expectedKind === 'mp4') headers['Range'] = 'bytes=0-2047';
    if (referer) headers['Referer'] = referer;

    const r = await fetch(url, { headers, signal: controller.signal });
    const ct = (r.headers.get('content-type') || '').toLowerCase();

    if (expectedKind === 'hls') {
      if (r.ok && !ct.includes('text/html') && !ct.includes('application/json')) {
        const txt = await r.text();
        if (txt.includes('#EXTM3U')) {
          return { kind: 'hls', url, userAgent, referer };
        }
      }
      throw new Error('Invalid HLS manifest');
    }

    if ((r.status === 200 || r.status === 206) && !ct.includes('text/html') && !ct.includes('application/json') && !ct.includes('text/plain')) {
      if (r.body && typeof r.body.cancel === 'function') {
        r.body.cancel().catch(() => {});
      }
      return { kind: 'mp4', url, userAgent, referer };
    }
    throw new Error('Rejected non-video stream');
  } finally {
    clearTimeout(timer);
  }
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

// Primary YouTube Multi-Method Resolver
async function resolveYouTubeOnly(videoId) {
  const ytWatchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const tasks = [];

  // 1. Clean InnerTube Mobile & Embedded Clients (No mismatched cookies)
  const clients = [
    {
      ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3 like Mac OS X;)',
      referer: '',
      body: {
        videoId,
        context: {
          client: {
            clientName: 'IOS',
            clientVersion: '20.10.4',
            deviceMake: 'Apple',
            deviceModel: 'iPhone16,2',
            osName: 'iOS',
            osVersion: '18.3',
            hl: 'ar',
            gl: 'EG'
          }
        },
        contentCheckOk: true,
        racyCheckOk: true
      }
    },
    {
      ua: 'com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
      referer: '',
      body: {
        videoId,
        context: {
          client: {
            clientName: 'ANDROID_VR',
            clientVersion: '1.61.48',
            androidSdkVersion: 32,
            deviceMake: 'Oculus',
            deviceModel: 'Quest 3',
            osName: 'Android',
            osVersion: '12L',
            hl: 'ar',
            gl: 'EG'
          }
        },
        contentCheckOk: true,
        racyCheckOk: true
      }
    },
    {
      ua: 'com.google.android.apps.youtube.creator/24.45.100 (Linux; U; Android 14; Pixel 8 Pro Build/AP2A.240805.005) gzip',
      referer: '',
      body: {
        videoId,
        context: {
          client: {
            clientName: 'ANDROID_CREATOR',
            clientVersion: '24.45.100',
            androidSdkVersion: 34,
            osName: 'Android',
            osVersion: '14',
            hl: 'ar',
            gl: 'EG'
          }
        },
        contentCheckOk: true,
        racyCheckOk: true
      }
    },
    {
      ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      referer: 'https://www.youtube.com/',
      body: {
        videoId,
        context: {
          client: {
            clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
            clientVersion: '2.0',
            hl: 'ar',
            gl: 'EG'
          },
          thirdParty: { embedUrl: 'https://www.youtube.com/' }
        },
        contentCheckOk: true,
        racyCheckOk: true
      }
    }
  ];

  for (const c of clients) {
    tasks.push((async () => {
      const headers = { 'Content-Type': 'application/json', 'User-Agent': c.ua };
      if (c.referer) {
        headers['Referer'] = c.referer;
        headers['Origin'] = 'https://www.youtube.com';
      }
      const r = await fetchTimeout(
        'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
        { method: 'POST', headers, body: JSON.stringify(c.body) },
        4500
      );
      if (!r.ok) throw new Error('InnerTube HTTP error');
      const data = await r.json();
      const sd = data?.streamingData;
      if (!sd) throw new Error('No streamingData');

      if (sd.hlsManifestUrl) {
        return await verifyStreamUrl(sd.hlsManifestUrl, c.ua, c.referer, 'hls');
      }
      const formats = sd.formats || [];
      const mp4 = formats.find(f => f.itag === 18 && f.url) || formats.find(f => f.url);
      if (!mp4 || !mp4.url) throw new Error('No direct URL');
      return await verifyStreamUrl(mp4.url, c.ua, c.referer, 'mp4');
    })());
  }

  // 2. Residential Proxy Downloaders (SaveNow / Cococococ / Loader)
  for (const apiBase of ['https://p.savenow.to', 'https://ab.cococococ.com', 'https://loader.to']) {
    tasks.push((async () => {
      const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
      const initUrl = `${apiBase}/ajax/download.php?copyright=0&format=360&url=${encodeURIComponent(ytWatchUrl)}`;
      const r = await fetchTimeout(initUrl, { headers: { 'User-Agent': ua } }, 4500);
      if (!r.ok) throw new Error('Loader init failed');
      const data = await r.json();
      if (data && data.download_url) {
        return await verifyStreamUrl(data.download_url, ua, '', 'mp4');
      }
      if (data && data.progress_url) {
        for (let i = 0; i < 7; i++) {
          await new Promise(res => setTimeout(res, 750));
          const pr = await fetchTimeout(data.progress_url, { headers: { 'User-Agent': ua } }, 3000);
          if (!pr.ok) continue;
          const pdata = await pr.json();
          if (pdata && pdata.download_url) {
            return await verifyStreamUrl(pdata.download_url, ua, '', 'mp4');
          }
        }
      }
      throw new Error('Loader timeout');
    })());
  }

  // 3. Public Rotating-IP YouTube MP4 APIs
  const thirdPartyApis = [
    `https://api.siputzx.my.id/api/d/ytmp4?url=${encodeURIComponent(ytWatchUrl)}`,
    `https://api.agatz.xyz/api/ytmp4?url=${encodeURIComponent(ytWatchUrl)}`,
    `https://api.ryzendesu.vip/api/downloader/ytmp4?url=${encodeURIComponent(ytWatchUrl)}`,
    `https://api.giftedtech.web.id/api/download/ytmp4?apikey=gifted&url=${encodeURIComponent(ytWatchUrl)}`,
    `https://api.davidcyriltech.my.id/download/ytmp4?url=${encodeURIComponent(ytWatchUrl)}`
  ];

  for (const endpoint of thirdPartyApis) {
    tasks.push((async () => {
      const r = await fetchTimeout(endpoint, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 5000);
      if (!r.ok) throw new Error('Third-party API error');
      const data = await r.json();
      const foundUrl = extractMediaUrlFromJson(data);
      if (!foundUrl) throw new Error('No media URL in JSON');
      return await verifyStreamUrl(foundUrl, 'Mozilla/5.0', '', 'mp4');
    })());
  }

  // 4. Cobalt Mirrors
  for (const host of COBALT_INSTANCES) {
    tasks.push((async () => {
      const r = await fetchTimeout(
        `${host}/`,
        {
          method: 'POST',
          headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: ytWatchUrl, videoQuality: '360', filenameStyle: 'basic' })
        },
        4500
      );
      if (!r.ok) throw new Error('Cobalt error');
      const data = await r.json();
      if (!data || !data.url) throw new Error('No Cobalt url');
      return await verifyStreamUrl(data.url, 'Mozilla/5.0', '', 'mp4');
    })());
  }

  // 5. Invidious & Piped Instances
  for (const host of INVIDIOUS_INSTANCES) {
    tasks.push((async () => {
      const candidate = `${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=18&local=true`;
      return await verifyStreamUrl(candidate, 'Mozilla/5.0', '', 'mp4');
    })());
  }

  for (const host of PIPED_INSTANCES) {
    tasks.push((async () => {
      const r = await fetchTimeout(`${host}/streams/${encodeURIComponent(videoId)}`, {}, 4500);
      if (!r.ok) throw new Error('Piped error');
      const info = await r.json();
      const streams = (info.videoStreams || []).filter(s => !s.videoOnly && (s.format === 'MPEG_4' || (s.mimeType || '').includes('mp4')));
      const chosen = streams.find(s => s.quality === '360p') || streams[0];
      if (!chosen || !chosen.url) throw new Error('No Piped stream');
      return await verifyStreamUrl(chosen.url, 'Mozilla/5.0', '', 'mp4');
    })());
  }

  try {
    return await Promise.any(tasks);
  } catch {
    return null;
  }
}

// Automatic Dailymotion Direct-Stream Proxy Fallback (Bypasses all YouTube blocks)
async function resolveDailymotionStream(title) {
  if (!title) return null;
  try {
    const searchRes = await fetchTimeout(
      `https://api.dailymotion.com/videos?search=${encodeURIComponent(title)}&limit=3&fields=id,title`,
      { headers: { 'User-Agent': 'Mozilla/5.0' } },
      4500
    );
    const sdata = await searchRes.json();
    const list = sdata?.list || [];

    for (const item of list) {
      if (!item.id) continue;
      const metaRes = await fetchTimeout(
        `https://www.dailymotion.com/player/metadata/video/${encodeURIComponent(item.id)}`,
        { headers: { 'User-Agent': 'Mozilla/5.0' } },
        4500
      );
      if (!metaRes.ok) continue;
      const meta = await metaRes.json();
      const qualities = meta?.qualities || {};
      const order = ['380', '480', '240', 'auto'];

      for (const qKey of order) {
        const listQ = qualities[qKey] || [];
        for (const entry of listQ) {
          if (!entry.url) continue;
          if ((entry.type || '').includes('mp4')) {
            try {
              return await verifyStreamUrl(entry.url, 'Mozilla/5.0', '', 'mp4');
            } catch {}
          }
          if ((entry.type || '').includes('mpegURL') || entry.url.includes('.m3u8')) {
            try {
              return await verifyStreamUrl(entry.url, 'Mozilla/5.0', '', 'hls');
            } catch {}
          }
        }
      }
    }
  } catch {}
  return null;
}

async function resolveBestStream(videoId, title = '') {
  const yt = await resolveYouTubeOnly(videoId);
  if (yt) return yt;
  if (title) {
    const dm = await resolveDailymotionStream(title);
    if (dm) return dm;
  }
  return null;
}

async function getVariantHlsPlaylist(masterUrl, userAgent) {
  const r = await fetchTimeout(masterUrl, { headers: { 'User-Agent': userAgent } }, 5000);
  const text = await r.text();
  if (!text.includes('#EXT-X-STREAM-INF')) {
    return { baseUrl: masterUrl, text };
  }
  const lines = text.split('\n');
  let chosenUrl = '';
  let fallbackUrl = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const next = (lines[i + 1] || '').trim();
      if (next && !next.startsWith('#')) {
        const abs = new URL(next, masterUrl).toString();
        if (!fallbackUrl) fallbackUrl = abs;
        if (line.includes('640x360') || line.includes('854x480') || line.includes('426x240') || line.includes('380')) {
          chosenUrl = abs;
          break;
        }
      }
    }
  }
  const finalPlaylistUrl = chosenUrl || fallbackUrl || masterUrl;
  const vr = await fetchTimeout(finalPlaylistUrl, { headers: { 'User-Agent': userAgent } }, 5000);
  const vText = await vr.text();
  return { baseUrl: finalPlaylistUrl, text: vText };
}

export default async function handler(req, res) {
  const {
    action = 'search',
    q = '',
    id = '',
    title = '',
    name = '',
    type = 'video',
    download = '0',
    fname = '',
    token = '',
    u = '',
    tk = ''
  } = req.query;

  res.setHeader('Access-Control-Allow-Origin', '*');

  // 0. Proxy Hls.js library through Vercel so school tablet never blocks CDN
  if (action === 'hlsjs') {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    if (cachedHlsJs) return res.status(200).send(cachedHlsJs);

    const cdns = [
      'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js',
      'https://unpkg.com/hls.js@1.5.17/dist/hls.min.js'
    ];
    for (const cdn of cdns) {
      try {
        const r = await fetchTimeout(cdn, {}, 6000);
        if (r.ok) {
          cachedHlsJs = await r.text();
          return res.status(200).send(cachedHlsJs);
        }
      } catch {}
    }
    return res.status(200).send('// Hls fallback');
  }

  // 1. Thumbnail Proxy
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

  // 2. Channel Videos
  if (action === 'channel') {
    const channelQuery = name ? `${name}` : `${id}`;
    try {
      const items = await scrapeYouTubeSearch(channelQuery);
      return res.status(200).json({ items });
    } catch {
      return res.status(200).json({ items: [] });
    }
  }

  // 3. Search Videos & Shorts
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

  // 4. Prepare Step: Resolves stream URL & returns kind ('mp4' or 'hls') + token
  if (action === 'prepare') {
    if (!id && !title) return res.status(400).json({ ok: false });
    const resolved = await resolveBestStream(id, title);
    if (!resolved || !resolved.url) {
      return res.status(200).json({ ok: false });
    }
    const streamToken = encodeToken({
      k: resolved.kind,
      u: resolved.url,
      a: resolved.userAgent || 'Mozilla/5.0',
      r: resolved.referer || ''
    });
    return res.status(200).json({ ok: true, kind: resolved.kind, token: streamToken });
  }

  // 5. HLS Rewritten Playlist Proxy
  if (action === 'hls') {
    const target = decodeToken(token);
    if (!target) return res.status(400).send('Invalid HLS token');
    try {
      const { baseUrl, text } = await getVariantHlsPlaylist(target.u, target.a);
      const uaToken = encodeToken({ u: 'https://ok', a: target.a });
      const rewritten = text
        .split('\n')
        .map(line => {
          const trimmed = line.trim();
          if (!trimmed) return line;
          if (trimmed.startsWith('#')) {
            return trimmed.replace(/URI="([^"]+)"/g, (_, uri) => {
              const abs = new URL(uri, baseUrl).toString();
              return `URI="/api/youtube?action=seg&tk=${encodeURIComponent(uaToken)}&u=${encodeURIComponent(abs)}"`;
            });
          }
          const abs = new URL(trimmed, baseUrl).toString();
          return `/api/youtube?action=seg&tk=${encodeURIComponent(uaToken)}&u=${encodeURIComponent(abs)}`;
        })
        .join('\n');

      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-cache');
      return res.status(200).send(rewritten);
    } catch {
      return res.status(502).send('HLS playlist error');
    }
  }

  // 6. HLS Segment Proxy
  if (action === 'seg') {
    if (!u || !u.startsWith('https://')) return res.status(400).send('Invalid segment');
    const decodedTk = decodeToken(tk);
    const ua = decodedTk?.a || 'Mozilla/5.0';
    try {
      const segRes = await fetchTimeout(u, { headers: { 'User-Agent': ua } }, 8000);
      res.setHeader('Content-Type', segRes.headers.get('content-type') || 'video/mp2t');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.status(segRes.status);
      if (segRes.body) {
        const reader = segRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
        return res.end();
      }
      return res.send(Buffer.from(await segRes.arrayBuffer()));
    } catch {
      return res.status(502).send('Segment error');
    }
  }

  // 7. Direct MP4 Chunked Streaming & Full Download Proxy
  if (action === 'play' || action === 'download360') {
    let target = decodeToken(token);
    if (!target && (id || title)) {
      const resolved = await resolveBestStream(id, title);
      if (resolved && resolved.url) {
        target = { k: resolved.kind, u: resolved.url, a: resolved.userAgent || 'Mozilla/5.0', r: resolved.referer || '' };
      }
    }
    if (!target) return res.status(502).send('Stream unavailable');

    const isDownload = download === '1' || action === 'download360';

    // Stitch HLS segments if user downloads an HLS stream
    if (target.k === 'hls' && isDownload) {
      try {
        const { baseUrl, text } = await getVariantHlsPlaylist(target.u, target.a);
        const segUrls = text
          .split('\n')
          .map(l => l.trim())
          .filter(l => l && !l.startsWith('#'))
          .map(l => new URL(l, baseUrl).toString());

        const safeAscii = String(fname || `saad-yt-${id || 'video'}-${Date.now()}.ts`).replace(/[^a-zA-Z0-9._-]/g, '_');
        const tsName = safeAscii.endsWith('.mp4') ? safeAscii.replace(/\.mp4$/, '.ts') : safeAscii;

        res.setHeader('Content-Type', 'video/mp2t');
        res.setHeader('Content-Disposition', `attachment; filename="${tsName}"`);
        res.status(200);

        for (const sUrl of segUrls) {
          try {
            const sr = await fetchTimeout(sUrl, { headers: { 'User-Agent': target.a } }, 8000);
            if (!sr.ok || !sr.body) continue;
            const reader = sr.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              res.write(Buffer.from(value));
            }
          } catch {}
        }
        return res.end();
      } catch {
        return res.status(502).send('HLS download error');
      }
    }

    // Standard MP4 streaming (Full pipe on download, 2MB chunked Range on playback)
    try {
      const headers = { 'User-Agent': target.a };
      if (target.r) headers['Referer'] = target.r;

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
      } else {
        return res.send(Buffer.from(await upstream.arrayBuffer()));
      }
    } catch {
      return res.status(502).send('Stream pipe error');
    }
  }

  return res.status(400).json({ error: 'Invalid action' });
}
