import { NextRequest, NextResponse } from 'next/server';

const ALLOWED_LINK_HOSTS = new Set([
  'www.deezer.com',
  'deezer.com',
  'music.apple.com',
  'open.spotify.com',
  'listen.tidal.com',
  'tidal.com',
]);

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const rawUrl = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!rawUrl) {
      return NextResponse.json({ error: 'Missing url' }, { status: 400 });
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return NextResponse.json({ error: 'Invalid URL' }, { status: 400 });
    }

    if (parsed.protocol !== 'https:' || !ALLOWED_LINK_HOSTS.has(parsed.hostname)) {
      return NextResponse.json({ error: 'Unsupported platform URL' }, { status: 400 });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(
      `https://api.song.link/v1-alpha.1/links?url=${encodeURIComponent(parsed.toString())}`,
      { signal: controller.signal, cache: 'no-store' }
    ).finally(() => clearTimeout(timer));

    if (!res.ok) {
      return NextResponse.json(
        { error: `Odesli returned ${res.status}` },
        { status: res.status === 429 ? 429 : 502 }
      );
    }

    const data = await res.json();
    const links = data?.linksByPlatform || {};
    const tidalUrl: string | undefined = links.tidal?.url;
    const tidalIdMatch = tidalUrl?.match(/\/track\/(\d+)/);

    return NextResponse.json({
      tidalUrl,
      tidalId: tidalIdMatch?.[1],
      spotifyUrl: links.spotify?.url,
      appleMusicUrl: links.appleMusic?.url,
      deezerUrl: links.deezer?.url,
      youtubeMusicUrl: links.youtubeMusic?.url,
      songLinkUrl: data?.pageUrl,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Odesli lookup failed';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
