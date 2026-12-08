export default async function handler(req, res) {
  const { type = 'photo', q = 'nature', lang = 'en', per_page = '30', page = '1' } = req.query;

  const API_KEY = '59055179-df9cc055bf15479f79112a1bc';
  const baseUrl = type === 'video'
    ? 'https://pixabay.com/api/videos/'
    : 'https://pixabay.com/api/';
  const mediaParam = type === 'video' ? 'video_type=film' : 'image_type=photo';

  const targetUrl = `${baseUrl}?key=${API_KEY}&q=${encodeURIComponent(q)}&lang=${lang}&${mediaParam}&safesearch=true&per_page=${per_page}&page=${page}`;

  try {
    const response = await fetch(targetUrl);
    const data = await response.text();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.status(response.status).send(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}
