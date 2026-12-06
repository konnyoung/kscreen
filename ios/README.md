# kScreen para iOS

Protótipo nativo em SwiftUI. Instala em iOS 16 ou posterior. No iOS 27 ou posterior, o teste usa o seletor do sistema para capturar a tela e contar quadros de vídeo no aparelho. A captura não grava arquivos nem envia mídia para salas.

## Gerar e baixar o IPA

O workflow [kScreen iOS IPA](../.github/workflows/ios-ipa.yml) compila para iPhone físico no runner padrão `xcode-27`. Ele roda ao publicar alterações do iOS nas branches `codex/ios-ipa` e `main`. Quando o workflow estiver na branch padrão, também será possível usar **Actions → kScreen iOS IPA → Run workflow**.

Abra a execução concluída, baixe o artefato **kscreen-ios-unsigned** e extraia **KScreen-unsigned.ipa**. O GitHub Actions usa um runner padrão, gratuito neste repositório público. O workflow não precisa de segredos ou de uma conta Apple.

## Instalar pelo Linux

1. Instale o pacote `usbmuxd` da sua distribuição e o [iloader](https://github.com/nab138/iloader/releases). Conecte o iPhone com um cabo de dados e aceite **Confiar** no aparelho.
2. No iloader, entre com uma conta Apple, selecione seu iPhone e importe o arquivo **KScreen-unsigned.ipa** para assinar e instalar.
3. No iPhone, ative **Ajustes → Privacidade e Segurança → Modo de Desenvolvedor**, seguindo a confirmação após reiniciar. Se solicitado, confie também no app de desenvolvedor em **Ajustes → Geral → VPN e Gerenciamento de Dispositivo**.
4. Com uma conta Apple gratuita, a assinatura de desenvolvimento expira em sete dias. Assine e instale novamente pelo iloader para renovar.

## Conferir a captura no iPhone

Em iOS 27 ou posterior, abra o kScreen e toque em **Testar captura de tela**. Confirme no seletor do sistema e observe o contador. Anote o valor, troque de app, faça alguns movimentos na tela e volte ao kScreen. O contador deve ter avançado. Toque em **Parar captura** para encerrar. O botão do servidor abre a versão web no navegador. Salas, WebRTC e transmissão ainda não fazem parte do protótipo nativo.
