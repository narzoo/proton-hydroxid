# План реализации Proton/Hydroxide Custom v1

- [x] Создать отдельный локальный проект для нового community package
- [ ] Создать отдельный GitHub-репозиторий `narzoo/proton-hydroxide`
- [x] Сделать бэкап серверных файлов в `/opt/n8n/backups` перед изменениями
- [x] Подготовить каркас `n8n` community package
- [x] Реализовать credential `Proton Hydroxide Accounts`
- [x] Реализовать общий transport для Hydroxide IMAP
- [x] Реализовать `Proton Hydroxide Trigger`
- [x] Реализовать `Proton Hydroxide` с операцией `Set Flags`
- [x] Обновить README и smoke-test под новую архитектуру
- [x] Собрать проект и прогнать typecheck
- [x] Подготовить пакет к публикации в `n8n`
- [ ] Запушить первую версию в GitHub

## Заметки

- v1 сохраняет текущую серверную схему: один `n8n-hydroxide`, один `n8n-tor`
- v1 делает упор на стабильность polling lifecycle, а не на per-account Tor-isolation
- после изменения credential workflow нужно перезапускать, чтобы trigger перечитал аккаунты
