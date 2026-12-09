export default async function handler(req, res) {
  const { url: target, mode = 'clean' } = req.query;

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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);

    const response = await fetch(target, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13; SM-X200) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8'
      },
      redirect: 'follow',
      signal: controller.signal
    });
    clearTimeout(timer);

    const finalUrl = response.url || target;
    const contentType = response.headers.get('content-type') || 'text/html';

    res.setHeader('Access-Control-Allow-Origin', '*');

    if (contentType.includes('text/html')) {
      let html = await response.text();
      const proxyPrefix = '/api/browse?mode=' + encodeURIComponent(mode) + '&url=';

      // 1. إزالة وسوم التحديث التلقائي و CSP التي تسبب حلقة إعادة التحميل (Reload Loop)
      html = html.replace(/<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*>/gi, '');
      html = html.replace(/<meta[^>]+http-equiv=["']refresh["'][^>]*>/gi, '');

      // 2. في الوضع النظيف (clean): تعطيل سكريبتات الموقع الثقيلة التي تحاول إعادة توجيه الصفحة أو عمل reload لا نهائي
      if (mode === 'clean') {
        html = html.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
      }

      // 3. إعادة كتابة الروابط في href, src, action, poster
      html = html.replace(/(href|src|action|poster)=["']([^"']+)["']/gi, (match, attr, link) => {
        const trimmed = link.trim();
        if (
          trimmed.startsWith('data:') ||
          trimmed.startsWith('javascript:') ||
          trimmed.startsWith('#') ||
          trimmed.startsWith('mailto:') ||
          trimmed.startsWith('tel:') ||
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

      // 4. إعادة كتابة روابط الصور في srcset
      html = html.replace(/srcset=["']([^"']+)["']/gi, (match, srcsetVal) => {
        const rewritten = srcsetVal.split(',').map(part => {
          const pieces = part.trim().split(/\s+/);
          if (!pieces[0]) return part;
          try {
            const resolved = new URL(pieces[0], finalUrl).href;
            pieces[0] = `${proxyPrefix}${encodeURIComponent(resolved)}`;
            return pieces.join(' ');
          } catch {
            return part;
          }
        }).join(', ');
        return `srcset="${rewritten}"`;
      });

      // 5. إعادة كتابة الروابط داخل أنماط CSS المضمنة url(...)
      html = html.replace(/url\((['"]?)([^'")]+)\1\)/gi, (match, quote, link) => {
        const trimmed = link.trim();
        if (trimmed.startsWith('data:') || trimmed.startsWith('/api/browse')) return match;
        try {
          const resolved = new URL(trimmed, finalUrl).href;
          return `url(${quote}${proxyPrefix}${encodeURIComponent(resolved)}${quote})`;
        } catch {
          return match;
        }
      });

      // 6. حقن سكريبت خفيف لمنع reload وتحديث شريط العنوان مرة واحدة فقط
      const guardScript = `
        <script>
          (function() {
            try {
              window.location.reload = function() {};
              if (window.top !== window.self) {
                window.parent.postMessage({ type: 'PROXY_URL_SYNC', url: ${JSON.stringify(finalUrl)} }, '*');
              }
            } catch(e) {}
          })();
        </script>
      `;

      if (html.includes('</body>')) {
        html = html.replace('</body>', guardScript + '</body>');
      } else {
        html += guardScript;
      }

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(response.status).send(html);
    } else if (contentType.includes('text/css')) {
      let css = await response.text();
      const proxyPrefix = '/api/browse?mode=' + encodeURIComponent(mode) + '&url=';
      css = css.replace(/url\((['"]?)([^'")]+)\1\)/gi, (match, quote, link) => {
        const trimmed = link.trim();
        if (trimmed.startsWith('data:') || trimmed.startsWith('/api/browse')) return match;
        try {
          const resolved = new URL(trimmed, finalUrl).href;
          return `url(${quote}${proxyPrefix}${encodeURIComponent(resolved)}${quote})`;
        } catch {
          return match;
        }
      });
      res.setHeader('Content-Type', 'text/css; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.status(response.status).send(css);
    } else {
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
