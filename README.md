# GC Booster Lite

Extensão leve para a GamersClub (Chrome / Brave / Edge, Manifest V3), feita para **não travar a lobby**.

Recursos:

- **Auto Ready**: aceita a partida sozinho, com atraso opcional de 0 a 10 s e botão de cancelar.
- **Som de partida encontrada**: um bipe gerado no próprio navegador (WebAudio). Nada de baixar MP3 de site externo.
- **KDR dos jogadores** sobre o avatar na lobby, com cor por faixa (vermelho < 0.8 ≤ amarelo < 1.0 ≤ verde-claro < 1.2 ≤ verde).
- **KDR médio de cada sala** no cabeçalho do card, e da sua própria sala numa linha acima do primeiro jogador na barra lateral.
- **Comparação de times**: quando você é dono de uma sala, os cards das outras salas, a lista de desafios recebidos e o card de desafio ganham um botão **Comparar**. Ele abre um modal com o seu time e o adversário lado a lado: KDR médio, level médio, melhor KDR, a lista de jogadores com level e KDR, e quem leva vantagem. Usa só os dados que a GC já manda para a página, sem nenhuma requisição extra, e se atualiza ao vivo.
- **Win % por mapa na tela de vetos**: cada card de mapa ganha uma linha compacta com a % de vitória do seu time (azul, à esquerda) e do adversário (laranja, à direita), com uma barra dividida no meio e uma legenda única acima dos mapas. O mapa mais forte de cada time ganha contorno e a etiqueta "★ Seu melhor" / "★ Melhor deles". Mapas vetados ou pré-vetados ficam sem estatística e fora do destaque; mapas com poucas partidas aparecem esmaecidos com "~". Passe o mouse para ver o detalhe por jogador. São 1 requisição para os times e 1 por jogador (no máximo 3 ao mesmo tempo), com cache de 12 h.
- **Card de progresso de level** (canto inferior esquerdo): anel de progresso na cor do seu level, rating, pontos para subir e para cair, KDR e o resultado da última partida. Recolhe para uma pílula compacta. Atualiza sozinho a cada 1 min com a aba visível e quando você volta para a aba; clique no número do level para atualizar na hora.
- **Mostrar o IP do servidor** automaticamente (só CSS).
- **Ocultar pedidos de complete**: esconde o aviso de complete e corta o som dele. É só visual, do seu lado: a GC continua podendo te mandar complete.

Tudo liga e desliga pelo ícone da extensão e vale na hora, sem recarregar a página.

## Instalação (modo desenvolvedor)

1. Baixe o repositório (`git clone` ou *Code → Download ZIP* e extraia).
2. Abra `brave://extensions` (ou `chrome://extensions`).
3. Ligue o **Modo do desenvolvedor**.
4. Clique em **Carregar sem compactação** e escolha a pasta do repositório (a que contém o `manifest.json`).
5. **Desative o GamersClub Booster original**: os dois juntos fazem o mesmo trabalho duas vezes.

Para atualizar: `git pull` e depois clique no botão ↻ da extensão em `brave://extensions`.

## Por que o GamersClub Booster original deixa a GC lenta

O código analisado é o da v2.99.8. Na página da lobby, que muda o tempo todo por causa do WebSocket da GC, ele mantém ao mesmo tempo:

