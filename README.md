# GPTWORLD MONITOR NEKO 3.0

Telegram-бот + Mini App для мониторинга сети GPTWORLD. Бот и веб-панель запускаются как отдельный сервис Render и **не зависят от того, включены ли Minecraft-серверы**.

## Что нового в 3.1 NEKO KAWAII

- Полностью новый NEKO Pro интерфейс: тёмная панель, фиолетово-розовые акценты, боковая навигация, адаптация под Telegram Mobile.
- Анимированный NEKO-маскот и отдельный статус самого мониторинга.
- Обзор сети: количество онлайн-серверов, игроков, средний TPS, TCP ping и uptime процесса Render.
- Карточки серверов показывают ONLINE/OFFLINE, игроков, TPS, ping и время последнего heartbeat плагина.
- Если игровой сервер выключен, Mini App остаётся доступен. TPS/RAM/CPU/игроки без свежей телеметрии показываются как «—», а не как нули или выдуманные значения.
- Независимая TCP-проверка каждого адреса/порта выполняется ботом каждые 10 секунд. Последняя связь плагина показывается отдельно от TCP-доступности.
- Аналитика TPS, рекомендации NEKO, события, консоль, поток логов, say и управление сервером сохранены.
- `/stats [сервер]` показывает включённость, онлайн, TPS, MSPT, TCP ping, средний пинг игроков, RAM и CPU.
- Новый раздел Mini App «Игроки и события»: список игроков, их текущий сервер и ping, история входов/выходов/переходов.
- События перемещений определяются по данным Velocity и сохраняются в `player-events.json` (на Render без Persistent Disk файл может сбрасываться при пересоздании экземпляра).
- Участники группы могут смотреть статистику, серверы, аналитику и историю игроков. Управление, консоль и подробные логи доступны только ID из `ADMIN_IDS`; API повторно проверяет права на сервере.
- `/health` возвращает JSON с uptime и временем проверки; подходит для Render Health Check.

## Важное про 24/7 на Render

В `render.yaml` выставлен `plan: starter`, чтобы сервис не засыпал как бесплатный инстанс. **Для реальной круглосуточной работы на Render нужен платный always-on instance.** Если вручную выбрать Free, Render может останавливать сервис после периода без входящего трафика — тогда гарантировать 24/7 нельзя. Никакой код не может отменить ограничения тарифа или внешние сбои Render.

## Развёртывание на Render

1. Распакуй архив и загрузи **содержимое папки `bot`** в отдельный GitHub-репозиторий (или используй BOT ZIP, где файлы уже лежат в корне).
2. В Render выбери **New → Blueprint** и подключи репозиторий с `render.yaml`. Выбери платный Starter instance для работы без сна.
3. Добавь Environment Variables:
   - `BOT_TOKEN` — токен Telegram-бота от @BotFather.
   - `ADMIN_IDS` — Telegram ID владельца. Чтобы управлять мог только ты, укажи здесь только свой ID и убери остальные.
   - `INGEST_KEY` — длинный секретный ключ, совпадающий с `LINK_KEY` в конфигурации плагинов.
   - `GROUP_ID` — ID группы Telegram с включёнными темами (необязательно, если используешь только личку).
   - `PANEL_URL` и `PANEL_API_KEY` — необязательно, для управления запуском через панель.
   - `WEBHOOK_SECRET` создаётся Blueprint автоматически.
4. После деплоя открой URL Render: `/health` должен вернуть `ok: true`.
5. В @BotFather настрой Menu Button → URL и укажи URL сервиса Render. Mini App открывается из личного чата с ботом.
6. В Telegram напиши `/start`. Для работы с группой включи темы, добавь бота администратором и настрой `/bind network`, `/bind velocity`, `/bind anarchy`, `/bind anarchy1`, `/bind hub`, `/bind survival`.

## Как бот определяет состояние сервера

- **ONLINE** — плагин недавно присылал heartbeat ИЛИ TCP-порт доступен.
- **OFFLINE** — нет свежего heartbeat и TCP-подключение к игровому порту не удалось.
- **Последний heartbeat** — время последней телеметрии от Minecraft-плагина. Оно не равно времени последней TCP-проверки.
- Если сервер выключен, мониторинг продолжает работать на Render и повторяет TCP-проверки. Данные TPS, RAM, CPU и список игроков становятся недоступны до следующего запуска и heartbeat.
- TCP ping — это время установления TCP-соединения с портом, а не игровой ping конкретного игрока.

## Команды

- `/start`, `/help`
- `/bind [server|network]`, `/unbind`, `/binds`, `/chatid`
- `/stats [сервер]`, `/status`, `/server`, `/players`, `/ping`
- Только владелец: `/say [server|all] текст`, `/cmd [server] команда`, `/console [server]`, `/events [server]`
- Только владелец: `/restart`, `/start_server`, `/stop_server`, `/events [server]`, `/bind`, `/unbind`, `/phrases`
- Для всех: `/network`, `/history [server]`, `/recommend [server]`, `/uptime [server]`
- `/phrases`, `/phrases on`, `/phrases off`, `/phrases random`, `/phrases list`

## Структура

- `index.js` — Telegram bot, API, TCP мониторинг и обработка телеметрии.
- `public/index.html` — Mini App GPTWORLD MONITOR NEKO 3.0.
- `servers.json` — адреса и порты игровых серверов.
- `gptworldmonitor_anime_phrases_2250(1).json` — 2 250 NEKO-фраз, 15 категорий по 150 фраз.
- `render.yaml` — Render Blueprint.

## Ограничения

- TPS/RAM/CPU и player list доступны только когда Minecraft-плагин отправляет телеметрию.
- Команды из очереди дойдут до игрового сервера, когда Velocity-плагин снова отправит heartbeat.
- История TPS, логи, uptime и некоторые настройки хранятся в памяти/файлах текущего экземпляра. При пересоздании или перезапуске инстанса история в памяти сбрасывается. Для постоянной истории нужна отдельная БД или persistent disk.
- Проверка синтаксиса не заменяет реальный деплой: после публикации проверь Telegram webhook, переменные окружения и heartbeat от Velocity.



## Исправление главной страницы Mini App

Корневой адрес сервиса (`/`) явно отдаёт `public/index.html`. После обновления репозитория Render должен автоматически выполнить новый deploy. Проверка: откройте `https://ВАШ-СЕРВИС.onrender.com/`; `/health` отдельно возвращает JSON состояния.


## NEKO 3.3 — Themes & usability update

The Mini App now includes a local appearance/settings page with eight themes: Pink, Gold, White, Dark, Black, Lavender, Ocean, and Mint. The selected theme is saved in the browser on the current device. Local preferences also include refresh interval (5/10/20/30 seconds or disabled), compact cards, and reduced motion.

The Servers page includes text search, status/plugin filters, and CSV export of currently loaded server metrics. These are client-side presentation features and do not grant additional permissions. Administrative actions remain subject to the existing server-side authorization checks.

To install this update, replace `public/index.html` from this archive in the existing repository. No new environment variables are required.
