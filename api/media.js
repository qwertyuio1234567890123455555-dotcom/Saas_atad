export default async function handler(req, res) {
  const { url: target } = req.query;
  if (!target) return res.status(400).send('Missing url parameter');

  const allowedHosts = [
    'pixabay.com',
    'cdn.pixabay.com',
    'i.vimeocdn.com',
    'cdn.islamic.network',
    'everyayah.com',
    'verses.quran.com',
    'audio.qurancdn.com',
    'mp3quran.net'
  ];

  let parsedTarget;
  try {
    parsedTarget = new URL(target);
  } catch {
    return res.status(400).send('Invalid URL');
  }

  const isAllowed = allowedHosts.some(
    (host) => parsedTarget.hostname === host || parsedTarget.hostname.endsWith('.' + host)
  );
  if (!isAllowed) return res.status(403).send('Host not allowed');

  const fetchHeaders = {};
  if (req.headers.range) fetchHeaders['Range'] = req.headers.range;

  try {
    const response = await fetch(target, { headers: fetchHeaders, redirect: 'follow' });
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=86400');

    ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach(h => {
      const val = response.headers.get(h);
      if (val) res.setHeader(h, val);
    });

    const arrayBuffer = await response.arrayBuffer();
    res.status(response.status).send(Buffer.from(arrayBuffer));
  } catch (err) {
    res.status(502).send('Proxy error: ' + err.message);
  }
}
