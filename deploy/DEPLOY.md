# Розгортання kodomandry-games на VPS

Статус на 2026-12-19: **код готовий і протестований локально (devbox Node 22 + хост Node 20); на хості НІЧОГО не розгорнуто.**
Кроки 1–8 чіпають спільну інфраструктуру хоста (systemd, nginx, DNS, certbot) — виконувати лише після окремого «так» Олексія та вибору домену.
Патерн: `/root/projects/docs/vps-backend-node-pattern.md`. Порт **8085** (перевірено `ss`: вільний; 8083/8084 у реєстрі «вільні», але фактично зайняті).

Усі команди — на хості: `ssh vps-host`. Інстанс: `kodomandry-games` (код уже в `/root/projects/kodomandry-games`, `npm ci` не потрібен — zero-dependency).

```bash
D=/root/projects/kodomandry-games/deploy
DOMAIN=games.skillbridge.pp.ua        # <- підставити фінальний

# 0. DNS (Олексій, nic.ua): A  games -> 46.225.227.42, TTL 300.  Перевірка: getent hosts $DOMAIN

# 1. env
install -m 600 $D/kodomandry-games.env.example /etc/backend-node/kodomandry-games.env

# 2. drop-in (StateDirectory для снапшота KV; спільний шаблон не чіпаємо)
mkdir -p /etc/systemd/system/backend-node@kodomandry-games.service.d
install -m 644 $D/override.conf /etc/systemd/system/backend-node@kodomandry-games.service.d/override.conf

# 3. запуск
systemctl daemon-reload && systemctl enable --now backend-node@kodomandry-games
curl -s http://127.0.0.1:8085/health          # -> {"ok":true,...}
tail -3 /var/log/backend-node/kodomandry-games.log

# 4. nginx
sed "s/games.skillbridge.pp.ua/$DOMAIN/" $D/nginx-games.skillbridge.pp.ua.conf > /etc/nginx/sites-available/$DOMAIN
ln -sf /etc/nginx/sites-available/$DOMAIN /etc/nginx/sites-enabled/$DOMAIN
nginx -t && systemctl reload nginx

# 5. HTTPS (після резолву DNS)
certbot --nginx -d $DOMAIN --non-interactive --agree-tos --redirect

# 6. healthcheck-cron за патерном
cat > /etc/cron.d/kodomandry-games-healthcheck <<'EOF'
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
*/5 * * * * root /usr/local/bin/backend-healthcheck.sh kodomandry-games http://127.0.0.1:8085/health
EOF

# 7. smoke через публічний URL
curl -sI https://$DOMAIN/ | head -1; curl -s https://$DOMAIN/api/tictactoe?room=smoke | head -c 80

# 8. документація: порт 8085 у docs/vps-server.md (реєстр Node backends), shared-services.md, knowledge/projects-map.md, README (Live URL)
```

## Відкат
```bash
systemctl disable --now backend-node@kodomandry-games
rm -f /etc/nginx/sites-enabled/$DOMAIN && nginx -t && systemctl reload nginx
rm -f /etc/cron.d/kodomandry-games-healthcheck
```
Стан кімнат (24 год TTL) — у `/var/lib/kodomandry-games/kv.json`; видаляти необов'язково.

## Як це працює
- `index.js` -> `server/main.js`: статика за **білим списком** (хаб + 5 тек ігор), `/api/<гра>` -> наявні `api/*.js` **без змін** (Vercel-сумісна обгортка req/res), `/health`.
- `server/kv.js`: Upstash-REST-сумісна міні-KV (лише `GET`, `SET … EX`, + `DEL/PING/DBSIZE`), у пам'яті + снапшот кожні 15 с і при SIGTERM; ліміти 20 000 ключів / 100 КБ значення.
- Тіло запиту ≤ 64 КБ (413 понад ліміт). Відомий нюанс (як і на Vercel): handler'и роблять GET→SET без блокування — при двох одночасних діях у ту саму мілісекунду остання перемагає.
- Vercel-проєкт і зниклу Upstash-базу можна не чіпати; `.vercelignore` не пускає серверні файли у Vercel-збірку.
