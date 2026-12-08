export default async function handler(req, res) {
  const { action = 'surahs', surah = '1', reciter = 'aq:ar.minshawi' } = req.query;

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=86400');

  try {
    if (action === 'reciters') {
      const [aqRes, mp3Res] = await Promise.allSettled([
        fetch('https://api.alquran.cloud/v1/edition?format=audio&type=versebyverse'),
        fetch('https://www.mp3quran.net/api/v3/reciters?language=ar')
      ]);

      const combinedReciters = [];

      if (aqRes.status === 'fulfilled' && aqRes.value.ok) {
        const aqData = await aqRes.value.json();
        (aqData.data || []).forEach(r => {
          combinedReciters.push({
            id: 'aq:' + r.identifier,
            name: r.name,
            rewaya: r.language === 'ar' ? 'تلاوة آية بآية' : r.language,
            mode: 'ayah'
          });
        });
      }

      if (mp3Res.status === 'fulfilled' && mp3Res.value.ok) {
        const mp3Data = await mp3Res.value.json();
        (mp3Data.reciters || []).forEach(r => {
          const moshaf = (r.moshaf && r.moshaf[0]) || null;
          if (moshaf && moshaf.server) {
            combinedReciters.push({
              id: 'mp3:' + encodeURIComponent(moshaf.server),
              name: r.name,
              rewaya: moshaf.name || 'حفص عن عاصم',
              mode: 'surah'
            });
          }
        });
      }

      return res.status(200).json({ reciters: combinedReciters });
    }

    if (action === 'surahs') {
      const response = await fetch('https://api.alquran.cloud/v1/surah');
      const data = await response.text();
      return res.status(response.status).send(data);
    }

    if (action === 'surah') {
      const surahNum = parseInt(surah, 10) || 1;

      if (reciter.startsWith('mp3:')) {
        const serverBase = decodeURIComponent(reciter.slice(4));
        const paddedSurah = String(surahNum).padStart(3, '0');
        const fullAudioUrl = serverBase.endsWith('/')
          ? `${serverBase}${paddedSurah}.mp3`
          : `${serverBase}/${paddedSurah}.mp3`;

        const textRes = await fetch(`https://api.alquran.cloud/v1/surah/${surahNum}/quran-uthmani`);
        const textJson = await textRes.json();

        return res.status(200).json({
          textEdition: textJson.data,
          audioEdition: null,
          fullSurahAudio: fullAudioUrl
        });
      } else {
        const aqIdentifier = reciter.startsWith('aq:') ? reciter.slice(3) : reciter;
        const response = await fetch(
          `https://api.alquran.cloud/v1/surah/${surahNum}/editions/quran-uthmani,${encodeURIComponent(aqIdentifier)}`
        );
        const json = await response.json();
        return res.status(200).json({
          textEdition: json.data[0],
          audioEdition: json.data[1],
          fullSurahAudio: null
        });
      }
    }

    return res.status(400).json({ error: 'Invalid action' });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
}
