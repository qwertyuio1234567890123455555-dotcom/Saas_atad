const streamCache = new Map();
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const CHUNK_SIZE = 2 * 1024 * 1024; // 2MB per range slice for Vercel stability

const PIPED_INSTANCES = [
  'https://api.piped.private.coffee',
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.nosebs.ru',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.smnz.de'
];

const INVIDIOUS_INSTANCES = [
  'https://yewtu.be',
  'https://invidious.nerdvpn.de',
  'https://iv.datura.network',
  'https://invidious.privacyredirect.com',
  'https://inv.tux.pizza'
];

const COBALT_INSTANCES = [
  'https://api.cobalt.tools',
  'https://cobalt-api.kwiatekmiki.com',
  'https://cobalt.api.timelessnesses.me'
];

function getCachedStream(videoId) {
  const entry = streamCache.get(videoId);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL_MS) {
    streamCache.delete(videoId);
    return null;
  }
  return entry;
}

function setCachedStream(videoId, url, userAgent = 'Mozilla/5.0') {
  streamCache.set(videoId, { url, userAgent, ts: Date.now() });
}

async function fetchTimeout(url, options = {}, ms = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Verify that a candidate URL actually serves video bytes and not an HTML bot page
async function verifyVideoCandidate(url, userAgent = 'Mozilla/5.0') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const r = await fetch(url, {
      headers: {
        'User-Agent': userAgent,
        'Range': 'bytes=0-1023'
      },
      signal: controller.signal
    });
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if ((r.status === 200 || r.status === 206) && !ct.includes('text/html') && !ct.includes('application/json')) {
      controller.abort();
      return { url, userAgent };
    }
    throw new Error('Not a playable video stream');
  } finally {
    clearTimeout(timer);
  }
}

async function scrapeYouTubeSearch(query) {
  const res = await fetchTimeout(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=ar`,
    {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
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

// Multi-Method Parallel Stream Resolver
async function resolvePlayableMp4(videoId) {
  const cached = getCachedStream(videoId);
  if (cached) return cached;

  const tasks = [];

  // Method 1: Invidious local=true direct server-proxied stream (itag 18 = 360p MP4)
  for (const host of INVIDIOUS_INSTANCES) {
    tasks.push((async () => {
      const candidate = `${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=18&local=true`;
      return await verifyVideoCandidate(candidate);
    })());
  }

  // Method 2: Piped API 360p MP4 stream
  for (const host of PIPED_INSTANCES) {
    tasks.push((async () => {
      const r = await fetchTimeout(`${host}/streams/${encodeURIComponent(videoId)}`, {}, 4500);
      if (!r.ok) throw new Error('Piped HTTP error');
      const info = await r.json();
      const streams = (info.videoStreams || []).filter(s => !s.videoOnly && (s.format === 'MPEG_4' || (s.mimeType || '').includes('mp4')));
      const chosen = streams.find(s => s.quality === '360p') || streams[0];
      if (!chosen || !chosen.url) throw new Error('No Piped stream');
      return await verifyVideoCandidate(chosen.url);
    })());
  }

  // Method 3: OceanSaver / Loader Residential-Proxy Resolver
  tasks.push((async () => {
    const r = await fetchTimeout(
      `https://p.oceansaver.in/ajax/download.php?copyright=0&format=360&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`,
      { headers: { 'User-Agent': 'Mozilla/5.0' } },
      4500
    );
    if (!r.ok) throw new Error('OceanSaver init failed');
    const data = await r.json();
    if (data && data.download_url) {
      return await verifyVideoCandidate(data.download_url);
    }
    if (data && data.progress_url) {
      for (let i = 0; i < 4; i++) {
        await new Promise(res => setTimeout(res, 900));
        const pr = await fetchTimeout(data.progress_url, {}, 3000);
        const pdata = await pr.json();
        if (pdata && pdata.download_url) {
          return await verifyVideoCandidate(pdata.download_url);
        }
      }
    }
    throw new Error('OceanSaver timeout');
  })());

  // Method 4: Cobalt API Instances
  for (const host of COBALT_INSTANCES) {
    tasks.push((async () => {
      const r = await fetchTimeout(
        `${host}/`,
        {
          method: 'POST',
          headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: `https://www.youtube.com/watch?v=${videoId}`,
            videoQuality: '360',
            filenameStyle: 'basic'
          })
        },
        4500
      );
      if (!r.ok) throw new Error('Cobalt error');
      const data = await r.json();
      if (!data || !data.url) throw new Error('No Cobalt url');
      return await verifyVideoCandidate(data.url);
    })());
  }

  // Method 5: InnerTube Embedded & iOS Clients
  tasks.push((async () => {
    const ua = 'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)';
    const r = await fetchTimeout(
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': ua },
        body: JSON.stringify({
          videoId,
          context: {
            client: {
              clientName: 'IOS',
              clientVersion: '19.29.1',
              deviceMake: 'Apple',
              deviceModel: 'iPhone16,2',
              osName: 'iOS',
              osVersion: '17.5.1',
              hl: 'ar',
              gl: 'EG'
            }
          }
        })
      },
      4500
    );
    if (!r.ok) throw new Error('InnerTube error');
    const data = await r.json();
    const formats = data?.streamingData?.formats || [];
    const mp4 = formats.find(f => f.itag === 18 && f.url) || formats.find(f => f.url);
    if (!mp4 || !mp4.url) throw new Error('No InnerTube url');
    return await verifyVideoCandidate(mp4.url, ua);
  })());

  try {
    const winner = await Promise.any(tasks);
    setCachedStream(videoId, winner.url, winner.userAgent);
    return winner;
  } catch {
    return null;
  }
}

