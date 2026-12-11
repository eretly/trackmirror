# TrackMirror

<img src="docs/banner.svg" alt="TrackMirror" width="100%" />

**Точный перенос лайков из Яндекс Музыки в Spotify, Deezer и Tidal — 1-в-1, с автоматической сверкой, ручным ревью спорных треков и сохранением порядка.**

[![CI](https://github.com/eretly/trackmirror/actions/workflows/ci.yml/badge.svg)](https://github.com/eretly/trackmirror/actions/workflows/ci.yml)
[![Next.js](https://img.shields.io/badge/Next.js-15-black)](https://nextjs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue)](https://www.typescriptlang.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## Зачем это

Обычные переносчики плейлистов берут первый результат поиска. В итоге теряются версии, ремиксы, переиздания, а «Мне нравится» превращается в случайную кашу.

TrackMirror делает иначе:

| | |
|---|---|
| 🎯 **Сверка по 6 сигналам** | название и версия (30), артисты (25), версия/ремикс (до 20), альбом и год (15), длительность (10), визуальная похожесть обложки + бонус за точный ISRC |
| 🖼️ **Сверка обложек** | 16×16-вектор, компенсация яркости/контраста, обрезка 12% выбросов — «Parental Advisory» и «Deluxe»-стикеры не ломают сравнение |
| 🧑‍⚖️ **Авто + ручное ревью** | статусы `exact` / `review` / `missing` / `pending`, очередь ревью, альтернативы, ручное подтверждение, замена кандидата, ссылка «искать вручную» |
| 🔁 **Тот же порядок, а не рандом** | лайки переносятся от старых к новым (`oldest first`), уже стоящие лайки переставляются через relike — список в целевом сервисе выглядит так же, как в Яндекс Музыке |
| 🗄️ **Полный архив** | JSON, CSV, M3U8, резервный userscript для Tidal — ничего не теряется, даже если трек удалён из каталога |
| 🔌 **Без OAuth-приложений** | расширение снимает веб-сессию из уже открытых вкладок; токены хранятся только у вас, в localStorage |
| ⏯️ **Долгие переносы не страшны** | пауза, докачка очереди, повтор упавших, учёт `Retry-After` и троттлинг под лимиты каждого сервиса |

---

## Поддерживаемые сервисы

| Сервис | Поиск и матчинг | Перенос лайков | Примечание |
|---|:---:|:---:|---|
| **Яндекс Музыка** | — | источник | полная библиотека лайков через API, чанками по 250 |
| **Spotify** | ✅ | ✅ | **работает, но медленно**: лимиты Web API, батчи по 2 трека, паузы по `Retry-After`; поиск с фолбэком Pathfinder → REST → embed |
| **Deezer** | ✅ | ✅ | публичный поиск + gateway с `arl`-сессией, защита от `QUOTA_ERROR` и `DATA_EXISTS` |
| **Tidal** | ✅ | ✅ | прямой перенос + запасной вариант: сгенерированный userscript для вставки в консоль |
| **Apple Music** | ✅ (iTunes) | экспорт | прямого переноса нет: CSV / M3U8 / ссылки на треки |

> Apple Music намеренно оставлен экспортом: у сервиса нет удобного публичного API для лайков из веба.

---

## Как это работает

```
Яндекс Музыка
   │  GET /users/{uid}/likes/tracks  +  батч-метаданные по 250
   ▼
Инвентарь лайков  (index, ISRC, версия, альбом, обложка, доступность)
   │  поиск кандидатов: Spotify · Deezer · iTunes · MusicBrainz · Odesli
   ▼
Скоринг  ──►  exact  (можно лить сразу)
   │      └─►  review (глазами: альтернативы, обложка, версия)
   ▼
Очередь переноса: oldest-first → relike → пауза/ретрай → докачка
   ▼
Целевой сервис + архив (JSON/CSV/M3U8)
```

Матчер не доверяет одному источнику: если Spotify в кулдауне, кандидаты добираются из Deezer/iTunes, а ISRC используется как отдельный бонус к скору.

---

## Быстрый старт

**Требования:** Node.js 20+ (рекомендуется 22), npm.

```bash
npm install
npm run dev
```

Откройте [http://localhost:3000](http://localhost:3000).

Без токенов можно посмотреть интерфейс в демо-режиме: кнопка «Демо» или `http://localhost:3000/?autostart=1`.

### 1. Подключите Яндекс Музыку

Вставьте OAuth-токен или полную ссылку вида
`https://music.yandex.ru/#access_token=...` — панель принимает и URL, и «голый» токен.
Приложение само подтянет профиль и все лайки.

### 2. Подключите целевой сервис

Два способа:

- **Автоматически (рекомендуется).** Скачайте расширение из интерфейса или возьмите папку [`public/trackmirror-extension`](public/trackmirror-extension):
  1. `chrome://extensions` → включите **Developer mode**
  2. **Load unpacked** → выберите папку `public/trackmirror-extension`
  3. Откройте вкладку сервиса и войдите в аккаунт — расширение передаст сессию на все вкладки TrackMirror
- **Вручную.** Вставьте Bearer-токен (Spotify/Tidal) или cookie `arl` (Deezer) в панель подключения.

### 3. Матчинг и ревью

Нажмите «Сматчить» — треки разложатся на `exact` / `review` / `missing`.
Спорные откройте в инспекторе: там альтернативы, оценка по каждому сигналу, обложки и ручной выбор.

### 4. Перенос

Вкладка «Перенос»: включите `oldest first` и `relike`, запустите. Прогресс можно поставить на паузу и продолжить — очередь сохраняется.

### 5. Архив

Вкладка «Экспорт»: JSON, CSV, M3U8, а для Tidal — готовый userscript.

---

## Добавить новый сервис

Интерфейс уже готов — новый сервис подключается адаптером, без переписывания UI. Точки расширения:

1. **Тип** — [`lib/types.ts`](lib/types.ts): добавьте id в `TargetService`.
2. **Сессия** — [`app/api/target/session/route.ts`](app/api/target/session/route.ts): валидация токена и профиль аккаунта.
3. **Перенос** — [`app/api/target/transfer/route.ts`](app/api/target/transfer/route.ts): add/remove favorite, батчи, лимиты, ретраи.
4. **Поиск** — [`app/api/match/route.ts`](app/api/match/route.ts) + модуль провайдера по образцу [`lib/spotify-search.ts`](lib/spotify-search.ts).
5. **UI** — `SERVICE_LABEL` в [`app/page.tsx`](app/page.tsx), метаданные в [`components/TargetConnectPanel.tsx`](components/TargetConnectPanel.tsx), лимиты и ссылки в [`components/TargetTransferPanel.tsx`](components/TargetTransferPanel.tsx), флаги в [`lib/workflow-helpers.ts`](lib/workflow-helpers.ts).

Больше ничего трогать не нужно: матчер, ревью, очередь и экспорт работают с любым сервисом через общий `CandidateTrack`/`PlatformLinks`.

---

## Разработка

```bash
npm run dev      # dev-сервер
npm run lint     # eslint
npm test         # 32 unit-теста (node:test + tsx)
npm run build    # production-сборка (standalone)
npm start        # запуск собранного приложения
```

Docker:

```bash
docker build -t trackmirror .
docker run --rm -p 3000:3000 trackmirror
```

Структура:

```
app/                 Next.js App Router + API routes
  api/yandex/        импорт лайков и метаданных
  api/match/         поиск кандидатов и скоринг
  api/target/        сессии, перенос, очистка лайков
  api/extension/     сборка zip с расширением
components/          UI: таблица, инспектор, панели переноса и экспорта
lib/                 матчер, обложки, провайдеры, экспорт, типы
public/trackmirror-extension/  Chrome MV3-расширение
```

---

## Честные ограничения

- **Spotify медленный.** Это не баг интерфейса: Web API режет батчи и отвечает `429`. Перенос идёт по 2 трека с паузами; на больших библиотеках это долго. Deezer и Tidal заметно быстрее.
- **Только свой аккаунт.** TrackMirror — self-hosted инструмент, а не SaaS. Токены не отправляются третьим лицам, но запросы идут из вашего процесса к API сервисов.
- **Нет серверной БД.** Состояние библиотеки, матчей и сессий живёт в браузере (localStorage); сервер только проксирует запросы.
- **Версии и удалённые треки.** Если трека нет в каталоге целевого сервиса, он честно попадает в `missing` — с ссылкой на ручной поиск.
- **Не аффилировано** с Яндексом, Spotify, Deezer, Tidal и Apple. Используйте на своих аккаунтах и с уважением к их условиям.

---

## Лицензия

[MIT](LICENSE) © 2026 ERETLY
