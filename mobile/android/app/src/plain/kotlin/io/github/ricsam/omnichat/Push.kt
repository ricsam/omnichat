package io.github.ricsam.omnichat

// The default build has no messaging provider, auto-registration, or notification permission.
object Push {
    val available = false
    suspend fun fresh(): String = error("Push not configured")
    suspend fun current(): String = error("Push not configured")
    suspend fun delete() = Unit
}
