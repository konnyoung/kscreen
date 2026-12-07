package br.com.kennyy.kscreen.nativeclient

import java.net.InetAddress
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.dnsoverhttps.DnsOverHttps

internal class OfficialServerDns(
    private val system: (String) -> List<InetAddress> = Dns.SYSTEM::lookup,
    private val fallback: (String) -> List<InetAddress> = { cloudflare.lookup(it) },
) : Dns {
    override fun lookup(hostname: String): List<InetAddress> = try {
        system(hostname)
    } catch (primary: UnknownHostException) {
        if (!hostname.equals(HOST, ignoreCase = true)) throw primary
        try {
            fallback(HOST)
        } catch (secondary: UnknownHostException) {
            throw UnknownHostException("Não foi possível localizar o servidor do kScreen. Confira a conexão e tente novamente.").apply {
                initCause(primary)
                addSuppressed(secondary)
            }
        }
    }

    companion object {
        const val HOST = "screen.kennyy.com.br"

        private val cloudflare by lazy {
            DnsOverHttps.Builder()
                .client(OkHttpClient.Builder().callTimeout(5, TimeUnit.SECONDS).followRedirects(false).build())
                .url("https://cloudflare-dns.com/dns-query".toHttpUrl())
                .bootstrapDnsHosts(
                    InetAddress.getByName("1.1.1.1"),
                    InetAddress.getByName("1.0.0.1"),
                    InetAddress.getByName("2606:4700:4700::1111"),
                    InetAddress.getByName("2606:4700:4700::1001"),
                )
                .build()
        }
    }
}
