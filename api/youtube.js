export const config = {
  runtime: 'edge'
};

const PIPED_INSTANCES = [
  'https://api.piped.private.coffee',
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.smnz.de'
];

const INVIDIOUS_INSTANCES = [
  'https://invidious.nerdvpn.de',
  'https://yt.chocolatemoo53.com',
  'https://invidious.tiekoetter.com',
  'https://yewtu.be',
  'https://inv.nadeko.net'
];

function toBase64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(b64url) {
  try {
    let b64 = String(b64url).replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return '';
  }
}

function encodeToken(obj) {
  return toBase64Url(JSON.stringify(obj));
}

function decodeToken(token) {
  try {
    const raw = fromBase64Url(token);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (obj && typeof obj.u === 'string' && obj.u.startsWith('https://')) return obj;
  } catch {}
  return null;
}

async function fetchTimeout(url, options = {}, ms = 5500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    ...extra
  };
}

// Get fresh visitorData + session cookie from YouTube embed page
async function getYouTubeSession(videoId) {
  try {
    const r = await fetchTimeout(
      `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?hl=ar`,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
          'Accept-Language': 'ar,en;q=0.9'
        }
      },
      4500
    );
    const html = await r.text();
    const vm = html.match(/"visitorData"\s*:\s*"([^"]+)"/);
    const visitorData = vm ? vm[1] : '';
    const cookie = r.headers.get('set-cookie') || '';
    return { visitorData, cookie };
  } catch {
    return { visitorData: '', cookie: '' };
  }
}

// Verify candidate URL returns playable video or m3u8 manifest (not HTML bot page)
async function verifyStreamUrl(url, userAgent = 'Mozilla/5.0', referer = '', expectedKind = 'mp4') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const headers = { 'User-Agent': userAgent };
    if (expectedKind === 'mp4') headers['Range'] = 'bytes=0-1023';
    if (referer) headers['Referer'] = referer;

    const r = await fetch(url, { headers, signal: controller.signal });
    const ct = (r.headers.get('content-type') || '').toLowerCase();

    if (expectedKind === 'hls') {
      if (r.ok && (ct.includes('mpegurl') || ct.includes('text/plain') || url.includes('.m3u8'))) {
        const txt = await r.text();
        if (txt.includes('#EXTM3U')) {
          return { kind: 'hls', url, userAgent, referer };
        }
      }
      throw new Error('Invalid HLS manifest');
    }

    if ((r.status === 200 || r.status === 206) && !ct.includes('text/html') && !ct.includes('application/json')) {
      controller.abort();
      return { kind: 'mp4', url, userAgent, referer };
    }
    throw new Error('Not a playable MP4');
  } finally {
    clearTimeout(timer);
  }
}

