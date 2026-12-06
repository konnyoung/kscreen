import SwiftUI

@main
struct KScreenApp: App {
    var body: some Scene {
        WindowGroup {
            NavigationStack {
                List {
                    Section("Captura de tela") {
                        if #available(iOS 27.0, *) {
                            ScreenCaptureCheckView()
                        } else {
                            Label("O teste de tela inteira requer iOS 27.", systemImage: "info.circle")
                        }
                    }
                    Section("Servidor") {
                        Link(destination: URL(string: "https://screen.kennyy.com.br")!) {
                            Label("Abrir kScreen no navegador", systemImage: "safari")
                        }
                    }
                }
                .navigationTitle("kScreen")
            }
        }
    }
}
