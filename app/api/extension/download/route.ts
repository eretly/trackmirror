import { NextResponse } from 'next/server';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { buildZipArchive, ZipFileEntry } from '@/lib/zip-builder';

export async function GET() {
  try {
    const extDir = path.join(process.cwd(), 'public', 'trackmirror-extension');
    const fileNames = (await readdir(extDir)).sort();
    const entries: ZipFileEntry[] = [];

    for (const fileName of fileNames) {
      if (fileName.startsWith('.')) continue;
      const fullPath = path.join(extDir, fileName);
      const info = await stat(fullPath);
      if (!info.isFile()) continue;
      const buf = await readFile(fullPath);
      entries.push({
        name: fileName,
        data: new Uint8Array(buf),
      });
    }

    if (entries.length === 0) {
      return NextResponse.json(
        { error: 'Файлы расширения не найдены на сервере.' },
        { status: 404 }
      );
    }

    const zipBytes = buildZipArchive(entries);
    return new NextResponse(Buffer.from(zipBytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="trackmirror-extension.zip"',
        'Cache-Control': 'no-store',
      },
    });
  } catch {
    return NextResponse.json(
      { error: 'Не удалось собрать архив расширения.' },
      { status: 500 }
    );
  }
}
