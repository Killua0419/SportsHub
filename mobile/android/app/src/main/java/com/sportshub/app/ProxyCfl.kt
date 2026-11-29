package com.sportshub.app

import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone

/**
 * 中超 CFL 官网适配器（复刻 proxy/server.js 的 cflGames/cflLeague）。
 * 官网无跨域头，由原生代理代为请求；积分榜/名单端点未开放，standings/roster 留空，由兜底源回填。
 */
object ProxyCfl {

    private fun calendarId(): String {
        val j = ProxyCore.cached("cfl:calendar", ProxyCore.CACHE_TTL) {
            ProxyCore.fetchJson(
                "${ProxyCore.UPSTREAM["cflBase"]}/teams/latest?competition_code=CSL",
                ProxyCore.UPSTREAM["cflReferer"]
            )
        }
        val arr = j.optJSONArray("data") ?: return ""
        val first = arr.optJSONObject(0) ?: return ""
        return first.optString("tournament_calendar_id", "")
    }

    private fun cflStatus(row: JSONObject): String {
        if (row.optString("match_status") == "Played") return "done"
        val dt = row.optString("local_date_time", "")
        val f = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US)
        f.timeZone = TimeZone.getTimeZone("Asia/Shanghai")
        val t = try { f.parse(dt) } catch (_: Throwable) { null }
        if (t != null && t.time < System.currentTimeMillis()) return "live"
        return "upcoming"
    }

    private fun scoreOrNull(v: Any?): Any? =
        if (v == null || v == JSONObject.NULL) JSONObject.NULL else ProxyCore.toNum(v) ?: v

    private fun mapGame(row: JSONObject): JSONObject? {
        if (row.optString("id").isBlank()) return null
        val status = cflStatus(row)
        val dateKey = row.optString("local_date", "")
        val localTime = row.optString("local_time", "").take(5)
        val score = JSONObject().apply {
            if (status == "upcoming") {
                put("home", JSONObject.NULL)
                put("away", JSONObject.NULL)
            } else {
                put("home", scoreOrNull(row.opt("ft_home_score")))
                put("away", scoreOrNull(row.opt("ft_away_score")))
            }
        }
        val home = JSONObject().apply {
            put("id", row.optString("home_contestant_id", "").toString())
            put("name", ProxyCore.optStr(row, "home_contestant_name"))
            put("abbr", "")
            put("color", "#22D3EE")
            put("logo", ProxyCore.secureUrl(row.optString("home_contestant_icon", "").toString()))
        }
        val away = JSONObject().apply {
            put("id", row.optString("away_contestant_id", "").toString())
            put("name", ProxyCore.optStr(row, "away_contestant_name"))
            put("abbr", "")
            put("color", "#F472B6")
            put("logo", ProxyCore.secureUrl(row.optString("away_contestant_icon", "").toString()))
        }
        return JSONObject().apply {
            put("id", "cfl-" + row.optString("id"))
            put("leagueId", "csl")
            put("sport", "football")
            put("source", "cfl")
            put("status", status)
            put("dateKey", dateKey)
            put("localTime", localTime)
            put("localTz", "Asia/Shanghai")
            put("utc8", row.optString("local_date_time", ""))
            put("quarter", if (status == "done") "完场" else "")
            put("clock", "")
            put("eta", "")
            put("venueCity", row.optString("venue_long_name", ""))
            put("score", score)
            put("home", home)
            put("away", away)
            put("plays", JSONArray())
            put("shots", JSONArray())
            put("roster", JSONArray())
        }
    }

    fun cflGames(): JSONArray {
        val cid = calendarId()
        if (cid.isBlank()) return JSONArray()
        val j = ProxyCore.cached("cfl:matches:$cid", ProxyCore.CACHE_TTL) {
            ProxyCore.fetchJson(
                "${ProxyCore.UPSTREAM["cflBase"]}/matches/page?competition_code=CSL&tournament_calendar_id=$cid&curPage=0&pageSize=40",
                ProxyCore.UPSTREAM["cflReferer"]
            )
        }
        val list = j.optJSONObject("data")?.optJSONArray("dataList") ?: JSONArray()
        val out = JSONArray()
        for (i in 0 until list.length()) mapGame(list.optJSONObject(i))?.let { out.put(it) }
        return out
    }

    fun cflLeague(): JSONObject {
        val games = try { cflGames() } catch (_: Throwable) { JSONArray() }
        val schedule = JSONArray()
        for (i in 0 until games.length()) {
            val g = games.getJSONObject(i)
            val home = g.optJSONObject("home") ?: JSONObject()
            val away = g.optJSONObject("away") ?: JSONObject()
            val scoreObj = g.optJSONObject("score")
            val sh = scorePart(scoreObj?.opt("home"))
            val sa = scorePart(scoreObj?.opt("away"))
            val score = if (g.optString("status") == "upcoming") "—" else "$sh : $sa"
            schedule.put(JSONObject().apply {
                put("date", g.optString("dateKey"))
                put("dateRaw", g.optString("dateKey"))
                put("utc8", g.optString("utc8", ""))
                put("localTime", g.optString("localTime", ""))
                put("localTz", g.optString("localTz", ""))
                put("home", home.optString("name"))
                put("homeEn", "")
                put("away", away.optString("name"))
                put("awayEn", "")
                put("city", g.optString("venueCity", ""))
                put("score", score)
                put("status", g.optString("status"))
            })
        }
        return JSONObject().apply {
            put("standings", JSONArray())
            put("schedule", schedule)
            put("rankings", JSONObject())
        }
    }

    private fun scorePart(v: Any?): String = when (v) {
        null, JSONObject.NULL -> "—"
        else -> v.toString()
    }
}
