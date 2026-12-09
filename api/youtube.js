const WRAPPER_KEY = 'saad1234';

const PIPED_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.tokhmi.xyz',
  'https://pipedapi.moomoo.me',
  'https://pipedapi.syncpundit.io',
  'https://api.piped.projectsegfau.lt'
];

const COBALT_INSTANCES = [
  'https://api.cobalt.tools',
  'https://cobalt-api.kwiatekmiki.com',
  'https://cobalt.api.timelessnesses.me'
];

function buildWrappedUrl(targetUrl, download = false, fname = '') {
  let u = `/api/wrap?key=${encodeURIComponent(WRAPPER_KEY)}&url=${encodeURIComponent(targetUrl)}`;
  if (download) u += `&download=1&fname=${encodeURIComponent(fname || 'saad-video.mp4')}`;
  return u;
}

function extractYouTubeId(input) {
  const clean = (input || '').trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(clean)) return clean;
  const match = clean.match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([a-zA-Z0-9_-]{11})/);
  return match ? match[1] : null;
}

async function searchYouTube(query) {
  const res = await fetch(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
    {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'ar,en;q=0.9'
      }
    }
  );
  const html = await res.text();
  const dataMatch = html.match(/var ytInitialData = ({.+?});<\/script>/);
  if (!dataMatch) return [];

  const json = JSON.parse(dataMatch[1]);
  const contents = json?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];

  const results = [];
  for (const section of contents) {
    const items = section?.itemSectionRenderer?.contents || [];
    for (const item of items) {
      const v = item.videoRenderer;
      if (!v || !v.videoId) continue;
      results.push({
        videoId: v.videoId,
        source: 'yt',
        title: v.title?.runs?.map((r) => r.text).join('') || 'فيديو يوتيوب',
        channelName: v.ownerText?.runs?.map((r) => r.text).join('') || 'يوتيوب',
        channelId: v.ownerText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId || '',
        duration: v.lengthText?.simpleText || '',
        views: v.shortViewCountText?.simpleText || '',
        description: v.detailedMetadataSnippets?.[0]?.snippetText?.runs?.map(r => r.text).join('') || ''
      });
      if (results.length >= 10) break;
    }
    if (results.length >= 10) break;
  }
  return results;
}

async function searchDailymotion(query) {
  const dmRes = await fetch(
    `https://api.dailymotion.com/videos?search=${encodeURIComponent(query)}&fields=id,title,duration,owner.screenname,owner.id,thumbnail_480_url,views_total&limit=10`
  );
  const dmData = await dmRes.json();
  return (dmData.list || []).map((item) => {
    const mins = Math.floor((item.duration || 0) / 60);
    const secs = String((item.duration || 0) % 60).padStart(2, '0');
    return {
      videoId: item.id,
      source: 'dm',
      title: item.title,
      channelName: item['owner.screenname'] || 'Dailymotion',
      channelId: item['owner.id'] || '',
      duration: `${mins}:${secs}`,
      views: item.views_total ? `${item.views_total} مشاهدة` : '',
      thumbUrl: item.thumbnail_480_url || ''
    };
  });
}

async function resolveYouTubeStream(videoId) {
  const ytUrl = `https://www.youtube.com/watch?v=${videoId}`;

  for (const host of COBALT_INSTANCES) {
    try {
      const r = await fetch(`${host}/`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: ytUrl, videoQuality: '360', downloadMode: 'auto' })
      });
      if (!r.ok) continue;
      const data = await r.json();
      if (data.url) return { ok: true, kind: 'mp4', directUrl: data.url, source: 'cobalt' };
    } catch {}
  }

  for (const host of PIPED_INSTANCES) {
    try {
      const r = await fetch(`${host}/streams/${videoId}`);
      if (!r.ok) continue;
      const data = await r.json();
      const streams = data.videoStreams || [];
      const combined = streams.find((s) => !s.videoOnly && s.quality === '360p') || streams.find((s) => !s.videoOnly);
      if (combined && combined.url) return { ok: true, kind: 'mp4', directUrl: combined.url, source: 'piped' };
    } catch {}
  }

  return null;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const { action, q, source, id, u, token, download, fname } = req.query;

  // 1. مكتبة تشغيل HLS
  if (action === 'hlsjs') {
    const js = await fetch('https://cdn.jsdelivr.net/npm/hls.js@1.5.13/dist/hls.min.js').then(r => r.text());
    res.setHeader('Content-Type', 'application/javascript');
    return res.status(200).send(js);
  }

  // 2. تمرير الصور المصغرة
  if (action === 'thumb') {
    const targetImg = u || `https://i.ytimg.com/vi/${encodeURIComponent(id || '')}/hqdefault.jpg`;
    const imgRes = await fetch(targetImg);
    const buf = Buffer.from(await imgRes.arrayBuffer());
    res.setHeader('Content-Type', imgRes.headers.get('content-type') || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.status(200).send(buf);
  }

  // 3. البحث المزدوج
  if (action === 'search') {
    const query = (q || 'شرح العلوم المتكاملة').trim();
    const directId = extractYouTubeId(query);
    if (directId) {
      return res.status(200).json({
        items: [{ videoId: directId, source: 'yt', title: `فيديو يوتيوب (${directId})`, channelName: 'رابط مباشر', duration: '' }]
      });
    }

    let items = [];
    if (source === 'dm') {
      items = await searchDailymotion(query).catch(() => []);
    } else if (source === 'yt') {
      items = await searchYouTube(query).catch(() => []);
    } else {
      const [dm, yt] = await Promise.all([
        searchDailymotion(query).catch(() => []),
        searchYouTube(query).catch(() => [])
      ]);
      items = [...dm.slice(0, 5), ...yt.slice(0, 7)];
    }
    return res.status(200).json({ items });
  }

  // 4. تجهيز رابط التشغيل/التحميل
  if (action === 'prepare') {
    const vid = (id || '').trim();
    const isYT = /^[a-zA-Z0-9_-]{11}$/.test(vid);

    if (isYT) {
      const resolved = await resolveYouTubeStream(vid);
      if (!resolved) return res.status(200).json({ ok: false });
      const encodedToken = Buffer.from(JSON.stringify(resolved)).toString('base64url');
      return res.status(200).json({ ok: true, kind: 'mp4', token: encodedToken, directUrl: resolved.directUrl });
    } else {
      // Dailymotion
      try {
        const metaRes = await fetch(`https://www.dailymotion.com/player/metadata/video/${encodeURIComponent(vid)}`);
        const meta = await metaRes.json();
        const m3u8 = meta?.qualities?.auto?.[0]?.url;
        if (!m3u8) return res.status(200).json({ ok: false });
        const encodedToken = Buffer.from(JSON.stringify({ kind: 'hls', directUrl: m3u8 })).toString('base64url');
        return res.status(200).json({ ok: true, kind: 'hls', token: encodedToken, directUrl: m3u8 });
      } catch {
        return res.status(200).json({ ok: false });
      }
    }
  }

  // 5. تشغيل أو تحميل الملف عبر التغليف
  if (action === 'play' || action === 'hls') {
    try {
      const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
      const wrapped = buildWrappedUrl(decoded.directUrl, download === '1', fname);
      return res.redirect(302, wrapped);
    } catch {
      return res.status(400).send('Invalid token');
    }
  }

  // 6. صفحة القناة
  if (action === 'channel') {
    const items = await searchDailymotion(req.query.name || '').catch(() => []);
    return res.status(200).json({ items });
  }

  return res.status(400).json({ error: 'Unknown action' });
}
