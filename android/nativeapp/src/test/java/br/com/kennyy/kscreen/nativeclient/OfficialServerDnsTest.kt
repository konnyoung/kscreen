package br.com.kennyy.kscreen.nativeclient

import java.net.InetAddress
import java.net.UnknownHostException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Test

class OfficialServerDnsTest {
    private val address = InetAddress.getByAddress(byteArrayOf(1, 2, 3, 4))

    @Test
    fun usesSystemDnsWhenItWorks() {
        val dns = OfficialServerDns({ listOf(address) }, { error("unexpected fallback") })
        assertEquals(listOf(address), dns.lookup(OfficialServerDns.HOST))
    }

    @Test
    fun triesFallbackForTheOfficialHostAfterSystemDnsFails() {
        val dns = OfficialServerDns({ throw UnknownHostException(it) }, {
            assertEquals(OfficialServerDns.HOST, it)
            listOf(address)
        })
        assertEquals(listOf(address), dns.lookup(OfficialServerDns.HOST))
    }

    @Test
    fun leavesOtherHostsOnSystemDns() {
        val failure = UnknownHostException("other.example")
        val dns = OfficialServerDns({ throw failure }, { error("unexpected fallback") })
        assertSame(failure, assertThrows(UnknownHostException::class.java) { dns.lookup("other.example") })
    }

    @Test
    fun retainsBothFailuresIfNeitherResolverWorks() {
        val primary = UnknownHostException("system unavailable")
        val secondary = UnknownHostException("fallback unavailable")
        val dns = OfficialServerDns({ throw primary }, { throw secondary })
        val failure = assertThrows(UnknownHostException::class.java) { dns.lookup(OfficialServerDns.HOST) }
        assertSame(primary, failure.cause)
        assertEquals(listOf(secondary), failure.suppressed.toList())
    }
}
