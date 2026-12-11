import { NextRequest, NextResponse } from 'next/server';

const ALLOWED_COVER_HOSTS = new Set([
  'avatars.yandex.net',
  'avatars.mds.yandex.net',
  'music-avatars.music.yandex.net',
  'is1-ssl.mzstatic.com',
  'is2-ssl.mzstatic.com',
  'is3-ssl.mzstatic.com',
  'is4-ssl.mzstatic.com',
  'is5-ssl.mzstatic.com',
  'e-cdns-images.dzcdn.net',
  'cdn-images.dzcdn.net',
  'resources.tidal.com',
  'coverartarchive.org',
  'i.scdn.co',
  'mosaic.scdn.co',
  'image-cdn-ak.spotifycdn.com',
  'image-cdn-fa.spotifycdn.com',
]);

export async function GET(req: NextRequest) {
  const rawUrl = req.nextUrl.searchParams.get('url');
  if (!rawUrl) {
    return NextResponse.json({ error: 'Missing url parameter' }, { status: 400 });
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return NextResponse.json({ error: 'Invalid URL' }, { status: 400 });
  }

  if (parsed.protocol !== 'https:' || !ALLOWED_COVER_HOSTS.has(parsed.hostname)) {
    return NextResponse.json(
      { error: `Host not permitted for cover proxy: ${parsed.hostname}` },
      { status: 403 }
    );
  }

  try {
    const upstream = await fetch(parsed.toString(), {
      headers: { Accept: 'image/*' },
      cache: 'force-cache',
    });

    if (!upstream.ok) {
      return NextResponse.json({ error: 'Upstream cover unavailable' }, { status: 404 });
    }

    const contentType = upstream.headers.get('content-type') || 'image/jpeg';
    if (!contentType.startsWith('image/')) {
      return NextResponse.json({ error: 'Upstream response is not an image' }, { status: 415 });
    }

    const arrayBuffer = await upstream.arrayBuffer();
    return new NextResponse(arrayBuffer, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=86400, immutable',
      },
    });
  } catch {
    return NextResponse.json({ error: 'Failed to load cover image' }, { status: 502 });
  }
}
