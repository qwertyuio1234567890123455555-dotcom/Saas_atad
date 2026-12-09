const CHUNK_SIZE = 2 * 1024 * 1024; // 2MB per chunk for fast Vercel streaming

const PIPED_INSTANCES = [
  'https://api.piped.private.coffee',
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.smnz.de',
  'https://pipedapi.drgns.space'
];

const INVIDIOUS_INSTANCES = [
  'https://yewtu.be',
  'https://invidious.nerdvpn.de',
  'https://iv.datura.network',
  'https://invidious.privacyredirect.com',
  'https://inv.tux.pizza'
];

const COBALT_INSTANCES = [
  'https://cobalt-api.kwiatekmiki.com',
  'https://cobalt.api.timelessnesses.me',
  'https://api.cobalt.best',
  'https://cobalt.canine.tools'
];

const INNERTUBE_CLIENTS = [
  {
    name: 'ANDROID_VR',
    userAgent: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    referer: '',
    context: {
      client: {
        clientName: 'ANDROID_VR',
        clientVersion: '1.60.19',
        androidSdkVersion: 32,
        deviceMake: 'Oculus',
        deviceModel: 'Quest 3',
        osName: 'Android',
        osVersion: '12L',
        hl: 'ar',
        gl: 'EG'
      }
    }
  },
  {
    name: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    referer: 'https://www.youtube.com/',
    context: {
      client: {
        clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
        clientVersion: '2.0',
        hl: 'ar',
        gl: 'EG'
      },
      thirdParty: {
        embedUrl: 'https://www.youtube.com/'
      }
    }
  },
  {
    name: 'WEB_EMBEDDED_PLAYER',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    referer: 'https://www.youtube.com/',
    context: {
      client: {
        clientName: 'WEB_EMBEDDED_PLAYER',
        clientVersion: '1.20260101.01.00',
        hl: 'ar',
        gl: 'EG'
      },
      thirdParty: {
        embedUrl: 'https://www.youtube.com/'
      }
    }
  }
];

