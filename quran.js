export default async function handler(req, res) {
  const { action = 'surahs', surah = '1', reciter = 'ar.alafasy' } = req.query;

  let targetUrl = '';
  if (action === 'reciters') {
    targetUrl = 'https://api.alquran.cloud/v1/edition?format=audio&type=versebyverse';
  } else if (action === 'surahs') {
    targetUrl = 'https://api.alquran.cloud/v1/surah';
  } else if (action === 'surah') {
    targetUrl = `https://api.alquran.cloud/v1/surah/${encodeURIComponent(surah)}/editions/quran-uthmani,${encodeURIComponent(reciter)}`;
  } else {
    return res.status(400).json({ error: 'Invalid action' });
  }

  try {
    const response = await fetch(targetUrl);
    const data = await response.text();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(response.status).send(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
}
