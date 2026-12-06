import SwiftUI

@main
struct KScreenApp: App {
    var body: some Scene {
        WindowGroup {
            NavigationStack {
                RoomView()
            }
        }
    }
}

@MainActor
private struct RoomView: View {
    @StateObject private var session = ScreenRoom()
    @AppStorage("guestName") private var name = ""
    @State private var code = ""
    @State private var password = ""

    private var validName: Bool {
        name.trimmingCharacters(in: .whitespacesAndNewlines).count >= 2
    }

    private func formatFPS(_ value: Double?) -> String {
        guard let value else { return "—" }
        return "\(value.formatted(.number.precision(.fractionLength(0)))) FPS"
    }

    var body: some View {
        Form {
            if let roomCode = session.roomCode {
                Section("Sala") {
                    LabeledContent("Código", value: roomCode)
                        .textSelection(.enabled)
                    LabeledContent("Outras pessoas", value: session.otherParticipants.formatted())
                    if let inviteURL = session.inviteURL {
                        ShareLink(item: inviteURL) {
                            Label("Compartilhar convite", systemImage: "square.and.arrow.up")
                        }
                    }
                }

                Section("Transmissão de tela") {
                    switch session.media {
                    case .waiting:
                        Text("Aguardando uma sala com servidor de mídia. Se necessário, crie uma sala pelo iPhone.")
                    case .connecting:
                        ProgressView("Conectando ao servidor de mídia")
                    case .reconnecting:
                        ProgressView("Reconectando ao servidor de mídia")
                    case .ready:
                        if #unavailable(iOS 27.0) {
                            Text("Seu iOS transmite apenas a tela do kScreen enquanto o app está aberto.")
                                .foregroundStyle(.secondary)
                        }
                    }
                    if session.sharing, let stats = session.videoStats {
                        LabeledContent("Captura", value: formatFPS(stats.captureFPS))
                        LabeledContent("Envio", value: formatFPS(stats.sendFPS))
                    }
                    if session.changingShare {
                        ProgressView("Aguarde")
                    } else if session.sharing || session.media == .ready {
                        Button {
                            Task { await session.toggleShare() }
                        } label: {
                            Label(
                                session.sharing ? "Parar transmissão" : "Transmitir tela",
                                systemImage: session.sharing ? "stop.circle" : "rectangle.on.rectangle"
                            )
                        }
                    }
                }

                Button("Sair da sala", role: .destructive) {
                    Task { await session.leave() }
                }
                .disabled(session.busy || session.changingShare)
            } else {
                Section("Entrar como convidado") {
                    TextField("Seu nome", text: $name)
                        .textContentType(.nickname)
                    TextField("Código da sala", text: $code)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("Senha da sala (opcional)", text: $password)
                }
                .disabled(session.busy)
                Section {
                    if session.busy {
                        ProgressView("Entrando na sala")
                    } else {
                        Button("Entrar na sala") {
                            Task { await session.enter(name: name, code: code, password: password) }
                        }
                        .disabled(!validName || code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        Button("Criar sala de transmissão") {
                            Task { await session.enter(name: name, code: nil, password: password) }
                        }
                        .disabled(!validName)
                    }
                }
            }

            if let message = session.connectionIssue ?? session.message {
                Section {
                    Text(message)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .navigationTitle("kScreen")
    }
}
