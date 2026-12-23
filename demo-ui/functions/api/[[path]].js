// Cloudflare Pages same-origin proxy. Judges stay on ajoshield.pages.dev;
// the EC2 bot API hostname is used only server-side here.
const UPSTREAM = 'https://ajoshield-api.duckdns.org';

export async function onRequest(context) {
  const incoming = new URL(context.request.url);
  const target = new URL(incoming.pathname + incoming.search, UPSTREAM);
  const headers = new Headers(context.request.headers);
  headers.delete('host');
  headers.delete('cf-connecting-ip');
  headers.delete('cf-ipcountry');
  headers.delete('cf-ray');
  headers.delete('cf-visitor');
  headers.set('x-forwarded-host', incoming.host);
  headers.set('x-forwarded-proto', 'https');

  const init = {
    method: context.request.method,
    headers,
    redirect: 'manual',
  };
  if (!['GET', 'HEAD'].includes(context.request.method)) {
    init.body = context.request.body;
    init.duplex = 'half';
  }

  try {
    let upstream;
    for (let i=0;i<3;i++){ try{ upstream=await fetch(target,init); break; }catch(e){ if(i===2) throw e; await new Promise(r=>setTimeout(r,1000)); } }
    const responseHeaders = new Headers(upstream.headers);
    responseHeaders.delete('access-control-allow-origin');
    responseHeaders.delete('access-control-allow-credentials');
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  } catch {
    return Response.json(
      { ok: false, error: 'Bot API unavailable' },
      { status: 502, headers: { 'cache-control': 'no-store' } },
    );
  }
}