// Dailymotion Fallback Search & Direct MP4 Stream
async function resolveDailymotionFallback(queryTitle) {
  const searchRes = await fetchTimeout(
    `https://api.dailymotion.com/videos?search=${encodeURIComponent(queryTitle)}&limit=1&fields=id,title`,
    {},
    4500
  );
  const sdata = await searchRes.json();
  const dmId = sdata?.list?.[0]?.id;
  if (!dmId) return null;

  const metaRes = await fetchTimeout(`https://www.dailymotion.com/player/metadata/video/${dmId}`, {}, 4500);
  const meta = await metaRes.json();
  const autoUrl = meta?.qualities?.auto?.[0]?.url;
  if (!autoUrl) return null;
  return { dmId, url: autoUrl };
}

export default async function handler(req, res) {
  const { action = 'search', q = '', id = '', name = '', type = 'video', download = '0', fname = '' } = req.query;
  res.setHeader('Access-Control-Allow-Origin', '*');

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
      return res.status(502).json({ items: [] });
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
      return res.status(502).json({ items: [] });
    }
  }

  // 4. Dailymotion Alternative Search Endpoint
  if (action === 'alt_search') {
    try {
      const dm = await resolveDailymotionFallback(q || 'علوم');
      if (!dm) return res.status(404).json({ error: 'Not found' });
      return res.status(200).json({ dmId: dm.dmId });
    } catch {
      return res.status(502).json({ error: 'Alt search failed' });
    }
  }

  // 5. Direct Video Stream (2MB Chunked Range Streaming) & Download Proxy
  if (action === 'play' || action === 'download360') {
    if (!id) return res.status(400).send('Missing video id');
    const resolved = await resolvePlayableMp4(id);

    if (!resolved || !resolved.url) {
      return res.status(502).send('Stream unavailable');
    }

    try {
      const isDownload = download === '1' || action === 'download360';

      if (isDownload) {
        const videoRes = await fetch(resolved.url, {
          headers: { 'User-Agent': resolved.userAgent }
        });
        const safeAscii = String(fname || `saad-yt-${id}-${Date.now()}.mp4`).replace(/[^a-zA-Z0-9._-]/g, '_');
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Disposition', `attachment; filename="${safeAscii}"`);
        if (videoRes.headers.get('content-length')) {
          res.setHeader('Content-Length', videoRes.headers.get('content-length'));
        }
        res.status(200);
        if (videoRes.body) {
          const reader = videoRes.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(Buffer.from(value));
          }
          return res.end();
        }
        return res.send(Buffer.from(await videoRes.arrayBuffer()));
      }

      // Chunked 2MB Range Streaming so HTML5 <video> plays instantly without Vercel 10s timeout
      const rangeHeader = req.headers.range || 'bytes=0-';
      const rangeMatch = rangeHeader.match(/bytes=(\d+)-(\d*)/);
      const start = rangeMatch ? parseInt(rangeMatch[1], 10) : 0;
      const requestedEnd = rangeMatch && rangeMatch[2] ? parseInt(rangeMatch[2], 10) : start + CHUNK_SIZE - 1;
      const cappedEnd = Math.min(requestedEnd, start + CHUNK_SIZE - 1);

      const videoRes = await fetch(resolved.url, {
        headers: {
          'User-Agent': resolved.userAgent,
          'Range': `bytes=${start}-${cappedEnd}`
        }
      });

      if (!videoRes.ok && videoRes.status !== 206) {
        streamCache.delete(id);
        return res.status(502).send('Upstream stream rejected');
      }

      res.setHeader('Content-Type', videoRes.headers.get('content-type') || 'video/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      if (videoRes.headers.get('content-length')) {
        res.setHeader('Content-Length', videoRes.headers.get('content-length'));
      }
      if (videoRes.headers.get('content-range')) {
        res.setHeader('Content-Range', videoRes.headers.get('content-range'));
      }

      res.status(videoRes.status);

      if (videoRes.body) {
        const reader = videoRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
        return res.end();
      } else {
        const buf = Buffer.from(await videoRes.arrayBuffer());
        return res.send(buf);
      }
    } catch {
      streamCache.delete(id);
      return res.status(502).send('Stream pipe error');
    }
  }

  return res.status(400).json({ error: 'Invalid action' });
}
