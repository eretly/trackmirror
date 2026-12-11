export interface ParsedYandexToken {
  token: string;
  expiresInSeconds: number | null;
  cid: string | null;
  sourceFormat: 'url_hash' | 'url_query' | 'raw_token';
}

export interface TokenParseResult {
  ok: true;
  data: ParsedYandexToken;
}

export interface TokenParseError {
  ok: false;
  error: string;
}

/**
 * Extracts a Yandex Music OAuth access_token from either:
 * 1) Full redirect URL: https://music.yandex.ru/#access_token=...&token_type=bearer&expires_in=...&cid=...
 * 2) Query URL: https://music.yandex.ru/?access_token=...
 * 3) Raw token string: y0__... or AQAAA...
 */
export function parseYandexTokenInput(rawInput: string): TokenParseResult | TokenParseError {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: 'Вставьте токен или полную ссылку авторизации Яндекс Музыки.',
    };
  }

  // Case 1: URL containing #access_token= or ?access_token=
  if (trimmed.includes('access_token=')) {
    let paramString = '';
    const hashIndex = trimmed.indexOf('#');
    const queryIndex = trimmed.indexOf('?');
    let sourceFormat: 'url_hash' | 'url_query' = 'url_hash';

    if (hashIndex !== -1 && trimmed.slice(hashIndex + 1).includes('access_token=')) {
      paramString = trimmed.slice(hashIndex + 1);
      sourceFormat = 'url_hash';
    } else if (queryIndex !== -1) {
      paramString = trimmed.slice(queryIndex + 1);
      sourceFormat = 'url_query';
    } else {
      paramString = trimmed;
    }

    const params = new URLSearchParams(paramString);
    const token = params.get('access_token')?.trim() ?? '';
    if (!token || token.length < 12) {
      return {
        ok: false,
        error: 'В ссылке найден параметр access_token, но сам токен пустой или повреждён.',
      };
    }

    const expiresRaw = params.get('expires_in');
    const expiresInSeconds =
      expiresRaw && /^\d+$/.test(expiresRaw) ? Number.parseInt(expiresRaw, 10) : null;
    const cid = params.get('cid')?.trim() || null;

    return {
      ok: true,
      data: {
        token,
        expiresInSeconds,
        cid,
        sourceFormat,
      },
    };
  }

  // Case 2: Raw token (must not contain spaces or look like an unrelated URL)
  if (/^https?:\/\//i.test(trimmed)) {
    return {
      ok: false,
      error:
        'Ссылка не содержит access_token. Скопируйте адресную строку целиком после авторизации (вида https://music.yandex.ru/#access_token=...).',
    };
  }

  if (/\s/.test(trimmed) || trimmed.length < 16) {
    return {
      ok: false,
      error: 'Некорректный формат токена. Проверьте, что строка скопирована полностью без пробелов.',
    };
  }

  return {
    ok: true,
    data: {
      token: trimmed,
      expiresInSeconds: null,
      cid: null,
      sourceFormat: 'raw_token',
    },
  };
}

export function maskToken(token: string): string {
  if (token.length <= 12) return '••••••';
  return `${token.slice(0, 6)}••••••${token.slice(-4)}`;
}