async function scrapeYouTubeSearch(query) {
  const res = await fetchTimeout(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=ar`,
    {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        'Accept-Language': 'ar,en;q=0.9'
      }
    },
    6500
  );
  const html = await res.text();
  const match = html.match(/var ytInitialData = (\{.*?\});<\/script>/);
  if (!match || !match[1]) return [];
  const parsed = JSON.parse(match[1]);
  const contents =
    parsed?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents?.[0]?.itemSectionRenderer?.contents || [];
  const items = [];
  for (const entry of contents) {
    const vr = entry.videoRenderer;
    if (!vr || !vr.videoId) continue;

    const descRuns = vr.detailedMetadataSnippets?.[0]?.snippetText?.runs || vr.descriptionSnippet?.runs || [];
    const description = descRuns.map(r => r.text).join('') || '';
    const views = vr.viewCountText?.simpleText || vr.shortViewCountText?.simpleText || '';

    items.push({
      videoId: vr.videoId,
      title: vr.title?.runs?.[0]?.text || 'فيديو يوتيوب',
      channelName: vr.ownerText?.runs?.[0]?.text || 'قناة يوتيوب',
      channelId: vr.ownerText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId || vr.ownerText?.runs?.[0]?.text || vr.videoId,
      duration: vr.lengthText?.simpleText || '',
      views,
      description
    });
    if (items.length >= 24) break;
  }
  return items;
}

// Creative Multi-Protocol Stream Resolver (HLS m3u8 + Direct MP4 + Edge Mirrors)
async function resolveBestStream(videoId) {
  const session = await getYouTubeSession(videoId);
  const tasks = [];

  // 1. YouTube IOS Client -> HLS (.m3u8) Manifest + Direct Formats
  tasks.push((async () => {
    const ua = 'com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1 like Mac OS X;)';
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': ua
    };
    if (session.visitorData) headers['X-Goog-Visitor-Id'] = session.visitorData;
    if (session.cookie) headers['Cookie'] = session.cookie;

    const r = await fetchTimeout(
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          videoId,
          context: {
            client: {
              clientName: 'IOS',
              clientVersion: '19.45.4',
              deviceMake: 'Apple',
              deviceModel: 'iPhone16,2',
              osName: 'iOS',
              osVersion: '18.1',
              hl: 'ar',
              gl: 'EG',
              visitorData: session.visitorData || undefined
            }
          },
          contentCheckOk: true,
          racyCheckOk: true
        })
      },
      5000
    );
    if (!r.ok) throw new Error('IOS HTTP error');
    const data = await r.json();
    const sd = data?.streamingData;
    if (!sd) throw new Error('No IOS streamingData');

    if (sd.hlsManifestUrl) {
      return await verifyStreamUrl(sd.hlsManifestUrl, ua, '', 'hls');
    }
    const formats = sd.formats || [];
    const mp4 = formats.find(f => f.itag === 18 && f.url) || formats.find(f => f.url);
    if (mp4 && mp4.url) {
      return await verifyStreamUrl(mp4.url, ua, '', 'mp4');
    }
    throw new Error('No playable IOS stream');
  })());

  // 2. YouTube ANDROID_VR Client with visitorData handshake
  tasks.push((async () => {
    const ua = 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': ua
    };
    if (session.visitorData) headers['X-Goog-Visitor-Id'] = session.visitorData;
    if (session.cookie) headers['Cookie'] = session.cookie;

    const r = await fetchTimeout(
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          videoId,
          context: {
            client: {
              clientName: 'ANDROID_VR',
              clientVersion: '1.60.19',
              androidSdkVersion: 32,
              deviceMake: 'Oculus',
              deviceModel: 'Quest 3',
              osName: 'Android',
              osVersion: '12L',
              hl: 'ar',
              gl: 'EG',
              visitorData: session.visitorData || undefined
            }
          },
          contentCheckOk: true,
          racyCheckOk: true
        })
      },
      5000
    );
    if (!r.ok) throw new Error('ANDROID_VR HTTP error');
    const data = await r.json();
    const formats = data?.streamingData?.formats || [];
    const mp4 = formats.find(f => f.itag === 18 && f.url) || formats.find(f => f.url);
    if (!mp4 || !mp4.url) throw new Error('No ANDROID_VR URL');
    return await verifyStreamUrl(mp4.url, ua, '', 'mp4');
  })());

  // 3. YouTube TVHTML5 Embedded Player Client with visitorData
  tasks.push((async () => {
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': ua,
      'Referer': 'https://www.youtube.com/',
      'Origin': 'https://www.youtube.com'
    };
    if (session.visitorData) headers['X-Goog-Visitor-Id'] = session.visitorData;

    const r = await fetchTimeout(
      'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          videoId,
          context: {
            client: {
              clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
              clientVersion: '2.0',
              hl: 'ar',
              gl: 'EG',
              visitorData: session.visitorData || undefined
            },
            thirdParty: { embedUrl: 'https://www.youtube.com/' }
          },
          contentCheckOk: true,
          racyCheckOk: true
        })
      },
      5000
    );
    if (!r.ok) throw new Error('TVHTML5 error');
    const data = await r.json();
    const formats = data?.streamingData?.formats || [];
    const mp4 = formats.find(f => f.itag === 18 && f.url) || formats.find(f => f.url);
    if (!mp4 || !mp4.url) throw new Error('No TVHTML5 URL');
    return await verifyStreamUrl(mp4.url, ua, 'https://www.youtube.com/', 'mp4');
  })());

  // 4. Updated 2026 Invidious & Piped Instances
  for (const host of INVIDIOUS_INSTANCES) {
    tasks.push((async () => {
      const candidate = `${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=18&local=true`;
      return await verifyStreamUrl(candidate, 'Mozilla/5.0', '', 'mp4');
    })());
  }

  for (const host of PIPED_INSTANCES) {
    tasks.push((async () => {
      const r = await fetchTimeout(`${host}/streams/${encodeURIComponent(videoId)}`, {}, 4500);
      if (!r.ok) throw new Error('Piped HTTP error');
      const info = await r.json();
      const streams = (info.videoStreams || []).filter(s => !s.videoOnly && (s.format === 'MPEG_4' || (s.mimeType || '').includes('mp4')));
      const chosen = streams.find(s => s.quality === '360p') || streams[0];
      if (!chosen || !chosen.url) throw new Error('No Piped URL');
      return await verifyStreamUrl(chosen.url, 'Mozilla/5.0', '', 'mp4');
    })());
  }

  // 5. Public SaveNow / Loader 360p MP4 Proxy
  for (const apiBase of ['https://p.savenow.to', 'https://ab.cococococ.com']) {
    tasks.push((async () => {
      const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
      const initUrl = `${apiBase}/ajax/download.php?copyright=0&format=360&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`;
      const r = await fetchTimeout(initUrl, { headers: { 'User-Agent': ua } }, 4500);
      if (!r.ok) throw new Error('SaveNow init error');
      const data = await r.json();
      if (data && data.download_url) {
        return await verifyStreamUrl(data.download_url, ua, '', 'mp4');
      }
      if (data && data.progress_url) {
        for (let i = 0; i < 6; i++) {
          await new Promise(res => setTimeout(res, 750));
          const pr = await fetchTimeout(data.progress_url, { headers: { 'User-Agent': ua } }, 3000);
          if (!pr.ok) continue;
          const pdata = await pr.json();
          if (pdata && pdata.download_url) {
            return await verifyStreamUrl(pdata.download_url, ua, '', 'mp4');
          }
        }
      }
      throw new Error('SaveNow timeout');
    })());
  }

  try {
    return await Promise.any(tasks);
  } catch {
    return null;
  }
}

// Helper to resolve variant playlist from Master HLS m3u8
async function getVariantHlsPlaylist(masterUrl, userAgent) {
  const r = await fetchTimeout(masterUrl, { headers: { 'User-Agent': userAgent } }, 5000);
  const text = await r.text();
  if (!text.includes('#EXT-X-STREAM-INF')) {
    return { baseUrl: masterUrl, text };
  }
  const lines = text.split('\n');
  let chosenUrl = '';
  let fallbackUrl = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const next = (lines[i + 1] || '').trim();
      if (next && !next.startsWith('#')) {
        const abs = new URL(next, masterUrl).toString();
        if (!fallbackUrl) fallbackUrl = abs;
        if (line.includes('640x360') || line.includes('854x480') || line.includes('426x240')) {
          chosenUrl = abs;
          break;
        }
      }
    }
  }
  const finalPlaylistUrl = chosenUrl || fallbackUrl || masterUrl;
  const vr = await fetchTimeout(finalPlaylistUrl, { headers: { 'User-Agent': userAgent } }, 5000);
  const vText = await vr.text();
  return { baseUrl: finalPlaylistUrl, text: vText };
}

export default async function handler(req) {
  const reqUrl = new URL(req.url);
  const action = reqUrl.searchParams.get('action') || 'search';
  const q = reqUrl.searchParams.get('q') || '';
  const id = reqUrl.searchParams.get('id') || '';
  const name = reqUrl.searchParams.get('name') || '';
  const type = reqUrl.searchParams.get('type') || 'video';
  const download = reqUrl.searchParams.get('download') || '0';
  const fname = reqUrl.searchParams.get('fname') || '';
  const token = reqUrl.searchParams.get('token') || '';
  const segUrl = reqUrl.searchParams.get('u') || '';

  // 0. Proxy Hls.js library through Vercel so school tablet never blocks CDN
  if (action === 'hlsjs') {
    try {
      const r = await fetchTimeout('https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js', {}, 6000);
      return new Response(r.body, {
        status: 200,
        headers: corsHeaders({
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'public, max-age=86400'
        })
      });
    } catch {
      return new Response('// Hls fallback', { status: 200, headers: corsHeaders({ 'Content-Type': 'application/javascript' }) });
    }
  }

  // 1. Thumbnail Proxy
  if (action === 'thumb') {
    if (!id) return new Response('Missing id', { status: 400 });
    try {
      let thumbRes = await fetchTimeout(`https://i.ytimg.com/vi/${encodeURIComponent(id)}/hqdefault.jpg`, {}, 4000);
      if (!thumbRes.ok) {
        thumbRes = await fetchTimeout(`https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`, {}, 4000);
      }
      return new Response(thumbRes.body, {
        status: 200,
        headers: corsHeaders({
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'public, max-age=86400'
        })
      });
    } catch {
      return new Response('Thumb error', { status: 502 });
    }
  }

  // 2. Channel Videos
  if (action === 'channel') {
    const channelQuery = name ? `${name}` : `${id}`;
    try {
      const items = await scrapeYouTubeSearch(channelQuery);
      return new Response(JSON.stringify({ items }), {
        status: 200,
        headers: corsHeaders({ 'Content-Type': 'application/json' })
      });
    } catch {
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: corsHeaders({ 'Content-Type': 'application/json' })
      });
    }
  }

  // 3. Search Videos & Shorts
  if (action === 'search') {
    if (!q.trim()) {
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: corsHeaders({ 'Content-Type': 'application/json' })
      });
    }
    const searchQuery = type === 'shorts' ? `${q} #shorts` : q;
    try {
      const items = await scrapeYouTubeSearch(searchQuery);
      return new Response(JSON.stringify({ items }), {
        status: 200,
        headers: corsHeaders({ 'Content-Type': 'application/json' })
      });
    } catch {
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: corsHeaders({ 'Content-Type': 'application/json' })
      });
    }
  }

  // 4. Prepare Step: Resolves stream URL & returns kind ('mp4' or 'hls') + token
  if (action === 'prepare') {
    if (!id) {
      return new Response(JSON.stringify({ ok: false }), {
        status: 400,
        headers: corsHeaders({ 'Content-Type': 'application/json' })
      });
    }
    const resolved = await resolveBestStream(id);
    if (!resolved || !resolved.url) {
      return new Response(JSON.stringify({ ok: false }), {
        status: 200,
        headers: corsHeaders({ 'Content-Type': 'application/json' })
      });
    }
    const streamToken = encodeToken({
      k: resolved.kind,
      u: resolved.url,
      a: resolved.userAgent || 'Mozilla/5.0',
      r: resolved.referer || ''
    });
    return new Response(JSON.stringify({ ok: true, kind: resolved.kind, token: streamToken }), {
      status: 200,
      headers: corsHeaders({ 'Content-Type': 'application/json' })
    });
  }

  // 5. HLS Rewritten Playlist Proxy (for YouTube iOS .m3u8 streams)
  if (action === 'hls') {
    const target = decodeToken(token);
    if (!target) return new Response('Invalid HLS token', { status: 400 });
    try {
      const { baseUrl, text } = await getVariantHlsPlaylist(target.u, target.a);
      const uaToken = encodeToken({ u: 'https://ok', a: target.a });
      const rewritten = text
        .split('\n')
        .map(line => {
          const trimmed = line.trim();
          if (!trimmed) return line;
          if (trimmed.startsWith('#')) {
            return trimmed.replace(/URI="([^"]+)"/g, (_, uri) => {
              const abs = new URL(uri, baseUrl).toString();
              return `URI="/api/youtube?action=seg&tk=${encodeURIComponent(uaToken)}&u=${encodeURIComponent(abs)}"`;
            });
          }
          const abs = new URL(trimmed, baseUrl).toString();
          return `/api/youtube?action=seg&tk=${encodeURIComponent(uaToken)}&u=${encodeURIComponent(abs)}`;
        })
        .join('\n');

      return new Response(rewritten, {
        status: 200,
        headers: corsHeaders({
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Cache-Control': 'no-cache'
        })
      });
    } catch {
      return new Response('HLS playlist error', { status: 502 });
    }
  }

  // 6. HLS Media Segment Proxy (Zero-copy Edge stream)
  if (action === 'seg') {
    if (!segUrl || !segUrl.startsWith('https://')) return new Response('Invalid segment', { status: 400 });
    const tk = decodeToken(reqUrl.searchParams.get('tk') || '');
    const ua = tk?.a || 'com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1 like Mac OS X;)';
    try {
      const segRes = await fetchTimeout(segUrl, { headers: { 'User-Agent': ua } }, 8000);
      return new Response(segRes.body, {
        status: segRes.status,
        headers: corsHeaders({
          'Content-Type': segRes.headers.get('content-type') || 'video/mp2t',
          'Cache-Control': 'public, max-age=3600'
        })
      });
    } catch {
      return new Response('Segment error', { status: 502 });
    }
  }

  // 7. Direct MP4 Play & Full Video Download (Zero-copy Edge stream, NO 4.5MB limit!)
  if (action === 'play' || action === 'download360') {
    let target = decodeToken(token);
    if (!target && id) {
      const resolved = await resolveBestStream(id);
      if (resolved && resolved.url) {
        target = { k: resolved.kind, u: resolved.url, a: resolved.userAgent || 'Mozilla/5.0', r: resolved.referer || '' };
      }
    }
    if (!target) return new Response('Stream unavailable', { status: 502 });

    const isDownload = download === '1' || action === 'download360';

    // If stream is HLS and user requested download, stitch TS segments into continuous downloadable stream
    if (target.k === 'hls' && isDownload) {
      try {
        const { baseUrl, text } = await getVariantHlsPlaylist(target.u, target.a);
        const segUrls = text
          .split('\n')
          .map(l => l.trim())
          .filter(l => l && !l.startsWith('#'))
          .map(l => new URL(l, baseUrl).toString());

        const safeAscii = String(fname || `saad-yt-${id || 'video'}-${Date.now()}.ts`).replace(/[^a-zA-Z0-9._-]/g, '_');
        const tsName = safeAscii.endsWith('.mp4') ? safeAscii.replace(/\.mp4$/, '.ts') : safeAscii;

        const stream = new ReadableStream({
          async start(controller) {
            for (const sUrl of segUrls) {
              try {
                const sr = await fetchTimeout(sUrl, { headers: { 'User-Agent': target.a } }, 8000);
                if (!sr.ok || !sr.body) continue;
                const reader = sr.body.getReader();
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  controller.enqueue(value);
                }
              } catch {}
            }
            controller.close();
          }
        });

        return new Response(stream, {
          status: 200,
          headers: corsHeaders({
            'Content-Type': 'video/mp2t',
            'Content-Disposition': `attachment; filename="${tsName}"`
          })
        });
      } catch {
        return new Response('HLS download error', { status: 502 });
      }
    }

    // Standard MP4 zero-copy Edge streaming (supports Range seeking & unlimited file size)
    try {
      const headers = { 'User-Agent': target.a };
      if (target.r) headers['Referer'] = target.r;
      const rangeHeader = req.headers.get('range');
      if (rangeHeader && !isDownload) {
        headers['Range'] = rangeHeader;
      }

      const upstream = await fetch(target.u, { headers });
      if (!upstream.ok && upstream.status !== 206) {
        return new Response('Upstream rejected', { status: 502 });
      }

      const respHeaders = corsHeaders({
        'Content-Type': upstream.headers.get('content-type') || 'video/mp4',
        'Accept-Ranges': 'bytes'
      });
      if (upstream.headers.get('content-length')) {
        respHeaders['Content-Length'] = upstream.headers.get('content-length');
      }
      if (upstream.headers.get('content-range')) {
        respHeaders['Content-Range'] = upstream.headers.get('content-range');
      }
      if (isDownload) {
        const safeAscii = String(fname || `saad-yt-${id || 'video'}-${Date.now()}.mp4`).replace(/[^a-zA-Z0-9._-]/g, '_');
        respHeaders['Content-Disposition'] = `attachment; filename="${safeAscii}"`;
      }

      return new Response(upstream.body, {
        status: isDownload ? 200 : upstream.status,
        headers: respHeaders
      });
    } catch {
      return new Response('Stream pipe error', { status: 502 });
    }
  }

  return new Response('Invalid action', { status: 400 });
}
