const INSTANCES = [
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://yewtu.be',
  'https://invidious.privacyredirect.com'
];

function formatDuration(sec) {
  if (!sec || isNaN(sec)) return '';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export default async function handler(req, res) {
  const { action = 'search', q = '', id = '', download = '0' } = req.query;
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (action === 'thumb') {
    if (!id) return res.status(400).send('Missing id');
    try {
      const thumbRes = await fetch(`https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      const buf = Buffer.from(await thumbRes.arrayBuffer());
      return res.status(200).send(buf);
    } catch (e) {
      return res.status(502).send('Thumb error');
    }
  }

  if (action === 'search') {
    for (const host of INSTANCES) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const r = await fetch(`${host}/api/v1/search?q=${encodeURIComponent(q)}&type=video`, {
          signal: controller.signal
        });
        clearTimeout(timer);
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
        return res.status(200).json({ items });
      } catch (e) {}
    }
    return res.status(502).json({ items: [], error: 'All YouTube search nodes busy' });
  }

  if (action === 'stream') {
    if (!id) return res.status(400).send('Missing video id');
    for (const host of INSTANCES) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const r = await fetch(`${host}/api/v1/videos/${encodeURIComponent(id)}`, {
          signal: controller.signal
        });
        clearTimeout(timer);
        if (!r.ok) continue;
        const info = await r.json();
        const formats = info.formatStreams || [];
        const mp4 = formats.find(f => f.container === 'mp4' && f.qualityLabel === '720p') ||
                    formats.find(f => f.container === 'mp4' && f.qualityLabel === '360p') ||
                    formats[0];

        if (mp4 && mp4.url) {
          const fetchHeaders = {};
          if (req.headers.range) fetchHeaders['Range'] = req.headers.range;
          const videoRes = await fetch(mp4.url, { headers: fetchHeaders });

          res.setHeader('Content-Type', videoRes.headers.get('content-type') || 'video/mp4');
          if (videoRes.headers.get('content-length')) res.setHeader('Content-Length', videoRes.headers.get('content-length'));
          if (videoRes.headers.get('content-range')) res.setHeader('Content-Range', videoRes.headers.get('content-range'));
          if (videoRes.headers.get('accept-ranges')) res.setHeader('Accept-Ranges', videoRes.headers.get('accept-ranges'));
          if (download === '1') {
            res.setHeader('Content-Disposition', `attachment; filename="youtube-${id}.mp4"`);
          }

          const buf = Buffer.from(await videoRes.arrayBuffer());
          return res.status(videoRes.status).send(buf);
        }
      } catch (e) {}
    }
    return res.status(502).send('Unable to stream video right now');
  }

  return res.status(400).json({ error: 'Invalid action' });
}
