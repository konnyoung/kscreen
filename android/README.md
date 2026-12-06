# kScreen para Android

## Cliente nativo com Rust

O módulo `nativeapp` usa Jetpack Compose para a interface, JNI para a biblioteca Rust de sinalização e WebRTC nativo para a chamada. As telas reutilizam a paleta, fontes e ícones do kScreen. O app entra nas salas do servidor existente, inclusive as protegidas por senha. Há chat com respostas, reações, imagens P2P e busca de GIFs quando o servidor a configura. A transmissão usa o seletor do Android. O Instant Replay grava o vídeo em MP4 na pasta `Movies/kScreen`.

A captura nativa transmite vídeo e o áudio de reprodução dos apps que permitem a captura. O som da tela usa uma conexão direta com cada espectador que tem suporte ao recurso, inclusive em salas com vídeo via SFU. O microfone faz parte da chamada e tem controle separado. As faixas de áudio do Instant Replay seguem pendentes neste cliente.

Para compilar, instale o NDK 28.2.13676358 pelo SDK Manager e configure um compilador Rust para o seu sistema. Adicione os alvos Android com `rustup target add aarch64-linux-android x86_64-linux-android`. No Windows, use o Rust MSVC com Visual C++ Build Tools, ou selecione a ferramenta GNU com `RUSTUP_TOOLCHAIN=stable-x86_64-pc-windows-gnu` e instale os mesmos alvos nela.

No Windows, execute a partir da raiz do repositório.

```powershell
.\android\gradlew.bat -p android :nativeapp:assembleDebug
```

No Linux ou macOS, execute `sh android/gradlew -p android :nativeapp:assembleDebug`. O APK sai em `android/nativeapp/build/outputs/apk/debug/nativeapp-debug.apk`. A opção `-PkscreenUrl=https://seu-dominio.example` define uma origem própria. O cliente nativo usa o identificador `com.kennyy.screen` e lê a versão do Desktop em `desktop/package.json`.

## Cliente Android com interface web

O APK inclui a interface responsiva do kScreen. Por padrão, entra nas salas de [screen.kennyy.com.br](https://screen.kennyy.com.br). O chat, a voz e as transmissões usam o mesmo protocolo WebRTC da versão web.

A tela é capturada com o seletor nativo do Android e transmitida enquanto o serviço em primeiro plano está ativo. No Android 14 ou mais recente, o seletor permite escolher um único aplicativo quando o dispositivo oferece essa opção. A resolução e os FPS dependem dos codecs disponíveis no dispositivo. O áudio interno depende da permissão de gravação e das regras de captura de cada aplicativo. O áudio do próprio kScreen fica fora da captura de reprodução para evitar eco.

O Instant Replay salva clipes MP4 em `Movies/kScreen` pelo menu da transmissão, em aparelhos com WebCodecs para codificação. O Android usa o menu da transmissão para salvar clipes e o seletor do sistema para trocar a fonte. Os atalhos globais e a captura de áudio por processo do desktop são específicos de Windows e Linux.

## Compilar

Requer Node 20.19 ou mais recente, JDK 17, Android SDK 35, e Android Build Tools 35.0.0. Configure `ANDROID_HOME` e `JAVA_HOME` antes de compilar. O APK requer Android 10 ou mais recente e Android System WebView atualizado.

No Windows, execute a partir da raiz do repositório.

```powershell
npm.cmd ci
.\android\gradlew.bat -p android :app:assembleDebug
```

No Linux ou macOS, execute `npm ci` e `sh android/gradlew -p android :app:assembleDebug`.

O APK de teste assinado pela chave de depuração sai em `android/app/build/outputs/apk/debug/app-debug.apk`. Para usar outro servidor kScreen com certificado HTTPS confiável, passe `-PkscreenUrl=https://seu-dominio.example` na compilação. A configuração usa a origem HTTPS sem caminho ou barra final.

O código-fonte permanece sob a [GPL-3.0](../LICENSE).
