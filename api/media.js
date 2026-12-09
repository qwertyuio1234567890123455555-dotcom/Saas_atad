const PIXABAY_KEYS = [
  '47617752-7726a7a885850c86935455794',
  '38262375-4703235705471944816505507',
  '25540812-faf2b76d586c1787d2dd02736'
];

export default async function handler(req, res) {
  const { q = 'nature', type = 'image' } = req.query;
  res.setHeader('Access-Control-Allow-Origin', '*');

  const endpoint = type === 'video' ? 'https://pixabay.com/api/videos/' : 'https://pixabay.com/api/';

  for (const key of PIXABAY_KEYS) {
    try {
      const url = `${endpoint}?key=${key}&q=${encodeURIComponent(q)}&lang=ar&per_page=24&safesearch=true`;
      const r = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      if (!r.ok) continue;
      const data = await r.json();
      if (data && Array.isArray(data.hits)) {
        return res.status(200).json({ hits: data.hits });
      }
    } catch {}
  }

  // Fallback to Wikimedia Commons API if Pixabay keys are rate-limited
  if (type === 'image') {
    try {
      const wikiUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q)}&gsrnamespace=6&gsrlimit=20&prop=imageinfo&iiprop=url&iiurlwidth=640&format=json&origin=*`;
      const wr = await fetch(wikiUrl, { headers: { 'User-Agent': 'SaadAtadPWA/1.0' } });
      const wdata = await wr.json();
      const pages = Object.values(wdata?.query?.pages || {});
      const hits = pages
        .filter(p => p.imageinfo && p.imageinfo[0]?.thumburl)
        .map(p => ({
          tags: p.title.replace('File:', '').replace(/\.[^.]+$/, ''),
          webformatURL: p.imageinfo[0].thumburl,
          largeImageURL: p.imageinfo[0].url
        }));
      return res.status(200).json({ hits });
    } catch {}
  }

  return res.status(200).json({ hits: [] });
}
