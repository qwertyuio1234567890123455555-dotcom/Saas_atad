const PIPED_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.tokhmi.xyz',
  'https://pipedapi.moomoo.me',
  'https://pipedapi.syncpundit.io',
  'https://api.piped.projectsegfau.lt'
];

const INVIDIOUS_INSTANCES = [
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://yewtu.be'
];

function formatDuration(sec) {
  if (!sec || isNaN(sec)) return '';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

async function fetchWithTimeout(url, options = {}, ms = 5500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  const { action = 'search', q = '', id = '', download = '0' } = req.query;
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (action === 'thumb') {
    if (!id) return res.status(400).send('Missing id');
    try {
      const thumbRes = await fetchWithTimeout(`https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`, {}, 4000);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      const buf = Buffer.from(await thumbRes.arrayBuffer());
      return res.status(200).send(buf);
    } catch {
      return res.status(502).send('Thumb error');
    }
  }

  if (action === 'search') {
    if (!q.trim()) return res.status(200).json({ items: [] });

    // 1. Try Piped instances first
    for (const host of PIPED_INSTANCES) {
      try {
        const r = await fetchWithTimeout(`${host}/search?q=${encodeURIComponent(q)}&filter=videos`);
        if (!r.ok) continue;
        const data = await r.json();
        const rawItems = data.items || data || [];
        const items = rawItems
          .filter(v => (v.type === 'stream' || v.url) && (v.url || '').includes('v='))
          .slice(0, 24)
          .map(v => {
            const vid = v.url.split('v=')[1]?.split('&')[0] || '';
            return {
              videoId: vid,
              title: v.title || 'بدون عنوان',
              channelName: v.uploaderName || 'قناة يوتيوب',
              channelId: v.uploaderUrl || v.uploaderName || 'unknown',
              duration: formatDuration(v.duration)
            };
          })
          .filter(v => v.videoId);

        if (items.length > 0) {
          return res.status(200).json({ items });
        }
      } catch {}
    }

    // 2. Fallback to Invidious instances
    for (const host of INVIDIOUS_INSTANCES) {
      try {
        const r = await fetchWithTimeout(`${host}/api/v1/search?q=${encodeURIComponent(q)}&type=video`);
        if (!r.ok) continue;
        const list = await r.json();
        const items = (list || [])
          .filter(v => v.type === 'video' && v.videoId)
          .slice(0, 24)
          .map(v => ({
            videoId: v.videoId,
            title: v.title,
            channelName: v.author || 'قناة يوتيوب',
            channelId: v.authorId || v.author || 'unknown',
            duration: formatDuration(v.lengthSeconds)
          }));
        if (items.length > 0) {
          return res.status(200).json({ items });
        }
      } catch {}
    }

    // 3. Fallback: scrape YouTube initialData JSON directly
    try {
      const ytHtmlRes = await fetchWithTimeout(
        `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&hl=ar`,
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Accept-Language': 'ar,en;q=0.9'
          }
        },
        6500
      );
      const html = await ytHtmlRes.text();
      const match = html.match(/var ytInitialData = (\{.*?\});<\/script>/);
      if (match && match[1]) {
        const parsed = JSON.parse(match[1]);
        const contents =
          parsed?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents || [];
        const items = [];
        for (const entry of contents) {
          const vr = entry.videoRenderer;
          if (!vr || !vr.videoId) continue;
          items.push({
            videoId: vr.videoId,
            title: vr.title?.runs?.[0]?.text || 'فيديو يوتيوب',
            channelName: vr.ownerText?.runs?.[0]?.text || 'قناة يوتيوب',
            channelId: vr.ownerText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId || vr.videoId,
            duration: vr.lengthText?.simpleText || ''
          });
          if (items.length >= 24) break;
        }
        if (items.length > 0) {
          return res.status(200).json({ items });
        }
      }
    } catch {}

    return res.status(502).json({ items: [], error: 'تعذر جلب نتائج البحث حالياً' });
  }

  if (action === 'stream') {
    if (!id) return res.status(400).send('Missing video id');

    let directStreamUrl = null;

    // Try Piped streams first
    for (const host of PIPED_INSTANCES) {
      try {
        const r = await fetchWithTimeout(`${host}/streams/${encodeURIComponent(id)}`);
        if (!r.ok) continue;
        const info = await r.json();
        const streams = (info.videoStreams || []).filter(s => !s.videoOnly && s.format === 'MPEG_4');
        const chosen = streams.find(s => s.quality === '720p') ||
                       streams.find(s => s.quality === '360p') ||
                       streams[0];
        if (chosen && chosen.url) {
          directStreamUrl = chosen.url;
          break;
        }
      } catch {}
    }

    // Fallback to Invidious streams
    if (!directStreamUrl) {
      for (const host of INVIDIOUS_INSTANCES) {
        try {
          const r = await fetchWithTimeout(`${host}/api/v1/videos/${encodeURIComponent(id)}`);
          if (!r.ok) continue;
          const info = await r.json();
          const formats = info.formatStreams || [];
          const mp4 = formats.find(f => f.container === 'mp4' && f.qualityLabel === '720p') ||
                      formats.find(f => f.container === 'mp4' && f.qualityLabel === '360p') ||
                      formats[0];
          if (mp4 && mp4.url) {
            directStreamUrl = mp4.url;
            break;
          }
        } catch {}
      }
    }

    if (!directStreamUrl) {
      return res.status(502).send('Stream unavailable');
    }

    try {
      const fetchHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      };
      if (req.headers.range) {
        fetchHeaders['Range'] = req.headers.range;
      }

      const videoRes = await fetch(directStreamUrl, { headers: fetchHeaders });

      res.setHeader('Content-Type', videoRes.headers.get('content-type') || 'video/mp4');
      if (videoRes.headers.get('content-length')) res.setHeader('Content-Length', videoRes.headers.get('content-length'));
      if (videoRes.headers.get('content-range')) res.setHeader('Content-Range', videoRes.headers.get('content-range'));
      res.setHeader('Accept-Ranges', 'bytes');

      if (download === '1') {
        res.setHeader('Content-Disposition', `attachment; filename="youtube-${id}.mp4"`);
      }

      res.status(videoRes.status);

      // Stream chunks directly without buffering whole file in memory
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
    } catch (e) {
      return res.status(502).send('Stream pipe error');
    }
  }

  return res.status(400).json({ error: 'Invalid action' });
}
