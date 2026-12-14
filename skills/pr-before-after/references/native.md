# Съёмка вне браузера

## Мобильные приложения (iOS Simulator, Android Emulator)

Запуск «Было» и «Стало»:
- Обе версии собираются из своих checkout (`../<repo>-pr-before` и рабочий), у каждой свой Metro
  на отдельном порту: `npx expo start --port 8082` и `--port 8083` (или `react-native start --port`).
  Приложение в симуляторе переключай на нужный bundler, а не пересобирай натив без нужды.
- `node_modules` для worktree: `npm ci` или клон `cp -cR` (не симлинк — он ломает Metro).
- Если экран за логином и демо-учётки нет, временный обход авторизации в коде допустим только в
  обеих версиях одинаково. Откати его до коммита и упомяни в PR.
- Если сборка на эмуляторе слишком дорога для мелкой правки, покажи изменение тестами или выводом CLI
  через `--text` и напиши в PR, почему нет кадра с устройства.

Для снимков и записи соблюдай правила среды. Используй её инструменты устройств, если они обязательны. Команды для сред с прямым доступом к симулятору или эмулятору приведены ниже.

```bash
# iOS
xcrun simctl io booted screenshot raw-before.png
xcrun simctl io booted recordVideo --codec=h264 raw-before.mov   # стоп: Ctrl+C (или kill -INT <pid>)
# Android
adb exec-out screencap -p > raw-before.png
adb shell screenrecord --bit-rate 12000000 /sdcard/rec.mp4 && adb pull /sdcard/rec.mp4 raw-before.mp4
```

Обработка:
- Координаты для меток читай по сетке: `shoot.mjs --image raw-before.png --grid --scale 3 --out
  $TMPDIR/grid.png`, затем `shoot.mjs --image raw-before.png --box "x,y,w,h => подпись" --scale 3`.
  Координаты — в пикселях картинки, `--scale` — плотность экрана (у iPhone 3, у Android 2.6–3).
  `--crop x,y,w,h` убирает статус-бар, не меняя координат `--box`.
- Пару кадров собирай `pair.mjs`: узкие мобильные кадры он сам поставит рядом.
- GIF из записи: `record.mjs --video raw-before.mov --start auto --duration 6 --out
  docs/pr/<slug>/03-tab-before.gif`. `--start auto` начинает за 0.4 с до первого изменения в кадре,
  `--crop x,y,w,h` убирает статус-бар, `--box "x,y,w,h"` рисует рамку на всё видео. Проверь лист кадров.
- Записи обеих версий в PR располагай друг под другом во всю ширину.

## Нативные десктоп-приложения (macOS)

- Окно снимай `window.mjs`, а не весь экран:
  ```bash
  open -a "MyApp"                                                       # обычное .app
  node $SKILL/scripts/window.mjs --app MyApp --front --out $TMPDIR/raw-after.png
  node $SKILL/scripts/window.mjs --launch "./target/debug/myapp --page changes" --wait 20 \
    --size 1280x900 --out $TMPDIR/raw-before.png                        # dev-сборка из worktree
  ```
  `--launch` — для бинарников dev-сборок; sandbox-приложения из `/Applications` открывай через `open -a`
  и выбирай окно по `--app`/`--title`. Скрипт ждёт появления окна (без фиксированных пауз), `--front`
  поднимает его: macOS не перерисовывает перекрытые окна, и снимок покажет старый кадр.
- Веди приложение к нужному экрану флагами запуска или переменными окружения (`--page`, `--open`),
  а не синтетическими кликами: macOS их часто блокирует. Если в базовой ветке такого флага нет, можно
  перенести в worktree «Было» только этот флаг навигации — и написать об этом в PR.
- Обеим сборкам дай одинаковые данные: отдельный `HOME` или каталог фикстур.
- Экран заблокирован или у терминала нет разрешения Screen Recording (`could not create image from
  display`): в этой сессии окно не снять. Покажи изменение выводом CLI (`--text`) и диаграммой и напиши
  в PR, почему нет скриншота.

## Другие не-веб интерфейсы

- Linux/Windows десктоп и TUI: системный скриншот окна и разметка через `shoot.mjs --image`, или вывод
  через `shoot.mjs --text`.
- Библиотеки: вывод примера использования или тестов через `--text`, для структурных изменений —
  диаграмма.
