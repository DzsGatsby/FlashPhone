package com.wangzan101.mika.settings

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** Official DeepSeek only: never apply provider-specific parameters or route an API key to a proxy. */
internal object DeepSeekFlashSummary {
    const val BASE_URL = "https://api.deepseek.com"
    const val MODEL = "deepseek-flash"
    private const val LEGACY_MODEL = "deepseek-v4-flash"

    fun isOfficial(provider: Provider): Boolean {
        val url = provider.baseUrl.toHttpUrlOrNull() ?: return false
        return provider.kind == ProviderConfig.Kind.OpenAiCompat && url.isHttps &&
            url.host == "api.deepseek.com" && url.port == 443 && url.username.isEmpty() &&
            url.password.isEmpty() && url.query == null && url.fragment == null &&
            url.encodedPath.trimEnd('/') in setOf("", "/v1")
    }

    fun canonicalModel(provider: Provider, model: String): String =
        if (model == LEGACY_MODEL && isOfficial(provider)) MODEL else model

    fun matches(provider: Provider, model: String): Boolean =
        isOfficial(provider) && canonicalModel(provider, model) == MODEL
}
