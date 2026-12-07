# kScreen para iOS

O cliente nativo entra como convidado e transmite vídeo de tela para o navegador pelo mesmo servidor de mídia (LiveKit/SFU) do kScreen. Em iOS 27 ou posterior, o seletor do sistema permite transmitir a tela inteira ao trocar de app. No iOS 16 a 26, a captura se limita ao próprio kScreen aberto em primeiro plano. Esta versão transmite vídeo, com microfone e áudio do sistema desativados.

## Gerar e baixar o IPA

O workflow [kScreen iOS IPA](../.github/workflows/ios-ipa.yml) compila para iPhone físico no runner padrão `xcode-27`. Ele roda ao publicar alterações do iOS nas branches `codex/ios-ipa` e `main`. Quando o workflow estiver na branch padrão, também será possível usar **Actions → kScreen iOS IPA → Run workflow**.

Abra a execução concluída, baixe o artefato **kscreen-ios-unsigned** e extraia **KScreen-unsigned.ipa**. Neste repositório público, o runner padrão é gratuito. A assinatura é feita localmente pelo iloader, com sua conta Apple gratuita.

## Instalar pelo Linux

1. Instale o pacote `usbmuxd` da sua distribuição e o [iloader](https://github.com/nab138/iloader/releases). Conecte o iPhone com um cabo de dados e aceite **Confiar** no aparelho.
2. No iloader, entre com uma conta Apple, selecione seu iPhone e importe **KScreen-unsigned.ipa** para assinar e instalar.
3. Se solicitado, ative **Ajustes → Privacidade e Segurança → Modo de Desenvolvedor**. Confie também no app de desenvolvedor em **Ajustes → Geral → VPN e Gerenciamento de Dispositivo** caso o iPhone peça.
4. Com uma conta Apple gratuita, a assinatura de desenvolvimento expira em sete dias. Assine e instale novamente pelo iloader para renovar.

## Fazer o primeiro teste

1. No iPhone, digite seu nome e toque em **Criar sala de transmissão**. Essa opção pede uma sala SFU ao servidor. Para usar uma sala existente, informe o código e a senha, se houver, e toque em **Entrar na sala**.
2. Toque em **Compartilhar convite** e abra o link no navegador de outro aparelho. Entre na sala como convidado. Se houver senha, compartilhe-a separadamente.
3. No iPhone, toque em **Transmitir tela** e confirme no seletor. No navegador, clique em **Assistir transmissão** no cartão do iPhone.
4. No iOS 27 ou posterior, abra outro app e confirme no navegador que a imagem continua mudando. Volte ao kScreen e toque em **Parar transmissão**.

A transmissão depende de um SFU disponível. Em salas existentes, o cliente usa o mecanismo de migração do kScreen para conectar ao SFU com os demais participantes. Se a sala permanecer em P2P, use **Criar sala de transmissão**.

## Conferir a fluidez

O envio de tela tem limite de 30 FPS e 2,5 Mb/s. O encoder prioriza a fluidez durante a adaptação de qualidade. Durante a transmissão, os indicadores **Captura** e **Envio** mostram os FPS medidos na entrada do WebRTC e no vídeo enviado. Para comparar, mantenha o navegador assistindo e movimente a tela do iPhone. A taxa real depende do conteúdo capturado, do aparelho e da conexão.
