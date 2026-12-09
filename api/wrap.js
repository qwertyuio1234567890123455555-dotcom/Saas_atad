export const config = {
  runtime: 'edge',
};

const ACCESS_KEY = 'saad1234';

const ALLOWED_DOMAINS = [
  'googlevideo.com',
  'pipedapi',
  'pipedproxy',
  'cobalt.tools',
  'imput.net',
  'dailymotion.com',
  'dmcdn.net',
  'archive.org',
  'mp3quran.net',
  'everyayah.com',
  'example.com'
];

function isAllowedUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_DOMAINS.some(
      (d) => host === d || host.endsWith('.' + d) || host.includes(d)
    );
  } catch {
    return false;
  }
}

export default async function handler(req) {
  const { searchParams } = new URL(req.url);
  const url = searchParams.get('url');
  const key = searchParams.get('key');

  if (!key || key !== ACCESS_KEY) {
    return new Response(JSON.stringify({ error: 'الباسورد غلط' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  }

  if (!url || !isAllowedUrl(url)) {
    return new Response(JSON.stringify({ error: 'الموقع ده مش مسموح بيه' }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    });
  }

  try {
    const headers = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      Accept: '*/*',
    };
    const range = req.headers.get('range');
    if (range) headers.Range = range;

    const upstream = await fetch(url, { headers, redirect: 'follow' });

    const resHeaders = new Headers();
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
      const val = upstream.headers.get(h);
      if (val) resHeaders.set(h, val);
    }
    resHeaders.set('Access-Control-Allow-Origin', '*');
    resHeaders.set('Access-Control-Allow-Headers', 'Range');
    resHeaders.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');

    return new Response(upstream.body, {
      status: upstream.status,
      headers: resHeaders,
    });
  } catch {
    return new Response(JSON.stringify({ error: 'مشكلة في الاتصال بالمصدر' }), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    });
  }
}
