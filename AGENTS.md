# Hmelburg — схема зала и бронирования (PWA)

Одностраничное веб-приложение: `index.html` — весь интерфейс и логика (HTML + CSS + JS в одном файле), плюс файлы PWA:
`manifest.webmanifest`, `sw.js`, иконки `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png`.
Интерфейс на русском.

## Что уже есть
- Схема зала: 50 столов, свободное позиционирование в % координатах на дизайн-холсте 1239×861 (`DEFAULT_PLAN` — эталон, `PLAN` — рабочая копия, `PLAN_W`, `PLAN_H`, `ZONE_LABELS`).
  Зоны: «Зал «Аригато»», «Зал № 1», «Зал № 2», перегородка (285,80,150×358), «Сцена» (573,570,395×218).
  Вместимость — `CAPS` (стол 123 есть только в `CAPS`/выпадающем списке, на схеме его нет).
  Столы выровнены в сетку; стол 110 стоит отдельно — под 109, слева от 120.
- Даты: панель выбора даты (+/− день, «Сегодня») на схеме и во вкладке «Официанты» (синхронизированы через `selectedDate`), поле даты в форме брони.
  Статусы столов и броней привязаны к дате (`tStatusFor(num, dateStr)`).
- Масштаб схемы: панель внизу справа — `+`, процент (тап = сброс к 100%), `−`; шаг 25%, диапазон 50%–250% (`ZOOM_MIN=0.5`, `ZOOM_MAX=2.5`, `ZOOM_STEP=0.25`).
  `applyPlanZoom()` задаёт `.plan` ширину в % (`zoom*100%`), `min-width: 980px*zoom`, `max-width: 1400px*zoom`.
- Брони: `localStorage` `table_bookings_v1` (активные), `table_expired_v1` (архив/слетевшие). Поля брони: `id, table, name, phone, people, time, deposit, date, seated, archived, createdAt, notified120?, notified30?`.
- «Гости сели без брони»: `table_walkins_v1` — `{id, table, date, seatedAt}`; кнопка «Гости сели без брони» ↔ «✓ Гости ушли» (`.btn-leave`), стол получает класс `seated` (красный).
- Свайп влево по карточке брони (вкладка «Брони») открывает кнопку «Отменить»; отмена быстрая, с тостом «Вернуть» (6 сек). Реализация: `.swipe-wrap` + `attachSwipe(card)` (Pointer Events), `quickCancelBooking(id)`, `showToast()`.
- Режим «Расставить столы» (кнопка над схемой): перетаскивание столов мышью/пальцем (`attachTableBehavior`, `snapTable`), тумблер «Выравнивание» (примагничивание к краям/центрам соседних столов + сетка 10 ед., направляющие `.align-guide`), «Сбросить схему».
  Позиции сохраняются в `table_plan_v1` (только изменённые относительно `DEFAULT_PLAN`), `loadPlanLayout/savePlanLayout/resetPlanLayout`.
- Официанты: список в `table_waiters_v1` (`{id, name}`), назначения на стол+дату в `table_waiter_assigns_v1` (`{id, table, date, waiterId, createdAt, completedAt}`).
  Вкладка «Официанты»: добавление/переименование/удаление, у каждого — «Активные: …» и «Завершенные: …» (клик по номеру открывает стол). Назначение — в деталях стола (чипы `setWaiterFromDetail`). Буква официанта показывается на столе (`.waiter-ind`).
  Завершение назначения: при «Гости ушли» (`completeAssign`), при архивации брони, для прошедших дат (`isAssignCompleted`).
