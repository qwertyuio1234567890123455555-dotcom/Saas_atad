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

async function scrapeYouTubeSearch(query) {
  const ytHtmlRes = await fetchWithTimeout(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=ar`,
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
  if (!match || !match[1]) return [];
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
      channelId: vr.ownerText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId || vr.ownerText?.runs?.[0]?.text || vr.videoId,
      duration: vr.lengthText?.simpleText || ''
    });
    if (items.length >= 24) break;
  }
  return items;
}

export default async function handler(req, res) {
  const { action = 'search', q = '', id = '', name = '', type = 'video', download = '0' } = req.query;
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

  if (action === 'channel') {
    const channelQuery = name ? `${name}` : `${id}`;
    try {
      // Try Piped channel endpoint if ID looks like UC...
      if (id && id.startsWith('UC')) {
        for (const host of PIPED_INSTANCES) {
          try {
            const r = await fetchWithTimeout(`${host}/channel/${encodeURIComponent(id)}`);
            if (!r.ok) continue;
            const data = await r.json();
            const items = (data.relatedStreams || [])
              .filter(v => (v.url || '').includes('v='))
              .slice(0, 24)
              .map(v => ({
                videoId: v.url.split('v=')[1]?.split('&')[0] || '',
                title: v.title || 'فيديو',
                channelName: data.name || name || 'القناة',
                channelId: id,
                duration: formatDuration(v.duration)
              }))
              .filter(v => v.videoId);
            if (items.length > 0) return res.status(200).json({ items });
          } catch {}
        }
      }
      // Fallback: search videos by channel name
      const items = await scrapeYouTubeSearch(channelQuery);
      return res.status(200).json({ items });
    } catch {
      return res.status(502).json({ items: [] });
    }
  }

  if (action === 'search') {
    if (!q.trim()) return res.status(200).json({ items: [] });
    const searchQuery = type === 'shorts' ? `${q} #shorts` : q;

    // 1. Direct YouTube initialData (Fastest & most reliable)
    try {
      const items = await scrapeYouTubeSearch(searchQuery);
      if (items.length > 0) {
        return res.status(200).json({ items });
      }
    } catch {}

    // 2. Piped Fallback
    for (const host of PIPED_INSTANCES) {
      try {
        const r = await fetchWithTimeout(`${host}/search?q=${encodeURIComponent(searchQuery)}&filter=videos`);
        if (!r.ok) continue;
        const data = await r.json();
        const items = (data.items || [])
          .filter(v => (v.url || '').includes('v='))
          .slice(0, 24)
          .map(v => ({
            videoId: v.url.split('v=')[1]?.split('&')[0] || '',
            title: v.title || 'بدون عنوان',
            channelName: v.uploaderName || 'قناة يوتيوب',
            channelId: v.uploaderUrl?.split('/').pop() || v.uploaderName || 'unknown',
            duration: formatDuration(v.duration)
          }))
          .filter(v => v.videoId);
        if (items.length > 0) return res.status(200).json({ items });
      } catch {}
    }

    return res.status(502).json({ items: [] });
  }

  if (action === 'stream') {
    if (!id) return res.status(400).send('Missing video id');
    let directStreamUrl = null;
    for (const host of PIPED_INSTANCES) {
      try {
        const r = await fetchWithTimeout(`${host}/streams/${encodeURIComponent(id)}`);
        if (!r.ok) continue;
        const info = await r.json();
        const streams = (info.videoStreams || []).filter(s => !s.videoOnly && s.format === 'MPEG_4');
        const chosen = streams.find(s => s.quality === '360p') || streams[0];
        if (chosen && chosen.url) {
          directStreamUrl = chosen.url;
          break;
        }
      } catch {}
    }
    if (!directStreamUrl) return res.status(502).send('Stream unavailable');
    return res.redirect(302, directStreamUrl);
  }

  return res.status(400).json({ error: 'Invalid action' });
}
