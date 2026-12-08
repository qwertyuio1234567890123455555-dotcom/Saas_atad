export default async function handler(req, res) {
  const { url: target } = req.query;

  if (!target) {
    return res.status(400).send('Missing url parameter');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(target);
  } catch {
    return res.status(400).send('Invalid URL');
  }

  try {
    const response = await fetch(target, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8'
      },
      redirect: 'follow'
    });

    const finalUrl = response.url || target;
    const finalParsed = new URL(finalUrl);
    const origin = finalParsed.origin;
    const contentType = response.headers.get('content-type') || 'text/html';

    res.setHeader('Access-Control-Allow-Origin', '*');

    if (contentType.includes('text/html')) {
      let html = await response.text();

      // إزالة وسوم CSP أو X-Frame-Options المضمنة في HTML
      html = html.replace(/<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*>/gi, '');

      // إعادة كتابة الروابط المطلقة والنسبية للصور والأنماط والروابط
      const proxyPrefix = '/api/browse?url=';

      html = html.replace(/(href|src|action)=["']([^"']+)["']/gi, (match, attr, link) => {
        const trimmed = link.trim();
        if (
          trimmed.startsWith('data:') ||
          trimmed.startsWith('javascript:') ||
          trimmed.startsWith('#') ||
          trimmed.startsWith('/api/browse')
        ) {
          return match;
        }
        try {
          const resolved = new URL(trimmed, finalUrl).href;
          return `${attr}="${proxyPrefix}${encodeURIComponent(resolved)}"`;
        } catch {
          return match;
        }
      });

      // حقن سكريبت لإبلاغ شريط العنوان في الأعلى عند التنقل
      const helperScript = `
        <script>
          try {
            window.parent.postMessage({ type: 'PROXY_NAVIGATE', url: ${JSON.stringify(finalUrl)} }, '*');
          } catch(e) {}
        </script>
      `;
      html = html.replace('</body>', helperScript + '</body>');

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(response.status).send(html);
    } else {
      // تمرير الصور وملفات CSS والخطوط مباشرة
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      const buf = Buffer.from(await response.arrayBuffer());
      return res.status(response.status).send(buf);
    }
  } catch (err) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(502).send(`
      <div style="font-family:sans-serif;direction:rtl;padding:30px;text-align:center;background:#121212;color:#fff;height:100vh;">
        <h2>تعذر تحميل الصفحة</h2>
        <p style="color:#fca5a5;">${err.message}</p>
      </div>
    `);
  }
}
