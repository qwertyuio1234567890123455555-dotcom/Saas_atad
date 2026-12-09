export default async function handler(req, res) {
  const { action = 'reciters', url = '', download = '0', name = 'surah' } = req.query;
  res.setHeader('Access-Control-Allow-Origin', '*');

  // 1. Fetch 150+ Reciters List from mp3quran.net
  if (action === 'reciters') {
    try {
      const r = await fetch('https://www.mp3quran.net/api/v3/reciters?language=ar', {
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      const data = await r.json();
      const reciters = [];
      for (const rec of (data.reciters || [])) {
        const moshaf = rec.moshaf?.[0];
        if (moshaf && moshaf.server) {
          const srv = moshaf.server.endsWith('/') ? moshaf.server : moshaf.server + '/';
          reciters.push({
            name: `${rec.name} (${moshaf.name || 'مصحف مرتل'})`,
            server: srv
          });
        }
      }
      return res.status(200).json({ reciters });
    } catch {
      return res.status(200).json({ reciters: [] });
    }
  }

  // 2. Audio Stream & Download Proxy (Bypass School Tablet audio filter)
  if (action === 'audio') {
    if (!url || !url.startsWith('https://')) {
      return res.status(400).send('Invalid audio url');
    }

    try {
      const headers = { 'User-Agent': 'Mozilla/5.0' };
      if (req.headers.range) {
        headers['Range'] = req.headers.range;
      }

      const audioRes = await fetch(url, { headers });
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Accept-Ranges', 'bytes');
      if (audioRes.headers.get('content-length')) {
        res.setHeader('Content-Length', audioRes.headers.get('content-length'));
      }
      if (audioRes.headers.get('content-range')) {
        res.setHeader('Content-Range', audioRes.headers.get('content-range'));
      }

      if (download === '1') {
        const encoded = encodeURIComponent(`سورة-${name}.mp3`);
        res.setHeader('Content-Disposition', `attachment; filename="surah.mp3"; filename*=UTF-8''${encoded}`);
      }

      res.status(audioRes.status);

      if (audioRes.body) {
        const reader = audioRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
        return res.end();
      } else {
        const buf = Buffer.from(await audioRes.arrayBuffer());
        return res.send(buf);
      }
    } catch {
      return res.status(502).send('Audio proxy error');
    }
  }

  return res.status(400).json({ error: 'Invalid action' });
}