| Problema | Onde | Efeito |
|---|---|---|
| `document.body.innerText` lido a cada mutação do DOM, **ligado por padrão** | `showPlayerSoloStats.js` | `innerText` força recalcular o layout da página inteira e monta uma string com todo o texto. Isso roda dezenas de vezes por segundo. É o pior gargalo. |
| Cerca de 10 `MutationObserver` no `body` inteiro (`subtree: true`) | `lobby/index.js` (5×), `infoLobby.js`, `botaoAutoComplete.js`, `showPlayerSoloStats.js`, `lobbyMapSuggestions.js`, `kdr-monitor` | Cada mutação dispara todos eles. Vários rodam jQuery (`.is()`, `.closest()`) **para cada registro de mutação**. |
| `chrome.storage.sync.get` dentro dos observers e de timers de 150 a 300 ms | auto ready, som, termos ranked, link da lobby | Cada chamada atravessa o processo do navegador (IPC). São centenas por minuto. |
| Seletor `button:contains("Ready")` a cada 300 ms e a cada mutação | `autoAceitarReady.js`, `sons.js` | `:contains` não é nativo: o jQuery varre todos os botões e lê o texto de cada um. |
| Lupa sempre ligada (não tem opção para desligar) | `infoLobby.js` | Varre o documento com seletores `[class*=…]:not(…)` pesados a cada mutação, e ainda num `setInterval` de 1,2 s para sempre. |
| Vazamento de listeners no som do Ready | `sons.js` | Adiciona um `.on('click')` novo a cada mutação. Depois de um tempo o clique no Ready dispara dezenas de handlers e de `new Audio`. |
| KDR monitor redesenha a cada frame | `kdr-monitor` | O observer chama `requestAnimationFrame` a cada mutação, e cada passada faz várias varreduras completas com `[class*="Card"]`. Além disso, cada frame do WebSocket recria `window.gcRoomData` inteiro com `flatMap`. |
| Muitas requisições para a API da GC | `showStats.js`, `lobbyMapSuggestions.js` (a opção de desligar não funciona), `autoKickNegativados.js` | Várias páginas de histórico por jogador. O auto kick reenvia o POST de kick a cada 1,5 s até o jogador sair. Isso pode fazer a própria GC limitar a sua sessão, e aí parece que "o servidor está sobrecarregado". |

## Como esta versão evita isso

- **Um observer por contexto**, e o callback não mexe no DOM: ele só agenda uma renderização com *throttle* (no máximo uma passada a cada 400 ms).
- **Escritas idempotentes**: o DOM só é alterado quando o valor mudou. Por isso as próprias escritas não reativam o observer em loop.
- **Configurações lidas uma vez**, com atualização por `chrome.storage.onChanged`. Nenhum `storage.get` em loop.
- **Sem jQuery** e sem `innerText`: usa `textContent` e `getElementsByTagName` (coleção viva, sem alocar).
- **Ganchos de rede baratos**: `fetch`, XHR e WebSocket só fazem uma comparação de string. A resposta só é clonada para `/lobbyBeta/listRooms`.
- **Decoder Protobuf sem cópia** (`subarray`, varint em `Number`, sem `BigInt`), com saída imediata quando o frame não é de sala.
- **Aba em segundo plano não renderiza** badges. O auto ready continua funcionando, porque roda direto no callback do observer, que não sofre o atraso de timers em aba oculta.
- **Card de level sem cache**: 2 requisições por atualização (a cada 1 min só com a aba visível).

Teste de carga na lobby simulada (`tests/mock-lobby.html`), com 80 salas, 400 jogadores e 10 000 mutações em cerca de 3 s: **nenhuma tarefa longa (> 50 ms)** e atraso máximo de 14 ms no event loop.

## Testes

```bash
node tests/proto.test.mjs        # decoder do WebSocket
node tests/serve-mock.mjs        # abre a lobby simulada em http://localhost:8765/lobby/
```

Na lobby simulada, o resultado de cada cenário aparece na própria página e em `window.__results`.

## Limitações conhecidas

- O auto ready reconhece o botão pelo texto "Ready", igual ao original. Se a GC mudar o texto, o recurso precisa ser ajustado.
- A barra de level e a win % por mapa usam a sua sessão logada (cookies) para chamar `/api/box/init`, `/api/player-card` e `/api/box/history/{id}/maps`. O original manda também um cabeçalho de autenticação próprio do projeto GC Booster, que **não** foi copiado. Se a GC passar a exigir esse cabeçalho, a barra mostra "Progresso indisponível" e a tela de vetos mostra um aviso de que a win % por mapa está indisponível.
- Ficaram de fora recursos do original que não foram pedidos: lupa/raio-x, auto complete (aceitar complete sozinho), Discord, estatísticas mensais por mapa, auto kick.

## Créditos e licença

Inspirado no [GamersClub Booster](https://github.com/gamersclub-booster/gamersclub-booster) (GPL-3.0). O mapa de campos do Protobuf veio do `gc-socket-decoder.js` de Caio Felipe (MIT). Este projeto é distribuído sob a **GPL-3.0** (veja `LICENSE`).
