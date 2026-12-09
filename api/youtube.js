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

function buildWrappedUrl(targetUrl) {
  return `/api/wrap?key=${encodeURIComponent(WRAPPER_KEY)}&url=${encodeURIComponent(targetUrl)}`;
}

// استخراج رقم فيديو يوتيوب سواء كتبت الرابط كامل أو الرقم بس
function extractYouTubeId(input) {
  const clean = (input || '').trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(clean)) return clean;
  const match = clean.match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([a-zA-Z0-9_-]{11})/);
  return match ? match[1] : null;
}

// 1. البحث في يوتيوب مباشرة عبر صفحة البحث الخفيفة
async function searchYouTube(query) {
  const res = await fetch(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
    {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'ar,en;q=0.9'
      }
    }
  );
  const html = await res.text();
  const dataMatch = html.match(/var ytInitialData = ({.+?});<\/script>/);
  if (!dataMatch) return [];

  const json = JSON.parse(dataMatch[1]);
  const contents =
    json?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];

  const results = [];
  for (const section of contents) {
    const items = section?.itemSectionRenderer?.contents || [];
    for (const item of items) {
      const v = item.videoRenderer;
      if (!v || !v.videoId) continue;
      const title = v.title?.runs?.map((r) => r.text).join('') || 'فيديو يوتيوب';
      const channel = v.ownerText?.runs?.map((r) => r.text).join('') || 'يوتيوب';
      const duration = v.lengthText?.simpleText || '';
      results.push({
        id: v.videoId,
        platform: 'youtube',
        title,
        channel,
        duration
      });
      if (results.length >= 12) break;
    }
    if (results.length >= 12) break;
  }
  return results;
}

// 2. جلب رابط تشغيل/تحميل MP4 360p من يوتيوب عبر خوادم Cobalt و Piped
async function resolveYouTubeStream(videoId) {
  const ytUrl = `https://www.youtube.com/watch?v=${videoId}`;

  // المحاولة الأولى: خوادم Cobalt
  for (const host of COBALT_INSTANCES) {
    try {
      const r = await fetch(`${host}/`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          url: ytUrl,
          videoQuality: '360',
          downloadMode: 'auto'
        })
      });
      if (!r.ok) continue;
      const data = await r.json();
      if (data.url) {
        return {
          streamUrl: data.url,
          wrappedUrl: buildWrappedUrl(data.url),
          source: 'cobalt'
        };
      }
    } catch {}
  }

  // المحاولة الثانية: خوادم Piped API
  for (const host of PIPED_INSTANCES) {
    try {
      const r = await fetch(`${host}/streams/${videoId}`);
      if (!r.ok) continue;
      const data = await r.json();
      const streams = data.videoStreams || [];
      // البحث عن جودة 360p مدمجة بالصوت (videoOnly === false)
      const combined =
        streams.find((s) => !s.videoOnly && s.quality === '360p') ||
        streams.find((s) => !s.videoOnly);
      if (combined && combined.url) {
        return {
          streamUrl: combined.url,
          wrappedUrl: buildWrappedUrl(combined.url),
          source: 'piped'
        };
      }
    } catch {}
  }

  return null;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const { q, url, videoId } = req.query;

  // حالة 1: طلب تشغيل أو تحميل فيديو يوتيوب معين
  if (videoId) {
    const cleanId = extractYouTubeId(videoId) || videoId;
    const resolved = await resolveYouTubeStream(cleanId);
    if (!resolved) {
      return res.status(502).json({
        error: 'خوادم يوتيوب الوسيطة مشغولة حالياً، جرب فيديو تاني أو ابحث في بديل Dailymotion.'
      });
    }
    return res.status(200).json(resolved);
  }

  // حالة 2: تغليف رابط مباشر (قرآن أو ملفات)
  if (url) {
    return res.status(200).json({
      wrappedUrl: buildWrappedUrl(url)
    });
  }

  // حالة 3: البحث (لو المستخدم حط رابط يوتيوب مباشرة في خانة البحث)
  const query = (q || '').trim();
  if (!query) return res.status(200).json({ videos: [] });

  const directId = extractYouTubeId(query);
  if (directId) {
    return res.status(200).json({
      query,
      videos: [
        {
          id: directId,
          platform: 'youtube',
          title: 'فيديو يوتيوب مباشر (' + directId + ')',
          channel: 'رابط مباشر',
          duration: ''
        }
      ]
    });
  }

  try {
    const ytVideos = await searchYouTube(query);
    if (ytVideos.length > 0) {
      return res.status(200).json({ query, count: ytVideos.length, videos: ytVideos });
    }
  } catch {}

  // لو بحث يوتيوب اتعطل لأي سبب، يرجع نتايج Dailymotion تلقائياً
  try {
    const dmRes = await fetch(
      `https://api.dailymotion.com/videos?search=${encodeURIComponent(query)}&fields=id,title,duration,channel&limit=10`
    );
    const dmData = await dmRes.json();
    const dmVideos = (dmData.list || []).map((item) => ({
      id: item.id,
      platform: 'dailymotion',
      title: item.title,
      duration: Math.floor((item.duration || 0) / 60) + ' دقيقة',
      channel: 'Dailymotion'
    }));
    return res.status(200).json({ query, count: dmVideos.length, videos: dmVideos });
  } catch (err) {
    return res.status(500).json({ error: 'فشل البحث', details: err.message });
  }
}
