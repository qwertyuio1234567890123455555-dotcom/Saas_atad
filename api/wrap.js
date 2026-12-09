export const config = {
  runtime: 'edge',
};

const ACCESS_KEY = 'saad1234';

export default async function handler(req) {
  const { searchParams } = new URL(req.url);
  const url = searchParams.get('url');
  const key = searchParams.get('key');
  const download = searchParams.get('download');
  const fname = searchParams.get('fname') || 'saad-video.mp4';

  if (!key || key !== ACCESS_KEY) {
    return new Response('Unauthorized', { status: 401 });
  }
  if (!url || !/^https?:\/\//i.test(url)) {
    return new Response('Invalid URL', { status: 400 });
  }

  try {
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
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
    if (download === '1') {
      resHeaders.set('Content-Disposition', `attachment; filename="${fname}"`);
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: resHeaders,
    });
  } catch {
    return new Response('Upstream error', { status: 502 });
  }
}
