# Kennyy para o kScreen

Uma cópia pequena do Kennyy que toca música nas salas do kScreen, só com os comandos essenciais.
O áudio vem de nodes Lavalink v4 (Kennyy-Link, Lavalink ou NodeLink, misturados como quiser), do mesmo jeito que no Discord: o kScreen tem um servidor de voz que fala o protocolo
de voz do Discord (`server/voice-bridge.js`), e o bot passa as credenciais dele para o node.

## Como funciona

1. Alguém digita `/play música` no chat de uma sala. O kScreen entrega o comando ao bot que o registrou.
2. O bot pede ao kScreen as credenciais de voz da sala (`POST /api/bot/voice/join`) e as manda ao
   node no PATCH do player, como faria com o `VOICE_SERVER_UPDATE` do Discord.
3. O node conecta no servidor de voz do kScreen e manda Opus por RTP. O kScreen repassa os pacotes,
   sem recodificar, para cada pessoa da sala por uma conexão P2P em que o bot aparece como alguém
   falando no microfone. Páginas antigas também ouvem.
4. O "Tocando agora" é igual ao do Kennyy original: o card gerado (`src/card.js`), volume, fila,
   status, quem pediu, a barra de progresso (atualizada a cada 5 s) e os botões.

## Vários nodes e failover

Como no Kennyy em Python, `PLAYBACK_LAVALINK_NODES` aceita vários nodes (`nome|url|senha|peso|ssl|localidade`,
separados por `;`), e o bot conecta em todos ao mesmo tempo:

- **Escolha:** cada sala vai para o node saudável menos ocupado, dividido pelo peso, com penalidade
  para erros recentes. Nodes em `LAVALINK_EMERGENCY_NODES` só entram quando nenhum outro está de pé.
- **Node caiu:** as salas dele passam para outro node na hora, com a mesma música no mesmo ponto
  (uma requisição só: voz, faixa, posição, volume e pausa). O kScreen troca a fonte do áudio sem
  derrubar a conexão das pessoas.
- **Música falhou ou travou num node:** tenta a mesma música em outro node antes de pular.
- **Voz caiu:** reconecta, em outro node se houver.
- **Todos caíram:** avisa no chat e volta a tocar sozinho quando um node voltar.
- Buscas (`/play`) vão ao melhor node e, se ele falhar, aos próximos.

## Comandos

`/play`, `/skip`, `/stop`, `/pause`, `/resume`, `/queue`, `/nowplaying`, `/volume`, `/shuffle`,
`/loop`, `/leave` e `/help`. O chat do kScreen completa os comandos ao digitar `/`.

## Rodar

Node 22 ou mais novo.

```bash
cd bot
npm install
cp .env.example .env   # preencha
npm start
```

- O token sai do painel admin do kScreen, seção **Bots**, ou no servidor com
  `node server/bots.js create "Kennyy"`. Ele aparece uma vez só.
- No Kennyy-Link, coloque o host de voz do kScreen em `KENNYY_VOICE_HOSTS` (ou `voice_hosts` no
  `config.toml`). O Discord continua funcionando junto. Em desenvolvimento, com o kScreen em
  `ws://127.0.0.1:5175`, use `KENNYY_VOICE_HOSTS=127.0.0.1`.

## No servidor do kScreen

| Variável | Padrão | O que é |
| --- | --- | --- |
| `KSCREEN_VOICE_PORT` | `5175` | Porta do servidor de voz (WebSocket e UDP) |
| `KSCREEN_VOICE_ENDPOINT` | `ws://127.0.0.1:<porta>` | Endereço que o node usa. Atrás de um proxy TLS, por exemplo `voz.exemplo.com` (o node usa `wss://`) |
| `KSCREEN_VOICE_UDP_IP` | `127.0.0.1` | IP para onde o node manda o RTP. Com o node em outra máquina, o IP público do kScreen |
| `KSCREEN_BOT_ICE_PORTS` | aleatórias | Portas UDP das conexões WebRTC do bot, por exemplo `50000-50100`. Libere no firewall |
| `KSCREEN_BOT_ICE_IP` | | IP público, se o servidor estiver atrás de NAT |

## Limites

- Só salas P2P. Numa sala no servidor de mídia (SFU) o bot recusa entrar, e se a sala for para o
  SFU enquanto ele toca, ele sai e avisa no chat.
- O bot sai sozinho 30 s depois que a sala fica sem ninguém.