- «🔁 Пересадить за другой стол» в деталях занятого стола: переводит на вкладку «Схема зала» в режим пересадки (`moveState={from,day}`, `startMoveMode`/`openMoveTable`). Над схемой появляется баннер `#move-banner` с кнопкой «Отмена», исходный стол помечен `.move-source`, свободные столы подсвечены `.move-target` (пульсация), занятые приглушены `.move-blocked`. Тап по свободному столу (`handleMoveTap`) сразу пересаживает (`doMoveTableTo`: активные брони + посадка без брони + официант через `transferWaiter`), показывает тост и остаётся на схеме; тап по занятому/исходному — тост-подсказка. Режим сбрасывается при смене вкладки/даты, входе в редактирование схемы, кнопке «Отмена» или выборе стола. При смене стола/даты в форме брони официант тоже переносится, если старый стол освободился.
- Телефон гостя: поле в форме (`inp-phone`), в деталях — строка «Телефон», кнопки «📞 Позвонить» (`tel:`) и «WhatsApp» (`https://wa.me/<нормализованный номер>?text=...`). Нормализация — `phoneDigits()` (8… → 7…, 10 цифр → +7).
- Тёмная/светлая тема: `html[data-theme]`, переменные CSS в `:root` и `html[data-theme="light"]`, переключатель `#btn-theme` (☀️/🌙), выбор в `table_theme_v1` (по умолчанию dark).
- PWA: manifest (standalone, иконки any + maskable), `sw.js` (network-first с кешем `hmelburg-tables-v1`, fallback офлайн, `notificationclick`, заготовка `push`), регистрация SW в `registerSW()` (только https/localhost).
  Кнопка установки `#btn-install` (появляется при `beforeinstallprompt` или на iOS — подсказка «Поделиться → На экран «Домой»»).
- Уведомления о бронях за 2 часа и за 30 минут: колокольчик `#btn-notify` (`toggleNotifications`), флаг в `table_notify_v1`, проверка `checkNotifications()` каждые 15 сек и при возврате на вкладку; флаги `notified120/notified30` в брони (сбрасываются при смене даты/времени), отправка `sendNotification` через `registration.showNotification` (fallback `new Notification`).
  Ограничение: без сервера (Web Push) уведомления приходят, только пока приложение открыто/запущено в фоне.

## Ключевые функции JS
`esc`, `phoneDigits/phoneHref/waHref`, `getWalkin/walkinSit/walkinLeave/cleanupWalkins`, `getAssign/isAssignCompleted/completeAssign/setWaiter/transferWaiter/renderWaiters/addWaiter/renameWaiter/removeWaiter`,
`bStatus`, `tStatusFor`, `renderMap`, `setEditMode/snapTable/attachTableBehavior`, `applyPlanZoom/setZoom/keepCenterOnResize`, `renderBookings/renderExpired`, `attachSwipe/closeOpenSwipe`, `toggleSeated/deleteBooking/quickCancelBooking`, `openMoveTable/moveTableTo`, `openTableDetail`, `saveForm`, `showToast`, `checkNotifications/toggleNotifications/sendNotification`, `applyTheme/initTheme`, `registerSW/doInstall`, `renderAll/saveData/archiveExpired`.

## Публикация (GitHub Pages)
- Репозиторий: `https://github.com/AcomoCode/hmelburg` (ветка `main`, корень), сайт: `https://acomocode.github.io/hmelburg/`.
- Pages включён (source: `main` / `/`), HTTPS принудительный. Обновление: закоммитить и запушить в `main` — Pages пересоберётся сам (~1 мин).
- Web Push сервера пока нет: на GitHub Pages работают только локальные уведомления, пока приложение открыто/в фоне (нужен отдельный бесплатный воркер с VAPID, например Cloudflare Workers).

## Правила
- Не ломать существующую вёрстку/поведение; правки точечные.
- После изменений проверять: нет пересечений столов, нет ошибок в консоли, 50 столов на схеме, работают 4 вкладки, тема.
- Для проверки PWA/SW поднять локальный сервер: `python -m http.server 8765 --bind 127.0.0.1` в папке проекта и открыть `http://127.0.0.1:8765/index.html` (на `file://` SW/установка не работают — это нормально).
- `localStorage` в предпросмотре может не сохраняться между перезагрузками (меняется origin) — это не баг приложения.
