# Tinta en Pausa — Autopiloto 24/7 (`@tinta.enpausa`)

Motor autónomo en la nube para publicar automáticamente en **Instagram** vía **Meta Graph API oficial (v22.0)** incluso con tu Mac apagada y Antigravity cerrado.

## Horarios de Silencio (3 veces al día · `America/Mexico_City`)
- **07:45 AM** (`morning`): Citas clásicas, retratos y pausas de café.
- **14:30 PM** (`midday`): Carruseles profundos de 6 slides (filosofía, contexto histórico, lectura recomendada).
- **21:30 PM** (`night`): Reels nocturnos `9:16` con música ambiental o carruseles contemplativos.

## Arquitectura 100% Autónoma ($0/mes)
1. **Cola curada (`cola_nube.json`)**: Precargada con 15 piezas editoriales renderizadas y lista para recibir nuevas piezas en 1 clic desde la app de Mac o iPhone.
2. **Modo Infinito 24/7**: Si la cola llega a 0 pendientes, el runner de GitHub Actions genera y renderiza automáticamente un carrusel filosófico de 6 slides o un Reel nocturno `9:16` usando Google Chrome y FFmpeg preinstalados, lo sube al Release y lo publica con su Historia compañera `9:16`.
3. **Seguridad**: `META_ACCESS_TOKEN` y `INSTAGRAM_BUSINESS_ACCOUNT_ID` viven cifrados exclusivamente en **GitHub Actions Secrets**.