function encodeStreamToken(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeStreamToken(token) {
  try {
    if (!token) return null;
    const obj = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'));
    if (obj && typeof obj.u === 'string' && obj.u.startsWith('https://')) {
      return obj;
    }
  } catch {}
  return null;
}

async function fetchTimeout(url, options = {}, ms = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Verify candidate URL actually returns playable video bytes (rejects HTML bot challenges)
async function verifyVideoCandidate(url, userAgent = 'Mozilla/5.0', referer = '') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const headers = {
      'User-Agent': userAgent,
      'Range': 'bytes=0-1023'
    };
    if (referer) headers['Referer'] = referer;

    const r = await fetch(url, { headers, signal: controller.signal });
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if ((r.status === 200 || r.status === 206) && !ct.includes('text/html') && !ct.includes('application/json')) {
      controller.abort();
      return { url, userAgent, referer };
    }
    throw new Error('Rejected non-video response');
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

// Resolve direct playable MP4 from 5 independent backends concurrently
async function resolvePlayableMp4(videoId) {
  const tasks = [];

  // 1. Loader.to / OceanSaver Residential Proxy Backend (bypasses datacenter IP bans)
  tasks.push((async () => {
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
    const initUrl = `https://ab.cococococ.com/ajax/download.php?copyright=0&format=360&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`;
    const r = await fetchTimeout(
      initUrl,
      {
        headers: {
          'User-Agent': ua,
          'Referer': 'https://en.loader.to/',
          'Origin': 'https://en.loader.to'
        }
      },
      4500
    );
    if (!r.ok) throw new Error('Loader init failed');
    const data = await r.json();
    if (data && data.download_url) {
      return await verifyVideoCandidate(data.download_url, ua);
    }
    if (data && data.progress_url) {
      for (let i = 0; i < 8; i++) {
        await new Promise(res => setTimeout(res, 750));
        const pr = await fetchTimeout(
          data.progress_url,
          { headers: { 'User-Agent': ua, 'Referer': 'https://en.loader.to/' } },
          3000
        );
        if (!pr.ok) continue;
        const pdata = await pr.json();
        if (pdata && pdata.download_url) {
          return await verifyVideoCandidate(pdata.download_url, ua);
        }
      }
    }
    throw new Error('Loader timeout');
  })());

  // 2. YouTube InnerTube Players (ANDROID_VR, TVHTML5, WEB_EMBEDDED)
  for (const clientCfg of INNERTUBE_CLIENTS) {
    tasks.push((async () => {
      const headers = {
        'Content-Type': 'application/json',
        'User-Agent': clientCfg.userAgent
      };
      if (clientCfg.referer) {
        headers['Referer'] = clientCfg.referer;
        headers['Origin'] = 'https://www.youtube.com';
      }
      const r = await fetchTimeout(
        'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            videoId,
            context: clientCfg.context,
            playbackContext: {
              contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' }
            },
            contentCheckOk: true,
            racyCheckOk: true
          })
        },
        4500
      );
      if (!r.ok) throw new Error('InnerTube HTTP ' + r.status);
      const data = await r.json();
      const formats = data?.streamingData?.formats || [];
      const mp4 =
        formats.find(f => f.itag === 18 && f.url) ||
        formats.find(f => f.url && (f.mimeType || '').includes('video/mp4')) ||
        formats.find(f => f.url);
      if (!mp4 || !mp4.url) throw new Error('No InnerTube URL');
      return await verifyVideoCandidate(mp4.url, clientCfg.userAgent, clientCfg.referer);
    })());
  }

  // 3. Piped API Pool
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

  // 4. Invidious API & local=true Pool
  for (const host of INVIDIOUS_INSTANCES) {
    tasks.push((async () => {
      const candidate = `${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=18&local=true`;
      return await verifyVideoCandidate(candidate);
    })());
  }

  // 5. Cobalt Community Mirrors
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

  try {
    return await Promise.any(tasks);
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  const { action = 'search', q = '', id = '', name = '', type = 'video', download = '0', fname = '', token = '' } = req.query;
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

  // 4. Prepare Step: Resolves stream URL quickly & returns stateless token for instant playback/download
  if (action === 'prepare') {
    if (!id) return res.status(400).json({ ok: false, error: 'Missing id' });
    const resolved = await resolvePlayableMp4(id);
    if (!resolved || !resolved.url) {
      return res.status(200).json({ ok: false });
    }
    const streamToken = encodeStreamToken({
      u: resolved.url,
      a: resolved.userAgent || 'Mozilla/5.0',
      r: resolved.referer || ''
    });
    return res.status(200).json({ ok: true, token: streamToken });
  }

  // 5. Play / Download Proxy (Uses stateless token so every 2MB chunk & download starts immediately)
  if (action === 'play' || action === 'download360') {
    if (!id && !token) return res.status(400).send('Missing video id');

    let target = decodeStreamToken(token);
    if (!target && id) {
      const resolved = await resolvePlayableMp4(id);
      if (resolved && resolved.url) {
        target = { u: resolved.url, a: resolved.userAgent || 'Mozilla/5.0', r: resolved.referer || '' };
      }
    }

    if (!target || !target.u) {
      return res.status(502).send('Stream unavailable');
    }

    try {
      const isDownload = download === '1' || action === 'download360';
      const baseHeaders = { 'User-Agent': target.a };
      if (target.r) baseHeaders['Referer'] = target.r;

      if (isDownload) {
        const videoRes = await fetch(target.u, { headers: baseHeaders });
        if (!videoRes.ok && videoRes.status !== 206) {
          return res.status(502).send('Download upstream rejected');
        }
        const safeAscii = String(fname || `saad-yt-${id || 'video'}-${Date.now()}.mp4`).replace(/[^a-zA-Z0-9._-]/g, '_');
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

      // Chunked 2MB Range Streaming for instant HTML5 <video> playback
      const rangeHeader = req.headers.range || 'bytes=0-';
      const rangeMatch = rangeHeader.match(/bytes=(\d+)-(\d*)/);
      const start = rangeMatch ? parseInt(rangeMatch[1], 10) : 0;
      const requestedEnd = rangeMatch && rangeMatch[2] ? parseInt(rangeMatch[2], 10) : start + CHUNK_SIZE - 1;
      const cappedEnd = Math.min(requestedEnd, start + CHUNK_SIZE - 1);

      const videoRes = await fetch(target.u, {
        headers: {
          ...baseHeaders,
          'Range': `bytes=${start}-${cappedEnd}`
        }
      });

      if (!videoRes.ok && videoRes.status !== 206) {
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
      return res.status(502).send('Stream pipe error');
    }
  }

  return res.status(400).json({ error: 'Invalid action' });
}
