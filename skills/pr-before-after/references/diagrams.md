# Диаграммы для архитектуры, потоков и схем данных

Mermaid не вставляется в PR как код: GitHub и GitLab рисуют его своей темой, цвета ломаются в тёмной
теме, а в письмах, превью Slack и мобильных приложениях вместо схемы виден текст. Диаграмму рендерит
`diagram.mjs` в PNG-карточку: панели «Было → Стало», легенда, счётчики и бейджи «новый / удалён /
изменён».

Рендерер — [pele](https://pele.run) (MIT, `obsidianmd/pele`): синтаксис Mermaid, своя раскладка и стиль,
все типы Mermaid и свои beta-типы. **Выбирай тип под историю**: поток запроса — `sequenceDiagram`,
жизненный цикл — `stateDiagram-v2`, схема БД — `erDiagram`, классы — `classDiagram`, папки —
`treeView-beta`, кто что делает — `swimlane-beta`. Каталог — [diagram-types.md](diagram-types.md).

1. Черновик по реальным импортам:
   ```bash
   node $SKILL/scripts/deps.mjs --base origin/main --head HEAD --lang ru > "$TMPDIR/deps.md"
   node $SKILL/scripts/deps.mjs --base origin/main --level dir --importers --lang en > "$TMPDIR/deps.md"   # по папкам
   ```
2. Доведи черновик до истории: убери шум, оставь 5–15 узлов, сгруппируй в `subgraph` по слоям
   (пример — [diagram-example.md](diagram-example.md)). Цвета вручную не расставляй: рендерер их игнорирует.
3. Отрендери:
   ```bash
   node $SKILL/scripts/diagram.mjs --md "$TMPDIR/deps.md" --out docs/pr/<slug>/05-deps.png \
     --title "Отчёты: данные через store" --lang ru --theme both
   ```
   Дифф считается по id элементов, поэтому **id узлов в обеих диаграммах должны совпадать**. Файл,
   у которого изменился код, но не связи, помечай `class api changed`. `--layout unified` — один граф с
   наложенным диффом, `--layout stack` — панели друг под другом. С `--theme both` скрипт печатает готовый
   `<picture>` с путями из репозитория — используй его на GitHub. Для GitLab оставь светлую PNG.
4. Если изменился поток вызовов, схема данных или жизненный цикл, напиши «было / стало» руками нужным
   типом (`--before a.mmd --after b.mmd`). Одиночную схему рисуй через `--src flow.mmd`.
5. Открой PNG и посмотри на него глазами: подписи не обрезаны, бейджи не наезжают на связи.
