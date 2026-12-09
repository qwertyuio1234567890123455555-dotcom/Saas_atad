const PIXABAY_KEYS = [
  '47617752-7726a7a885850c86935455794',
  '38262375-4703235705471944816505507',
  '25540812-faf2b76d586c1787d2dd02736'
];

export default async function handler(req, res) {
  const { action = 'search', q = 'nature', type = 'image', url = '', download = '0', ext = 'jpg', fname = '' } = req.query;
  res.setHeader('Access-Control-Allow-Origin', '*');

  // 1. Proxy Images & Videos through Vercel
  if (action === 'proxy') {
    if (!url || !url.startsWith('http')) return res.status(400).send('Invalid url');
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      const contentType = r.headers.get('content-type') || (ext === 'mp4' ? 'video/mp4' : 'image/jpeg');
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400');

      if (download === '1') {
        const safeAscii = String(fname || `saad-${ext}-${Date.now()}-${Math.floor(Math.random() * 10000)}.${ext}`).replace(/[^a-zA-Z0-9._-]/g, '_');
        res.setHeader('Content-Disposition', `attachment; filename="${safeAscii}"`);
      }

      if (r.body) {
        const reader = r.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
        return res.end();
      } else {
        const buf = Buffer.from(await r.arrayBuffer());
        return res.send(buf);
      }
    } catch {
      return res.status(502).send('Proxy error');
    }
  }

  // 2. Search Images & Videos
  const endpoint = type === 'video' ? 'https://pixabay.com/api/videos/' : 'https://pixabay.com/api/';

  for (const key of PIXABAY_KEYS) {
    try {
      const apiUrl = `${endpoint}?key=${key}&q=${encodeURIComponent(q)}&lang=ar&per_page=24&safesearch=true`;
      const r = await fetch(apiUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) continue;
      const data = await r.json();
      if (data && Array.isArray(data.hits) && data.hits.length > 0) {
        const items = data.hits.map(h => {
          if (type === 'video') {
            const vidThumb = h.videos?.tiny?.thumbnail || h.videos?.small?.thumbnail || `https://i.vimeocdn.com/video/${h.picture_id}_295x166.jpg`;
            const vidUrl = h.videos?.small?.url || h.videos?.medium?.url || '';
            return { thumb: vidThumb, downloadUrl: vidUrl };
          } else {
            return {
              thumb: h.webformatURL,
              downloadUrl: h.largeImageURL || h.webformatURL
            };
          }
        }).filter(x => x.thumb && x.downloadUrl);

        if (items.length > 0) {
          return res.status(200).json({ items });
        }
      }
    } catch {}
  }

  // Fallback to Wikimedia Commons
  try {
    const fileTypeFilter = type === 'video' ? 'filetype:webm|ogg|mp4' : 'filetype:bitmap';
    const wikiUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q + ' ' + fileTypeFilter)}&gsrnamespace=6&gsrlimit=20&prop=imageinfo&iiprop=url&iiurlwidth=480&format=json&origin=*`;
    const wr = await fetch(wikiUrl, { headers: { 'User-Agent': 'SaadAtadPWA/1.0' } });
    const wdata = await wr.json();
    const pages = Object.values(wdata?.query?.pages || {});
    const items = pages
      .filter(p => p.imageinfo && p.imageinfo[0]?.thumburl)
      .map(p => ({
        thumb: p.imageinfo[0].thumburl,
        downloadUrl: p.imageinfo[0].url
      }));
    return res.status(200).json({ items });
  } catch {}

  return res.status(200).json({ items: [] });
}
