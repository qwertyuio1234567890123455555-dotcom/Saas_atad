export default async function handler(req, res) {
  const { url: target } = req.query;

  if (!target) {
    return res.status(400).send('Missing url parameter');
  }

  const allowedHosts = [
    'pixabay.com',
    'cdn.pixabay.com',
    'i.vimeocdn.com',
    'cdn.islamic.network',
    'everyayah.com',
    'verses.quran.com',
    'audio.qurancdn.com'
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
  if (!isAllowed) {
    return res.status(403).send('Host not allowed');
  }

  const fetchHeaders = {};
  if (req.headers.range) {
    fetchHeaders['Range'] = req.headers.range;
  }

  try {
    const response = await fetch(target, {
      headers: fetchHeaders,
      redirect: 'follow'
    });

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=86400');

    const contentType = response.headers.get('content-type');
    if (contentType) res.setHeader('Content-Type', contentType);

    const contentLength = response.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);

    const contentRange = response.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);

    const acceptRanges = response.headers.get('accept-ranges');
    if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);

    const arrayBuffer = await response.arrayBuffer();
    res.status(response.status).send(Buffer.from(arrayBuffer));
  } catch (err) {
    res.status(502).send('Proxy error: ' + err.message);
  }
}
