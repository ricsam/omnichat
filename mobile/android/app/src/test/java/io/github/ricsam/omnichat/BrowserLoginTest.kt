package io.github.ricsam.omnichat

import org.junit.Assert.*
import org.junit.Test
import java.security.MessageDigest
import java.util.Base64

class BrowserLoginTest {
    private val origin = Origin.parse("https://team.example:8443")!!
    private val provider = "64e0c596-a3f1-4f5c-b9d2-8b2f6f60ddfb"
    private val endpoint = "io.github.ricsam.omnichat://oauth/callback"
    private val code = "a".repeat(43)
    private val encoded = "https%3A%2F%2Fteam.example%3A8443"
    private val flow = BrowserLogin()

    private fun start() = flow.start(origin, provider, 1000)
    private fun callback(state: String) = "$endpoint?state=$state&code=$code&server=$encoded"
    private fun begin() = callback(start().queryParameter("app_state")!!)

    @Test fun startUsesNewIndependentSecretsAndS256WithoutDisclosingVerifier() {
        val first = start()
        val second = start()
        assertEquals("https://team.example:8443/api/auth/oidc/$provider/start", second.toString().substringBefore('?'))
        assertEquals(setOf("mobile", "app_state", "code_challenge", "code_challenge_method"), second.queryParameterNames)
        assertEquals("1", second.queryParameter("mobile"))
        assertEquals("S256", second.queryParameter("code_challenge_method"))
        assertNotEquals(first.queryParameter("app_state"), second.queryParameter("app_state"))
        assertNotEquals(first.queryParameter("code_challenge"), second.queryParameter("code_challenge"))
        val state = second.queryParameter("app_state")!!
        val uri = callback(state)
        val grant = flow.consume(uri, origin, 1001)!!
        assertSame(origin, grant.origin)
        assertEquals(state, grant.state)
        assertEquals(code, grant.code)
        assertNotEquals(grant.verifier, state)
        for (nonce in listOf(grant.verifier, grant.state)) {
            assertTrue(nonce.matches(Regex("[A-Za-z0-9_-]{43}")))
            assertEquals(32, Base64.getUrlDecoder().decode(nonce).size)
        }
        val digest = MessageDigest.getInstance("SHA-256").digest(grant.verifier.toByteArray(Charsets.US_ASCII))
        assertEquals(Base64.getUrlEncoder().withoutPadding().encodeToString(digest), second.queryParameter("code_challenge"))
        assertFalse(second.toString().contains(grant.verifier))
        assertFalse(grant.toString().contains(grant.verifier))
        assertNull(flow.consume(uri, origin, 1002))
    }

    @Test fun cancelRetryExpiryAndAccountSelectionInvalidateAttempts() {
        val canceled = begin()
        flow.cancel()
        assertNull(flow.consume(canceled, origin, 1002))
        val old = begin()
        start()
        assertNull(flow.consume(old, origin, 1002))
        assertNull(flow.consume(begin(), origin, 999))
        assertNull(flow.consume(begin(), origin, 601001))
        assertNotNull(flow.consume(begin(), origin, 601000))
        assertNull(flow.consume(begin(), null, 1002))
        assertNull(flow.consume(begin(), Origin.parse("https://other.example"), 1002))
        // Reconnecting to the same address creates a different selection too.
        assertNull(flow.consume(begin(), Origin.parse(origin.value), 1002))
        assertNull(BrowserLogin().consume(begin(), origin, 1002))
    }

    @Test fun callbackRejectsOtherEndpointsOrExtraAuthorityComponents() {
        for (bad in listOf("https://oauth/callback", "io.github.ricsam.omnichat://other/callback",
            "$endpoint/", "$endpoint/../callback", "$endpoint%3Fignored", "$endpoint/.",
            endpoint.replace("//", "//user:password@"), endpoint.replace("//", "//@"),
            endpoint.replace("oauth", "oauth:443"), endpoint.replace("oauth", "oauth."),
            endpoint.replace("/callback", "/%63allback"), endpoint.replace("//", "///"))) {
            assertNull(bad, flow.consume(begin().replace(endpoint, bad), origin, 1002))
        }
        assertThrows(IllegalArgumentException::class.java) { flow.start(origin, "../login?x=$provider", 1000) }
    }

    @Test fun callbackRejectsInjectionAndMismatches() {
        for (suffix in listOf("&code=$code", "&state=fake", "&server=$encoded",
            "&%73erver=$encoded", "&session=private", "&url=https://other.example", "&", "%26code%3Dbad")) {
            assertNull(suffix, flow.consume(begin() + suffix, origin, 1002))
        }
        // A fragment cannot supply fields: whatever follows "#" is not part of the query.
        for (field in listOf("&code=", "&server=")) {
            assertNull(field, flow.consume(begin().replace(field, "#$field"), origin, 1002))
        }
        for (bad in listOf("", "https%3A%2F%2Fother.example", "$encoded%2F", "https%3A%2F%2Fteam.example",
            "https%3A%2F%2Fteam.example%3A8444", "$encoded%00", "%zz", "$encoded%40other.example")) {
            assertNull(flow.consume(begin().replace(encoded, bad), origin, 1002))
        }
        for (bad in listOf("", "short", "a".repeat(44), "b".repeat(42) + "=", "%00", "c".repeat(3000))) {
            assertNull(flow.consume(begin().replace(code, bad), origin, 1002))
        }
        assertNull(flow.consume(begin().replace("code=", "state="), origin, 1002))
        assertNull(flow.consume(begin().replace("state=", "%73tate="), origin, 1002))
        start()
        assertNull(flow.consume(callback("b".repeat(43)), origin, 1002))
    }

    // Microsoft Entra ends its redirect with "#". The browser copies that fragment onto every later
    // redirect without one (Keycloak, then Omnichat's callback), so it reaches the app's callback.
    @Test fun fragmentCarriedOverByBrowserRedirectsIsIgnored() {
        for (fragment in listOf("#", "#_", "#_=_", "#&code=${"x".repeat(43)}&state=other",
            "#?server=https%3A%2F%2Fother.example")) {
            val state = start().queryParameter("app_state")!!
            val grant = flow.consume(callback(state) + fragment, origin, 1001)
            assertNotNull(fragment, grant)
            assertEquals(fragment, code, grant!!.code)
            assertEquals(fragment, state, grant.state)
            assertSame(fragment, origin, grant.origin)
        }
    }
}
