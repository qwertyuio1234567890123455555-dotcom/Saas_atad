const INVIDIOUS_HOSTS = [
  'https://inv.nadeko.net',
  'https://yewtu.be',
  'https://invidious.nerdvpn.de',
  'https://iv.datura.network',
  'https://invidious.privacyredirect.com'
];

const PIPED_HOSTS = [
  'https://pipedapi.kavin.rocks',
  'https://api.piped.private.coffee',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.drgns.space'
];

const COBALT_HOSTS = [
  'https://api.cobalt.tools',
  'https://cobalt-api.kwiatekmiki.com',
  'https://cobalt.api.timelessnesses.me'
];

function formatDuration(sec) {
  if (!sec || isNaN(sec)) return '';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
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

async function scrapeYouTubeSearch(query) {
  const res = await fetchTimeout(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=ar`,
    {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'ar,en;q=0.9'
      }
    },
    6000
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

// Parallel fast resolver so Vercel doesn't time out
async function resolveStreamFast(videoId) {
  const tasks = [];

  // 1. Invidious parallel checks
  for (const host of INVIDIOUS_HOSTS) {
    tasks.push((async () => {
      const r = await fetchTimeout(`${host}/api/v1/videos/${encodeURIComponent(videoId)}`, {}, 4500);
      if (!r.ok) throw new Error('bad');
      const info = await r.json();
      const formats = info.formatStreams || [];
      const mp4 = formats.find(f => f.container === 'mp4' && f.qualityLabel === '360p') || formats.find(f => f.container === 'mp4') || formats[0];
      if (!mp4 || !mp4.url) throw new Error('no url');
      // Convert relative invidious proxy URLs if returned
      return mp4.url.startsWith('/') ? `${host}${mp4.url}` : mp4.url;
    })());
  }

  // 2. Piped parallel checks
  for (const host of PIPED_HOSTS) {
    tasks.push((async () => {
      const r = await fetchTimeout(`${host}/streams/${encodeURIComponent(videoId)}`, {}, 4500);
      if (!r.ok) throw new Error('bad');
      const info = await r.json();
      const streams = (info.videoStreams || []).filter(s => !s.videoOnly && s.format === 'MPEG_4');
      const chosen = streams.find(s => s.quality === '360p') || streams[0];
      if (!chosen || !chosen.url) throw new Error('no url');
      return chosen.url;
    })());
  }

  // 3. Cobalt parallel checks
  for (const host of COBALT_HOSTS) {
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
      if (!r.ok) throw new Error('bad');
      const data = await r.json();
      if (!data || !data.url) throw new Error('no url');
      return data.url;
    })());
  }

  try {
    return await Promise.any(tasks);
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  const { action = 'search', q = '', id = '', name = '', type = 'video', download = '0', title = 'video' } = req.query;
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

  // 4. Direct Video Stream & 360p Download Proxy
  if (action === 'play' || action === 'download360') {
    if (!id) return res.status(400).send('Missing video id');
    const directMp4Url = await resolveStreamFast(id);

    if (!directMp4Url) {
      return res.status(502).send('No active stream found');
    }

    try {
      const fetchHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      };
      if (req.headers.range) {
        fetchHeaders['Range'] = req.headers.range;
      }

      const videoRes = await fetch(directMp4Url, { headers: fetchHeaders });

      res.setHeader('Content-Type', videoRes.headers.get('content-type') || 'video/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      if (videoRes.headers.get('content-length')) {
        res.setHeader('Content-Length', videoRes.headers.get('content-length'));
      }
      if (videoRes.headers.get('content-range')) {
        res.setHeader('Content-Range', videoRes.headers.get('content-range'));
      }

      if (download === '1' || action === 'download360') {
        const cleanName = String(title || 'video').replace(/[^\w\u0600-\u06FF\s-]/g, '').trim().slice(0, 40) || id;
        const encoded = encodeURIComponent(`${cleanName}-360p.mp4`);
        res.setHeader('Content-Disposition', `attachment; filename="video-360p.mp4"; filename*=UTF-8''${encoded}`);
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
