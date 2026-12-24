package com.cloudstream.engine

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import org.slf4j.LoggerFactory
import java.util.concurrent.ConcurrentHashMap

/**
 * Fetches intro, outro, recap, and credits timestamps from upstream-compatible APIs:
 *  - AniSkip v2 (for Anime / OVA with a MyAnimeList ID)
 *  - TheIntroDB v4 (https://api.theintrodb.org/v4/media, updated per CloudStream 5cddd5b)
 */
class SkipService(private val http: Http) {
    private val log = LoggerFactory.getLogger("SkipService")
    private val json = Json { ignoreUnknownKeys = true }
    private val cache = ConcurrentHashMap<String, List<SkipStampDto>>()

    fun stamps(
        type: String?,
        tmdbId: Int?,
        imdbId: String?,
        malId: Int?,
        season: Int?,
        episode: Int?,
        durationMs: Long,
    ): List<SkipStampDto> {
        val key = listOf(type, tmdbId, imdbId, malId, season, episode, durationMs / 1000L).joinToString("|")
        cache[key]?.let { return it }

        val result = tryAniSkip(type, malId, episode, durationMs)
            .ifEmpty { tryTheIntroDb(type, tmdbId, imdbId, season, episode, durationMs) }

        if (cache.size > 512) cache.clear()
        cache[key] = result
        return result
    }

    private fun tryAniSkip(type: String?, malId: Int?, episode: Int?, durationMs: Long): List<SkipStampDto> {
        if (malId == null || malId <= 0 || episode == null || episode <= 0) return emptyList()
        if (type != null && type !in ANIME_TYPES) return emptyList()

        val epLen = (durationMs / 1000L).coerceAtLeast(0L)
        val url =
            "https://api.aniskip.com/v2/skip-times/$malId/$episode?types[]=op&types[]=ed&types[]=mixed-op&types[]=mixed-ed&types[]=recap&episodeLength=$epLen"

        return runCatching {
            val body = http.getText(url, timeoutSeconds = 8)
            val parsed = json.decodeFromString<AniSkipResponse>(body)
            parsed.results.orEmpty().mapNotNull { item ->
                val skipType = when (item.skipType) {
                    "op" -> "Opening"
                    "ed" -> "Ending"
                    "recap" -> "Recap"
                    "mixed-op" -> "MixedOpening"
                    "mixed-ed" -> "MixedEnding"
                    else -> null
                } ?: return@mapNotNull null
                val start = (item.interval.startTime * 1000.0).toLong().coerceAtLeast(0L)
                val end = (item.interval.endTime * 1000.0).toLong().coerceAtLeast(start)
                if (end <= start) return@mapNotNull null
                SkipStampDto(type = skipType, startMs = start, endMs = end, source = "AniSkip")
            }
        }.onFailure {
            log.debug("AniSkip lookup failed for malId={} ep={}: {}", malId, episode, it.message)
        }.getOrDefault(emptyList())
    }

    private fun tryTheIntroDb(
        type: String?,
        tmdbId: Int?,
        imdbId: String?,
        season: Int?,
        episode: Int?,
        durationMs: Long,
    ): List<SkipStampDto> {
        val cleanImdb = imdbId?.trim()?.takeIf { it.matches(Regex("^tt\\d+$")) }
        val idSuffix = when {
            tmdbId != null && tmdbId > 0 -> "tmdb_id=$tmdbId"
            cleanImdb != null -> "imdb_id=$cleanImdb"
            else -> return emptyList()
        }

        val isMovie = type == "Movie" || type == "AnimeMovie" || (season == null && episode == null)
        val url = if (isMovie) {
            "https://api.theintrodb.org/v4/media?$idSuffix"
        } else {
            val s = season ?: return emptyList()
            val e = episode ?: return emptyList()
            "https://api.theintrodb.org/v4/media?$idSuffix&season=$s&episode=$e"
        }

        return runCatching {
            val body = http.getText(url, timeoutSeconds = 8)
            val root = json.decodeFromString<TheIntroDbRoot>(body)
            listOf(
                root.intro to "Intro",
                root.recap to "Recap",
                root.credits to "Credits",
                root.preview to "Preview",
            ).flatMap { (list, kind) ->
                list.mapNotNull { stamp ->
                    val start = (stamp.startMs ?: 0L).coerceAtLeast(0L)
                    val end = (stamp.endMs ?: durationMs).coerceAtLeast(start)
                    if (end <= start) return@mapNotNull null
                    SkipStampDto(type = kind, startMs = start, endMs = end, source = "TheIntroDB")
                }
            }
        }.onFailure {
            log.debug("TheIntroDB lookup failed for {}: {}", idSuffix, it.message)
        }.getOrDefault(emptyList())
    }

    @Serializable
    private data class AniSkipResponse(val found: Boolean = false, val results: List<AniSkipResult>? = null)

    @Serializable
    private data class AniSkipResult(val interval: AniSkipInterval, val skipType: String)

    @Serializable
    private data class AniSkipInterval(val startTime: Double, val endTime: Double)

    @Serializable
    private data class TheIntroDbRoot(
        val intro: List<TheIntroDbStamp> = emptyList(),
        val recap: List<TheIntroDbStamp> = emptyList(),
        val credits: List<TheIntroDbStamp> = emptyList(),
        val preview: List<TheIntroDbStamp> = emptyList(),
    )

    @Serializable
    private data class TheIntroDbStamp(
        @SerialName("start_ms") val startMs: Long? = null,
        @SerialName("end_ms") val endMs: Long? = null,
    )

    companion object {
        private val ANIME_TYPES = setOf("Anime", "OVA", "AnimeMovie")
    }
}
