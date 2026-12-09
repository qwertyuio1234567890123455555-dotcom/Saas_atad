export default async function handler(req, res) {
  let { url: target } = req.query;

  if (!target) {
    return res.status(400).send('Missing url parameter');
  }

  // Convert standard DuckDuckGo to its ultra-fast HTML-only version so search works 100%
  if (target.includes('duckduckgo.com') && !target.includes('html.duckduckgo.com')) {
    const u = new URL(target);
    const q = u.searchParams.get('q') || '';
    target = q
      ? `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`
      : 'https://html.duckduckgo.com/html/';
  }

  // Append extra query parameters (e.g., from GET forms submitted inside the proxy)
  const extraParams = new URLSearchParams();
  for (const [k, v] of Object.entries(req.query)) {
    if (k !== 'url' && k !== 'mode') {
      extraParams.append(k, v);
    }
  }
  if (extraParams.toString()) {
    const sep = target.includes('?') ? '&' : '?';
    target = `${target}${sep}${extraParams.toString()}`;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(target);
  } catch {
    return res.status(400).send('Invalid URL');
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);

    const isSocial =
      parsedUrl.hostname.includes('facebook.com') ||
      parsedUrl.hostname.includes('instagram.com') ||
      parsedUrl.hostname.includes('tiktok.com');

    const fetchOptions = {
      method: req.method === 'POST' ? 'POST' : 'GET',
      headers: {
        'User-Agent': isSocial
          ? 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36'
          : 'Mozilla/5.0 (Linux; Android 13; SM-X200) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none'
      },
      redirect: 'follow',
      signal: controller.signal
    };

    if (req.method === 'POST' && req.body) {
      fetchOptions.headers['Content-Type'] = 'application/x-www-form-urlencoded';
      fetchOptions.body = typeof req.body === 'string'
        ? req.body
        : new URLSearchParams(req.body).toString();
    }

    const response = await fetch(target, fetchOptions);
    clearTimeout(timer);

    const finalUrl = response.url || target;
    const contentType = response.headers.get('content-type') || 'text/html';

    res.setHeader('Access-Control-Allow-Origin', '*');

    if (contentType.includes('text/html')) {
      let html = await response.text();
      const proxyPrefix = '/api/browse?url=';

      // Strip CSP, refresh meta tags, and heavy scripts that trigger infinite reload loops
      html = html.replace(/<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*>/gi, '');
      html = html.replace(/<meta[^>]+http-equiv=["']refresh["'][^>]*>/gi, '');
      html = html.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');

      // Rewrite href, src, poster attributes
      html = html.replace(/(href|src|poster)=["']([^"']+)["']/gi, (match, attr, link) => {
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

      // Rewrite <form action="..."> so search bars (like DuckDuckGo) work inside proxy
      html = html.replace(/<form\b([^>]*)>/gi, (match, attrs) => {
        let actionUrl = finalUrl;
        const actionMatch = attrs.match(/action=["']([^"']*)["']/i);
        if (actionMatch && actionMatch[1]) {
          try {
            actionUrl = new URL(actionMatch[1], finalUrl).href;
          } catch {}
        }
        const cleanAttrs = attrs
          .replace(/action=["'][^"']*["']/gi, '')
          .replace(/method=["'][^"']*["']/gi, '');
        return `<form method="GET" action="/api/browse" ${cleanAttrs}><input type="hidden" name="url" value="${actionUrl}" />`;
      });

      // Rewrite srcset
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

      // Rewrite inline CSS url(...)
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

      const guardScript = `
        <script>
          (function() {
            try {
              if (window.top !== window.self) {
                window.parent.postMessage({ type: 'PROXY_URL_SYNC', url: ${JSON.stringify(finalUrl)} }, '*');
              }
            } catch(e) {}
          })();
        </script>
      `;

      html = html.includes('</body>') ? html.replace('</body>', guardScript + '</body>') : html + guardScript;

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(response.status).send(html);
    } else if (contentType.includes('text/css')) {
      let css = await response.text();
      const proxyPrefix = '/api/browse?url=';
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
      <div style="font-family:sans-serif;direction:rtl;padding:30px;text-align:center;background:#0f172a;color:#fff;height:100vh;">
        <h2>تعذر فتح الموقع مباشرة</h2>
        <p style="color:#94a3b8;margin-top:8px;">${err.message}</p>
      </div>
    `);
  }
}
